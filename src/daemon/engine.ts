import { EventEmitter } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { isValidMemberName, parseMessageSignals, resolveWakeTargets } from "../shared/mentions.js";
import { writeActiveSwarmId } from "../shared/paths.js";
import type {
  AttachmentRecord,
  BoardMessage,
  ChannelInfo,
  EffortLevel,
  LiveLogEntry,
  MemberRecord,
  OverviewData,
  RunnerKind,
  SpeedMode,
  SSEEventPayload,
  SwarmOverallStatus,
  SwarmSession,
  SwarmSnapshot,
  WorkspaceMode,
} from "../shared/types.js";
import { loadConfig, resolveModel } from "./model-catalog.js";
import { getRunner } from "./runners/index.js";
import type { RunnerHandle } from "./runners/types.js";
import type { SwarmStore } from "./store.js";
import {
  cleanupWorkspace,
  computeMemberDiff,
  detectFileConflicts,
  getMemberPatch as gitGetMemberPatch,
  mergeMemberBranch,
  prepareWorkspace,
} from "./worktree.js";

const MAX_MEMBER_LOGS = 500;
const STALL_CHECK_INTERVAL_MS = 10_000;

export interface DaemonRuntimeInfo {
  port: number;
  token: string;
  pid: number;
}

export interface AddMembersInput {
  name: string;
  brief: string;
  role?: string;
  runner?: RunnerKind;
  model?: string;
  modelQuery?: string;
  effort?: EffortLevel;
  workspaceMode?: WorkspaceMode;
  tasks?: string[];
  n?: number;
  forkFrom?: string;
  autoApprove?: boolean;
  standby?: boolean;
  channels?: string[];
  owner?: string;
}

export interface WorkingMemberDetail {
  name: string;
  elapsedSec: number;
  lastLogPreview?: string;
  effort?: EffortLevel;
}

export interface WaitMessagesQuery {
  since: number;
  target?: string;
  mentionsOnly?: boolean;
  timeoutSec?: number;
}

export interface WaitMessagesResult {
  timedOut: boolean;
  messages: BoardMessage[];
  working: string[];
  workingDetails: WorkingMemberDetail[];
  status: SwarmOverallStatus;
}

interface Waiter {
  swarmId: string;
  since: number;
  target?: string;
  mentionsOnly: boolean;
  resolve: (result: WaitMessagesResult) => void;
  timer: NodeJS.Timeout;
}

function resolveCliCommand(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const sameDirCli = path.join(thisDir, "cli.js");
  if (fs.existsSync(sameDirCli)) {
    return `node "${sameDirCli}"`;
  }
  const distCli = path.resolve(thisDir, "../../dist/cli.js");
  if (fs.existsSync(distCli)) {
    return `node "${distCli}"`;
  }
  return "swarmdeck";
}

function summarizeOutputForBoard(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= 1500) return trimmed;
  return `${trimmed.slice(0, 1450)}\n...(truncated, ${trimmed.length} chars total)`;
}

function collectRepoSnapshot(repoRoot: string): string {
  try {
    const entries = fs
      .readdirSync(repoRoot, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "dist")
      .slice(0, 24)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));

    const parts: string[] = [];
    const pkgPath = path.join(repoRoot, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
          name?: string;
          scripts?: Record<string, string>;
        };
        const scripts = pkg.scripts ? Object.keys(pkg.scripts).slice(0, 8).join(",") : "";
        parts.push(`pkg=${pkg.name || "app"}${scripts ? ` scripts=[${scripts}]` : ""}`);
      } catch {
        // ignore invalid package.json
      }
    }
    if (entries.length > 0) {
      parts.push(`files=[${entries.join(", ")}]`);
    }
    const joined = parts.join(" | ");
    return joined.length <= 400 ? joined : `${joined.slice(0, 397)}...`;
  } catch {
    return "";
  }
}

function resolveDefaultEffort(speedMode: SpeedMode, role?: string): EffortLevel {
  if (speedMode === "deep") return "high";
  if (speedMode === "balanced") return "medium";
  const r = role?.trim().toLowerCase() || "";
  if (r.includes("verif") || r.includes("review") || r.includes("check")) {
    return "medium";
  }
  return "low";
}

function getWakeDebounceMs(): number {
  const raw = process.env.SWARMDECK_WAKE_DEBOUNCE_MS;
  if (raw === undefined || raw === "") return 1200;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 1200;
}

export class SwarmEngine extends EventEmitter {
  private logs = new Map<string, LiveLogEntry[]>();
  private nextLogId = 1;
  private activeHandles = new Map<string, RunnerHandle>();
  private pendingWake = new Set<string>();
  private wakeTimers = new Map<string, NodeJS.Timeout>();
  private postedInTurn = new Map<string, boolean>();
  private forkContexts = new Map<string, string>();
  private modelNotices = new Map<string, SwarmSnapshot["modelNotice"]>();
  private waiters = new Set<Waiter>();
  private watchdogTimer: NodeJS.Timeout;
  private readonly cliCommand: string;

  constructor(
    private readonly store: SwarmStore,
    private readonly getRuntimeInfo: () => DaemonRuntimeInfo,
  ) {
    super();
    this.setMaxListeners(100);
    this.cliCommand = resolveCliCommand();
    this.watchdogTimer = setInterval(() => {
      this.checkStalls().catch(() => {
        // 忽略后台 watchdog 偶发异常
      });
    }, STALL_CHECK_INTERVAL_MS);
    this.watchdogTimer.unref();
  }

  close(): void {
    clearInterval(this.watchdogTimer);
    for (const t of this.wakeTimers.values()) {
      clearTimeout(t);
    }
    this.wakeTimers.clear();
    for (const handle of this.activeHandles.values()) {
      try {
        handle.kill();
      } catch {
        // ignore
      }
    }
    this.activeHandles.clear();
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      const session = this.store.getSwarm(w.swarmId);
      w.resolve({
        timedOut: true,
        messages: [],
        working: session ? this.getWorkingMembers(session) : [],
        workingDetails: session ? this.getWorkingDetails(session) : [],
        status: session?.status ?? "idle",
      });
    }
    this.waiters.clear();
  }

  hasWorkingMembers(): boolean {
    return this.activeHandles.size > 0;
  }

  private memberKey(swarmId: string, memberName: string): string {
    return `${swarmId}:${memberName}`;
  }

  private broadcast(payload: SSEEventPayload): void {
    this.emit("sse", payload);
  }

  private requireSwarm(swarmId: string): SwarmSession {
    const session = this.store.getSwarm(swarmId);
    if (!session) {
      throw new Error(`未找到 Swarm 会话: ${swarmId}`);
    }
    return session;
  }

  private requireMember(session: SwarmSession, memberName: string): MemberRecord {
    const member = session.members[memberName];
    if (!member) {
      throw new Error(`成员 "${memberName}" 不存在于 Swarm ${session.id}`);
    }
    return member;
  }

  private getWorkingMembers(session: SwarmSession): string[] {
    return Object.values(session.members)
      .filter((m) => m.status === "working")
      .map((m) => m.name);
  }

  private getWorkingDetails(session: SwarmSession): WorkingMemberDetail[] {
    const now = Date.now();
    return Object.values(session.members)
      .filter((m) => m.status === "working")
      .map((m) => {
        const startedMs = m.turnStartedAt ? Date.parse(m.turnStartedAt) : now;
        const elapsedSec = Math.max(0, Math.floor((now - startedMs) / 1000));
        return {
          name: m.name,
          elapsedSec,
          lastLogPreview: m.lastLogPreview,
          effort: m.effort,
        };
      });
  }

  private recomputeSwarmStatus(session: SwarmSession): SwarmOverallStatus {
    if (session.status === "done") return "done";
    const working = this.getWorkingMembers(session);
    if (working.length > 0) return "running";
    if (session.status === "stalled") return "stalled";
    return "idle";
  }

  private appendLog(
    swarmId: string,
    memberName: string,
    stream: "stdout" | "stderr" | "system",
    text: string,
  ): void {
    const key = this.memberKey(swarmId, memberName);
    let list = this.logs.get(key);
    if (!list) {
      list = [];
      this.logs.set(key, list);
    }
    const entry: LiveLogEntry = {
      id: this.nextLogId++,
      member: memberName,
      stream,
      text,
      timestamp: new Date().toISOString(),
    };
    list.push(entry);
    if (list.length > MAX_MEMBER_LOGS) {
      list.splice(0, list.length - MAX_MEMBER_LOGS);
    }
    const session = this.store.getSwarm(swarmId);
    const member = session?.members[memberName];
    if (member) {
      member.lastLogAt = entry.timestamp;
      const singleLine = text.replace(/\s+/g, " ").trim();
      member.lastLogPreview =
        singleLine.length <= 120 ? singleLine : `${singleLine.slice(0, 117)}...`;
    }
    this.broadcast({ type: "log", swarmId, data: entry });
  }

  getMemberLogs(swarmId: string, memberName: string): LiveLogEntry[] {
    this.requireSwarm(swarmId);
    return this.logs.get(this.memberKey(swarmId, memberName)) ?? [];
  }

  listSwarms(): SwarmSession[] {
    return this.store.listSwarms();
  }

  async createSwarm(opts: {
    title: string;
    goal?: string;
    repoRoot: string;
    defaultRunner?: RunnerKind;
    defaultModel?: string;
    modelQuery?: string;
    speedMode?: SpeedMode;
    turnTimeoutSec?: number;
    stallTimeoutSec?: number;
  }): Promise<SwarmSnapshot> {
    let defaultRunner = opts.defaultRunner;
    let defaultModel = opts.defaultModel;
    let modelNotice: SwarmSnapshot["modelNotice"] | undefined;

    const isSpecialRunner =
      (defaultRunner === "mock" || defaultRunner === "custom") && !opts.modelQuery;

    if (!isSpecialRunner && (opts.modelQuery || !defaultRunner || !defaultModel)) {
      const resolution = await resolveModel({
        repoRoot: opts.repoRoot,
        query: opts.modelQuery,
        runner: defaultRunner,
        model: defaultModel,
      });
      defaultRunner = resolution.runner;
      defaultModel = resolution.model;
      modelNotice = {
        runner: resolution.runner,
        model: resolution.model,
        label: resolution.label,
        isDefaultCheap: resolution.isDefaultCheap,
        reminder: resolution.reminder,
      };
    }

    const session = this.store.createSwarm({
      title: opts.title,
      goal: opts.goal,
      repoRoot: opts.repoRoot,
      defaultRunner: defaultRunner || "zcode",
      defaultModel,
      stallTimeoutSec: opts.stallTimeoutSec,
    });
    session.speedMode = opts.speedMode || "fast";
    session.turnTimeoutSec = opts.turnTimeoutSec ?? 240;
    session.repoSnapshot = collectRepoSnapshot(session.repoRoot);
    this.store.saveSwarm(session);

    if (modelNotice) {
      this.modelNotices.set(session.id, modelNotice);
    }
    try {
      writeActiveSwarmId(session.repoRoot, session.id);
    } catch {
      // 非关键路径，忽略写入指针失败
    }
    return this.getSnapshot(session.id);
  }

  getSnapshot(swarmId: string): SwarmSnapshot {
    const swarm = this.requireSwarm(swarmId);
    const rt = this.getRuntimeInfo();
    const modelNotice = this.modelNotices.get(swarm.id);
    return {
      swarm,
      boardUrl: `http://127.0.0.1:${rt.port}/?swarm=${encodeURIComponent(swarm.id)}&token=${encodeURIComponent(rt.token)}`,
      daemonPid: rt.pid,
      daemonPort: rt.port,
      ...(modelNotice ? { modelNotice } : {}),
    };
  }

  updateTitle(swarmId: string, title: string): SwarmSession {
    const session = this.requireSwarm(swarmId);
    session.title = title.trim() || session.title;
    this.store.saveSwarm(session);
    this.broadcast({
      type: "status",
      swarmId,
      data: { status: session.status, title: session.title },
    });
    return session;
  }

  updateOverview(
    swarmId: string,
    patch: { goal?: string; summary?: string; updatedBy?: string },
  ): OverviewData {
    const session = this.requireSwarm(swarmId);
    const overview = this.store.updateOverview(session, patch);
    this.broadcast({ type: "overview", swarmId, data: overview });
    return overview;
  }

  async addMembers(swarmId: string, input: AddMembersInput): Promise<MemberRecord[]> {
    const session = this.requireSwarm(swarmId);
    const baseName = input.name.trim().toLowerCase();
    let runner: RunnerKind = input.runner || session.defaultRunner;
    let model = input.model ?? session.defaultModel;

    if (input.modelQuery) {
      const resolution = await resolveModel({
        repoRoot: session.repoRoot,
        query: input.modelQuery,
        runner: input.runner,
        role: input.role,
      });
      runner = resolution.runner;
      model = resolution.model;
    } else if (!input.runner && !input.model && input.role) {
      const roleKey = input.role.trim().toLowerCase();
      const rolePref = loadConfig(session.repoRoot).roles?.[roleKey];
      if (rolePref) {
        runner = rolePref.runner;
        model = rolePref.model;
      }
    }

    const workspaceMode: WorkspaceMode = input.workspaceMode || "inherit";
    const owner = input.owner?.trim() || "coordinator";

    // 校验 runner 是否存在
    getRunner(runner);

    // 规范化订阅频道
    const channels = [...new Set(["main", ...(input.channels || []).map((c) => c.trim().toLowerCase()).filter(Boolean)])];
    for (const ch of channels) {
      if (!session.channels[ch]) {
        const info: ChannelInfo = {
          name: ch,
          topic: "",
          creator: owner,
          archived: false,
          createdAt: new Date().toISOString(),
        };
        this.store.upsertChannel(session, info);
        this.broadcast({ type: "channel", swarmId, data: info });
      }
    }

    // 构造要创建的成员列表
    const specs: Array<{ name: string; group?: string; brief: string }> = [];
    if (input.tasks && input.tasks.length > 0) {
      for (let i = 0; i < input.tasks.length; i++) {
        const mName = `${baseName}-${i + 1}`;
        const slice = input.tasks[i];
        const combinedBrief = input.brief.trim()
          ? `${input.brief.trim()}\n\n[Task Slice #${i + 1}]: ${slice}`
          : slice;
        specs.push({ name: mName, group: baseName, brief: combinedBrief });
      }
    } else if (input.n && input.n > 1) {
      for (let i = 0; i < input.n; i++) {
        specs.push({
          name: `${baseName}-${i + 1}`,
          group: baseName,
          brief: input.brief.trim(),
        });
      }
    } else {
      specs.push({ name: baseName, brief: input.brief.trim() });
    }

    // 预先校验名称与重名冲突
    for (const spec of specs) {
      if (!isValidMemberName(spec.name)) {
        throw new Error(
          `非法成员名称 "${spec.name}"：仅允许小写字母/数字/连字符/下划线（最长24字符），且不能为保留字。`,
        );
      }
      const existing = session.members[spec.name];
      if (existing && existing.status !== "killed") {
        throw new Error(`成员 "${spec.name}" 已存在（当前状态：${existing.status}）。`);
      }
    }

    // 准备 forkFrom 上下文（如有）
    let forkSummary = "";
    if (input.forkFrom) {
      const srcName = input.forkFrom.trim().toLowerCase();
      const srcMember = session.members[srcName];
      const recentMsgs = session.messages.slice(-15);
      const parts: string[] = [`[Forked from ${srcName}]`];
      if (srcMember?.brief) {
        parts.push(`源成员任务简报:\n${srcMember.brief}`);
      }
      if (recentMsgs.length > 0) {
        parts.push(
          "最近消息板记录:\n" +
            recentMsgs.map((m) => `#${m.seq} [${m.channel}] ${m.sender}: ${m.text}`).join("\n"),
        );
      }
      forkSummary = parts.join("\n\n");
    }

    const created: MemberRecord[] = [];
    for (const spec of specs) {
      const ws = await prepareWorkspace({
        repoRoot: session.repoRoot,
        swarmId: session.id,
        memberName: spec.name,
        mode: workspaceMode,
      });

      const now = new Date().toISOString();
      const resolvedEffort: EffortLevel =
        input.effort || resolveDefaultEffort(session.speedMode || "fast", input.role);
      const member: MemberRecord = {
        name: spec.name,
        group: spec.group,
        role: input.role,
        runner,
        model,
        effort: resolvedEffort,
        status: "waiting",
        workspaceMode,
        workspacePath: ws.workspacePath,
        branch: ws.branch,
        brief: spec.brief,
        channels,
        owner,
        lastSeq: 0,
        turns: 0,
        done: false,
        autoApprove: input.autoApprove ?? true,
        createdAt: now,
        updatedAt: now,
      };

      this.store.upsertMember(session, member);
      if (forkSummary) {
        this.forkContexts.set(this.memberKey(swarmId, member.name), forkSummary);
      }
      if (ws.fallbackNote) {
        this.appendLog(swarmId, member.name, "system", ws.fallbackNote);
      }
      this.broadcast({ type: "member", swarmId, data: member });
      created.push(member);
    }

    // 将每个成员的 brief 作为公开帖发上消息板：
    // - standby=true（如待命 Verifier）：仅落盘供全员可见，不立刻烧一轮 Token，等被 @ 时自动唤醒；
    // - 正常成员：immediateWake=true 跳过防抖立刻进入 working，避免 add 返回瞬间显示 waiting 引发误判；
    // - onlyWakeTargets 仅唤醒新成员自己，避免 brief 正文里提到同事名字导致误唤醒他人。
    for (const member of created) {
      const postText = `@${member.name} ${member.brief || "请开始执行任务。"}`;
      await this.postMessage(swarmId, {
        sender: owner,
        text: postText,
        channel: member.channels[0] || "main",
        skipWake: Boolean(input.standby),
        immediateWake: !input.standby,
        onlyWakeTargets: [member.name],
      });
    }

    return created;
  }

  async postMessage(
    swarmId: string,
    opts: {
      sender: string;
      text: string;
      channel?: string;
      skipWake?: boolean;
      immediateWake?: boolean;
      onlyWakeTargets?: string[];
    },
  ): Promise<BoardMessage> {
    const session = this.requireSwarm(swarmId);
    const sender = opts.sender.trim() || "coordinator";
    const channel = (opts.channel || "main").trim().toLowerCase() || "main";
    const text = opts.text.trim();
    if (!text) {
      throw new Error("消息内容不能为空。");
    }

    const existingCh = session.channels[channel];
    if (existingCh?.archived) {
      throw new Error(`频道 #${channel} 已归档，无法发送消息。`);
    }
    if (!existingCh) {
      const chInfo: ChannelInfo = {
        name: channel,
        topic: "",
        creator: sender,
        archived: false,
        createdAt: new Date().toISOString(),
      };
      this.store.upsertChannel(session, chInfo);
      this.broadcast({ type: "channel", swarmId, data: chInfo });
    }

    const signals = parseMessageSignals(text);
    const msg = this.store.appendMessage(session, {
      channel,
      sender,
      text,
      mentions: signals.mentions,
      channelMentions: signals.channelMentions,
      refs: signals.refs,
      isBroadcast: signals.isBroadcast,
      tags: signals.tags,
    });

    // 标记活跃成员本轮已主动发消息
    const senderKey = this.memberKey(swarmId, sender);
    if (this.activeHandles.has(senderKey)) {
      this.postedInTurn.set(senderKey, true);
    }

    // 处理 [done] 状态流转
    if (signals.tags.includes("done")) {
      const senderMember = session.members[sender];
      if (senderMember) {
        senderMember.done = true;
        this.store.upsertMember(session, senderMember);
        this.broadcast({ type: "member", swarmId, data: senderMember });
      }
      const hasAnyAt =
        signals.mentions.length > 0 ||
        signals.isBroadcast ||
        signals.channelMentions.length > 0;
      if (sender === "coordinator" && !hasAnyAt) {
        session.status = "done";
        this.store.saveSwarm(session);
        this.broadcast({
          type: "status",
          swarmId,
          data: { status: session.status, title: session.title },
        });
      }
    }

    // 若非 monitor 发出的新消息，从 stalled 恢复
    if (session.status === "stalled" && sender !== "monitor") {
      session.status = this.getWorkingMembers(session).length > 0 ? "running" : "idle";
      this.store.saveSwarm(session);
      this.broadcast({
        type: "status",
        swarmId,
        data: { status: session.status, title: session.title },
      });
    }

    this.broadcast({ type: "message", swarmId, data: msg });
    this.notifyWaiters(session, msg);

    // 解析并唤醒目标成员（通过防抖合批减少连续 @mention 重复唤醒；add 首次启动走 immediateWake 立即进入 working）
    if (!opts.skipWake) {
      const resolvedTargets = resolveWakeTargets(sender, signals, session.members);
      const wakeTargets = opts.onlyWakeTargets
        ? resolvedTargets.filter((t) => opts.onlyWakeTargets!.includes(t))
        : resolvedTargets;
      for (const targetName of wakeTargets) {
        const target = session.members[targetName];
        if (!target || target.status === "killed") continue;
        if (target.status === "working") {
          this.pendingWake.add(this.memberKey(swarmId, targetName));
          this.appendLog(swarmId, targetName, "system", `[wake] 收到 #${msg.seq}，已加入本轮结束后待补跑队列。`);
        } else if (opts.immediateWake) {
          this.wakeMember(swarmId, targetName);
        } else {
          this.scheduleWake(swarmId, targetName);
        }
      }
    }

    return msg;
  }

  private scheduleWake(swarmId: string, memberName: string): void {
    const debounceMs = getWakeDebounceMs();
    if (debounceMs <= 0) {
      this.wakeMember(swarmId, memberName);
      return;
    }
    const key = this.memberKey(swarmId, memberName);
    const existing = this.wakeTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.wakeTimers.delete(key);
      const session = this.store.getSwarm(swarmId);
      const member = session?.members[memberName];
      if (!member || member.status === "killed") return;
      this.wakeMember(swarmId, memberName);
    }, debounceMs);
    this.wakeTimers.set(key, timer);
  }

  wakeMember(swarmId: string, memberName: string): MemberRecord {
    const session = this.requireSwarm(swarmId);
    const member = this.requireMember(session, memberName);
    if (member.status === "killed") {
      throw new Error(`成员 "${memberName}" 已被终止 (killed)，无法唤醒。`);
    }

    const key = this.memberKey(swarmId, memberName);
    const pendingTimer = this.wakeTimers.get(key);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.wakeTimers.delete(key);
    }
    if (member.status === "working") {
      this.pendingWake.add(key);
      return member;
    }

    member.status = "working";
    member.done = false;
    member.turnStartedAt = new Date().toISOString();
    this.store.upsertMember(session, member);
    this.broadcast({ type: "member", swarmId, data: member });

    if (session.status !== "running") {
      session.status = "running";
      this.store.saveSwarm(session);
      this.broadcast({
        type: "status",
        swarmId,
        data: { status: session.status, title: session.title },
      });
    }

    void this.runMemberTurn(swarmId, memberName);
    return member;
  }

  private isMessageRelevantToMember(msg: BoardMessage, member: MemberRecord): boolean {
    if (msg.isBroadcast) return true;
    const mLower = member.name.toLowerCase();
    const gLower = member.group?.toLowerCase();
    if (
      msg.mentions.some(
        (m) => m === mLower || (gLower && m === gLower) || mLower.startsWith(`${m}-`),
      )
    ) {
      return true;
    }
    if (msg.channelMentions.some((ch) => member.channels.includes(ch))) {
      return true;
    }
    if (member.channels.includes(msg.channel)) return true;
    return false;
  }

  private buildTurnPrompt(
    session: SwarmSession,
    member: MemberRecord,
    adapterSupportsNativeResume: boolean,
    latestSeqAtStart: number,
  ): string {
    const rt = this.getRuntimeInfo();
    const key = this.memberKey(session.id, member.name);
    const hasNativeSession = Boolean(member.sessionId && adapterSupportsNativeResume);

    const lines: string[] = [
      `# SwarmDeck Turn Instructions`,
      `你是 Swarm "${session.title}" (${session.id}) 中的成员 \`@${member.name}\`。`,
      `- Runner: ${member.runner}${member.model ? ` (${member.model})` : ""} | Effort: ${member.effort || "low"} | Cwd: ${member.workspacePath}`,
      `- 订阅频道: ${member.channels.join(", ")}`,
      "",
      `## 极速高效行动协议`,
      `1. 直奔核心文件修改，不输出长篇大论；只跑与改动直接相关的聚焦测试。`,
      `2. 发帖控制在 5 行以内，引用前文用 \`#seq\`；严禁发“收到/好的”等无增量礼貌帖。`,
      `3. 发帖命令：\`${this.cliCommand} post "@target 你的消息"\`（交付完成带 \`[done]\`）。`,
      `4. 环境变量 \`SWARMDECK_DAEMON_URL=http://127.0.0.1:${rt.port}\` 与 \`SWARMDECK_TOKEN\` 已注入。`,
      "",
    ];

    const clipMsg = (text: string) =>
      text.length <= 600 ? text : `${text.slice(0, 597)}...`;

    if (!hasNativeSession) {
      if (session.repoSnapshot) {
        lines.push(`## 项目快照 (Repo Snapshot)`);
        lines.push(session.repoSnapshot);
        lines.push("");
      }

      lines.push(`## 你的任务简报 (Brief)`);
      lines.push(member.brief || "(无)");
      lines.push("");

      const forkCtx = this.forkContexts.get(key);
      if (forkCtx) {
        lines.push(`## Fork 初始上下文`);
        lines.push(clipMsg(forkCtx));
        lines.push("");
      }

      const relevantPool = session.messages.filter(
        (m) => m.seq <= latestSeqAtStart && this.isMessageRelevantToMember(m, member),
      );
      const recentTen = relevantPool.slice(-10);
      const refSeqs = new Set<number>();
      for (const m of recentTen) {
        for (const r of m.refs) refSeqs.add(r);
      }
      const referencedMsgs = session.messages.filter(
        (m) => refSeqs.has(m.seq) && !recentTen.some((rtm) => rtm.seq === m.seq),
      );
      const combinedHistory = [...referencedMsgs, ...recentTen].sort((a, b) => a.seq - b.seq);

      if (combinedHistory.length > 0) {
        lines.push(`## 消息板精简上下文 (截至 #${latestSeqAtStart})`);
        for (const m of combinedHistory) {
          lines.push(`#${m.seq} [${m.channel}] ${m.sender}: ${clipMsg(m.text)}`);
        }
        lines.push("");
      }
    } else {
      const unread = session.messages.filter(
        (m) =>
          m.seq > member.lastSeq &&
          m.seq <= latestSeqAtStart &&
          this.isMessageRelevantToMember(m, member),
      );
      if (unread.length > 0) {
        lines.push(`## 未读新消息 (#${member.lastSeq + 1}..#${latestSeqAtStart})`);
        for (const m of unread) {
          lines.push(`#${m.seq} [${m.channel}] ${m.sender}: ${clipMsg(m.text)}`);
        }
      } else {
        lines.push(`## 唤醒通知`);
        lines.push(`你被手动唤醒（最新消息 #${latestSeqAtStart}），请检查状态并继续执行。`);
      }
      lines.push("");
    }

    return lines.join("\n");
  }

  private async runMemberTurn(swarmId: string, memberName: string): Promise<void> {
    const session = this.store.getSwarm(swarmId);
    if (!session) return;
    const member = session.members[memberName];
    if (!member || member.status === "killed") return;

    const key = this.memberKey(swarmId, memberName);
    const adapter = getRunner(member.runner);
    const rt = this.getRuntimeInfo();
    const latestSeqAtStart = Math.max(0, session.nextSeq - 1);
    const prompt = this.buildTurnPrompt(
      session,
      member,
      adapter.supportsNativeResume,
      latestSeqAtStart,
    );

    this.postedInTurn.set(key, false);
    this.appendLog(
      swarmId,
      memberName,
      "system",
      `[engine] 开始第 ${member.turns + 1} 轮执行 (runner=${member.runner}, seq<=${latestSeqAtStart})`,
    );

    try {
      const handle = adapter.runTurn({
        swarmId,
        member,
        prompt,
        cwd: member.workspacePath,
        daemonUrl: `http://127.0.0.1:${rt.port}`,
        daemonToken: rt.token,
        cliCommand: this.cliCommand,
        onLog: (stream, text) => {
          this.appendLog(swarmId, memberName, stream, text);
        },
        onSessionId: (sid) => {
          if (member.sessionId !== sid) {
            member.sessionId = sid;
            this.store.upsertMember(session, member);
            this.broadcast({ type: "member", swarmId, data: member });
          }
        },
      });

      this.activeHandles.set(key, handle);

      const turnTimeoutSec = session.turnTimeoutSec ?? 240;
      let timedOutInTurn = false;
      let turnTimer: NodeJS.Timeout | undefined;
      if (turnTimeoutSec > 0) {
        turnTimer = setTimeout(() => {
          timedOutInTurn = true;
          this.appendLog(
            swarmId,
            memberName,
            "stderr",
            `[engine] 单轮执行超过 ${turnTimeoutSec}s，触发自动熔断。`,
          );
          handle.kill();
        }, turnTimeoutSec * 1000);
      }

      const res = await handle.done;
      if (turnTimer) clearTimeout(turnTimer);
      this.activeHandles.delete(key);

      // 重新获取最新状态，防止执行期间被 kill
      const currentMember = session.members[memberName];
      if (!currentMember || currentMember.status === "killed") {
        this.pendingWake.delete(key);
        return;
      }

      if (res.sessionId && currentMember.sessionId !== res.sessionId) {
        currentMember.sessionId = res.sessionId;
      }
      currentMember.turns += 1;
      currentMember.lastSeq = Math.max(currentMember.lastSeq, latestSeqAtStart);
      currentMember.lastActiveAt = new Date().toISOString();
      currentMember.turnStartedAt = undefined;

      if (timedOutInTurn) {
        const timeoutMsg = `单轮执行超过 ${turnTimeoutSec}s 已自动熔断`;
        currentMember.lastError = timeoutMsg;
        this.postedInTurn.delete(key);
        await this.postMessage(swarmId, {
          sender: "monitor",
          text: `@coordinator [timeout] ${memberName} 单轮执行超过 ${turnTimeoutSec}s 已自动熔断，可切换更快模型或拆分任务。`,
          channel: "main",
        });
      } else if (res.exitCode !== 0 || res.error) {
        currentMember.lastError = res.error || `进程退出码 ${res.exitCode}`;
        this.appendLog(swarmId, memberName, "stderr", `[engine] 回合异常结束: ${currentMember.lastError}`);
      } else {
        currentMember.lastError = undefined;
      }

      // 兜底代发：若本轮未主动调用 post_message 且有非空输出，自动发精简消息避免哑火
      const didPost = timedOutInTurn || this.postedInTurn.get(key) === true;
      this.postedInTurn.delete(key);
      if (!didPost && res.outputText.trim().length > 0) {
        const fallbackText = summarizeOutputForBoard(res.outputText);
        await this.postMessage(swarmId, {
          sender: memberName,
          text: fallbackText,
          channel: currentMember.channels[0] || "main",
        });
      }

      // 置回 waiting（重新读取状态以防 await 期间被并发 kill）
      const latestMember = session.members[memberName];
      if (latestMember && latestMember.status !== "killed") {
        latestMember.status = "waiting";
        this.store.upsertMember(session, latestMember);
        this.broadcast({ type: "member", swarmId, data: latestMember });
      }

      const nextStatus = this.recomputeSwarmStatus(session);
      if (session.status !== nextStatus) {
        session.status = nextStatus;
        this.store.saveSwarm(session);
        this.broadcast({
          type: "status",
          swarmId,
          data: { status: session.status, title: session.title },
        });
      }

      // 异步刷新 diff 与冲突
      void this.refreshDiffs(swarmId, memberName).catch(() => {});

      // 若本轮期间有新消息需要补跑，自动续跑
      if (this.pendingWake.has(key)) {
        this.pendingWake.delete(key);
        this.wakeMember(swarmId, memberName);
      }
    } catch (err) {
      this.activeHandles.delete(key);
      this.postedInTurn.delete(key);
      const msg = err instanceof Error ? err.message : String(err);
      this.appendLog(swarmId, memberName, "stderr", `[engine] 执行异常: ${msg}`);
      const currentMember = session.members[memberName];
      if (currentMember && currentMember.status !== "killed") {
        currentMember.status = "waiting";
        currentMember.turnStartedAt = undefined;
        currentMember.lastError = msg;
        this.store.upsertMember(session, currentMember);
        this.broadcast({ type: "member", swarmId, data: currentMember });
      }
      const nextStatus = this.recomputeSwarmStatus(session);
      if (session.status !== nextStatus) {
        session.status = nextStatus;
        this.store.saveSwarm(session);
        this.broadcast({
          type: "status",
          swarmId,
          data: { status: session.status, title: session.title },
        });
      }
    }
  }

  async killMember(swarmId: string, memberName: string): Promise<MemberRecord> {
    const session = this.requireSwarm(swarmId);
    const member = this.requireMember(session, memberName);
    const key = this.memberKey(swarmId, memberName);

    this.pendingWake.delete(key);
    const pendingTimer = this.wakeTimers.get(key);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.wakeTimers.delete(key);
    }
    const handle = this.activeHandles.get(key);
    if (handle) {
      this.activeHandles.delete(key);
      handle.kill();
    }

    await cleanupWorkspace({ repoRoot: session.repoRoot, member });

    member.status = "killed";
    this.store.upsertMember(session, member);
    this.appendLog(swarmId, memberName, "system", "[engine] 成员已被终止 (killed) 并清理独立工作区。");
    this.broadcast({ type: "member", swarmId, data: member });

    const nextStatus = this.recomputeSwarmStatus(session);
    if (session.status !== nextStatus) {
      session.status = nextStatus;
      this.store.saveSwarm(session);
      this.broadcast({
        type: "status",
        swarmId,
        data: { status: session.status, title: session.title },
      });
    }
    return member;
  }

  switchModel(
    swarmId: string,
    memberName: string,
    model?: string,
    runner?: RunnerKind,
    effort?: EffortLevel,
  ): MemberRecord {
    const session = this.requireSwarm(swarmId);
    const member = this.requireMember(session, memberName);
    if (member.status === "killed") {
      throw new Error(`成员 "${memberName}" 已被终止，无法切换模型。`);
    }
    if (runner) {
      getRunner(runner);
      member.runner = runner;
    }
    if (model !== undefined) {
      member.model = model.trim() || undefined;
    }
    if (effort) {
      member.effort = effort;
    }
    this.store.upsertMember(session, member);
    this.appendLog(
      swarmId,
      memberName,
      "system",
      `[engine] 已原地切换配置: runner=${member.runner}, model=${member.model || "(default)"}, effort=${member.effort || "low"} (保留 sessionId=${member.sessionId || "none"})`,
    );
    this.broadcast({ type: "member", swarmId, data: member });
    return member;
  }

  manageChannel(
    swarmId: string,
    opts: {
      action: "create" | "subscribe" | "unsubscribe" | "archive" | "list";
      channel?: string;
      topic?: string;
      member?: string;
      actor?: string;
    },
  ): { channels: ChannelInfo[]; member?: MemberRecord } {
    const session = this.requireSwarm(swarmId);
    const chName = opts.channel?.trim().toLowerCase();

    if (opts.action === "list") {
      return { channels: Object.values(session.channels) };
    }

    if (!chName) {
      throw new Error("必须指定频道名称 channel。");
    }

    if (opts.action === "create") {
      const existing = session.channels[chName];
      const info: ChannelInfo = existing
        ? { ...existing, topic: opts.topic ?? existing.topic, archived: false }
        : {
            name: chName,
            topic: opts.topic || "",
            creator: opts.actor || "coordinator",
            archived: false,
            createdAt: new Date().toISOString(),
          };
      this.store.upsertChannel(session, info);
      this.broadcast({ type: "channel", swarmId, data: info });
      return { channels: Object.values(session.channels) };
    }

    if (opts.action === "archive") {
      if (chName === "main") {
        throw new Error("不能归档默认 #main 频道。");
      }
      const existing = session.channels[chName];
      if (!existing) {
        throw new Error(`频道 #${chName} 不存在。`);
      }
      existing.archived = true;
      this.store.upsertChannel(session, existing);
      this.broadcast({ type: "channel", swarmId, data: existing });
      return { channels: Object.values(session.channels) };
    }

    if (!opts.member) {
      throw new Error(`操作 ${opts.action} 必须指定 member。`);
    }
    const member = this.requireMember(session, opts.member);

    if (opts.action === "subscribe") {
      if (!session.channels[chName]) {
        const info: ChannelInfo = {
          name: chName,
          topic: opts.topic || "",
          creator: opts.actor || opts.member,
          archived: false,
          createdAt: new Date().toISOString(),
        };
        this.store.upsertChannel(session, info);
        this.broadcast({ type: "channel", swarmId, data: info });
      }
      if (!member.channels.includes(chName)) {
        member.channels = [...member.channels, chName];
        this.store.upsertMember(session, member);
        this.broadcast({ type: "member", swarmId, data: member });
      }
      return { channels: Object.values(session.channels), member };
    }

    if (opts.action === "unsubscribe") {
      if (chName === "main") {
        throw new Error("不能退订默认 #main 频道。");
      }
      member.channels = member.channels.filter((c) => c !== chName);
      this.store.upsertMember(session, member);
      this.broadcast({ type: "member", swarmId, data: member });
      return { channels: Object.values(session.channels), member };
    }

    throw new Error(`不支持的频道操作: ${String(opts.action)}`);
  }

  getMessages(swarmId: string, opts?: { since?: number; channel?: string }): BoardMessage[] {
    const session = this.requireSwarm(swarmId);
    const since = opts?.since ?? 0;
    const ch = opts?.channel?.trim().toLowerCase();
    return session.messages.filter((m) => {
      if (m.seq <= since) return false;
      if (ch && m.channel !== ch) return false;
      return true;
    });
  }

  private matchesWaitFilter(
    session: SwarmSession,
    msg: BoardMessage,
    target?: string,
    mentionsOnly = true,
  ): boolean {
    if (!target || !mentionsOnly) return true;
    const targetLower = target.trim().toLowerCase();
    if (msg.isBroadcast) return true;
    if (msg.mentions.some((m) => m === targetLower || targetLower.startsWith(`${m}-`))) {
      return true;
    }
    const member = session.members[target];
    if (member) {
      if (member.group && msg.mentions.includes(member.group.toLowerCase())) return true;
      if (msg.channelMentions.some((ch) => member.channels.includes(ch))) return true;
    }
    return false;
  }

  waitMessages(swarmId: string, query: WaitMessagesQuery): Promise<WaitMessagesResult> {
    const session = this.requireSwarm(swarmId);
    const since = Number.isFinite(query.since) ? query.since : 0;
    const mentionsOnly = query.mentionsOnly !== false;
    const timeoutSec = Math.min(Math.max(query.timeoutSec ?? 45, 1), 300);

    const immediate = session.messages.filter(
      (m) => m.seq > since && this.matchesWaitFilter(session, m, query.target, mentionsOnly),
    );
    if (immediate.length > 0) {
      return Promise.resolve({
        timedOut: false,
        messages: immediate,
        working: this.getWorkingMembers(session),
        workingDetails: this.getWorkingDetails(session),
        status: session.status,
      });
    }

    return new Promise<WaitMessagesResult>((resolve) => {
      const waiter: Waiter = {
        swarmId,
        since,
        target: query.target,
        mentionsOnly,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          const current = this.store.getSwarm(swarmId);
          resolve({
            timedOut: true,
            messages: [],
            working: current ? this.getWorkingMembers(current) : [],
            workingDetails: current ? this.getWorkingDetails(current) : [],
            status: current?.status ?? "idle",
          });
        }, timeoutSec * 1000),
      };
      this.waiters.add(waiter);
    });
  }

  private notifyWaiters(session: SwarmSession, msg: BoardMessage): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.swarmId !== session.id) continue;
      if (msg.seq <= waiter.since) continue;
      if (!this.matchesWaitFilter(session, msg, waiter.target, waiter.mentionsOnly)) continue;
      clearTimeout(waiter.timer);
      this.waiters.delete(waiter);
      const matched = session.messages.filter(
        (m) =>
          m.seq > waiter.since &&
          this.matchesWaitFilter(session, m, waiter.target, waiter.mentionsOnly),
      );
      waiter.resolve({
        timedOut: false,
        messages: matched.length > 0 ? matched : [msg],
        working: this.getWorkingMembers(session),
        workingDetails: this.getWorkingDetails(session),
        status: session.status,
      });
    }
  }

  async refreshDiffs(
    swarmId: string,
    onlyMember?: string,
  ): Promise<{ diffs: SwarmSession["diffs"]; conflicts: SwarmSession["conflicts"] }> {
    const session = this.requireSwarm(swarmId);
    const targets = onlyMember
      ? [this.requireMember(session, onlyMember)]
      : Object.values(session.members).filter((m) => m.status !== "killed");

    for (const member of targets) {
      const summary = await computeMemberDiff(session.repoRoot, member);
      if (summary) {
        session.diffs[member.name] = summary;
      }
    }
    session.conflicts = detectFileConflicts(session.diffs);
    this.store.saveSwarm(session);

    const payload = { diffs: session.diffs, conflicts: session.conflicts };
    this.broadcast({ type: "diffs", swarmId, data: payload });
    return payload;
  }

  async getMemberPatch(swarmId: string, memberName: string): Promise<string> {
    const session = this.requireSwarm(swarmId);
    const member = this.requireMember(session, memberName);
    return gitGetMemberPatch(session.repoRoot, member);
  }

  async mergeMember(
    swarmId: string,
    memberName: string,
  ): Promise<{ ok: boolean; output: string }> {
    const session = this.requireSwarm(swarmId);
    const member = this.requireMember(session, memberName);
    const res = await mergeMemberBranch(session.repoRoot, member);
    if (res.ok) {
      await this.refreshDiffs(swarmId);
    }
    return res;
  }

  addAttachment(
    swarmId: string,
    opts: {
      sourcePath?: string;
      base64Content?: string;
      filename: string;
      mimeType: string;
      caption: string;
      sender: string;
    },
  ): AttachmentRecord {
    const session = this.requireSwarm(swarmId);
    const record = this.store.saveAttachment(session, opts);
    this.broadcast({ type: "attachment", swarmId, data: record });
    return record;
  }

  getAttachmentFile(
    swarmId: string,
    attId: string,
  ): { path: string; record: AttachmentRecord } | null {
    return this.store.getAttachmentFilePath(swarmId, attId);
  }

  private async checkStalls(): Promise<void> {
    const nowMs = Date.now();
    for (const session of this.store.listSwarms()) {
      if (session.status === "done" || session.status === "stalled") continue;
      const activeMembers = Object.values(session.members).filter((m) => m.status !== "killed");
      if (activeMembers.length === 0) continue;
      if (activeMembers.some((m) => m.status === "working")) continue;

      const lastMsg = session.messages[session.messages.length - 1];
      const lastActivityIso = lastMsg?.createdAt || session.updatedAt;
      const elapsedSec = (nowMs - Date.parse(lastActivityIso)) / 1000;
      if (elapsedSec < session.stallTimeoutSec) continue;

      session.status = "stalled";
      this.store.saveSwarm(session);
      this.broadcast({
        type: "status",
        swarmId: session.id,
        data: { status: session.status, title: session.title },
      });

      await this.postMessage(session.id, {
        sender: "monitor",
        text: `@coordinator [stall] 全员已静默超过 ${session.stallTimeoutSec}s，请检查最新进度或分配下一步。`,
        channel: "main",
      });
    }
  }
}
