import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DaemonClient, ensureDaemon } from "../shared/client.js";
import {
  getDaemonLogPath,
  readActiveSwarmId,
  readDaemonLock,
  writeActiveSwarmId,
} from "../shared/paths.js";
import type {
  BoardMessage,
  ChannelInfo,
  MemberDiffSummary,
  MemberRecord,
  RunnerKind,
  SwarmSession,
  SwarmSnapshot,
} from "../shared/types.js";

const execFileAsync = promisify(execFile);

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        const key = arg.slice(2, eqIdx);
        const val = arg.slice(eqIdx + 1);
        flags[key] = val;
        continue;
      }
      const key = arg.slice(2);
      if (key.startsWith("no-")) {
        flags[key.slice(3)] = false;
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
      continue;
    }
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg === "-v") {
      flags.version = true;
      continue;
    }
    positionals.push(arg);
  }

  return { positionals, flags };
}

function getStringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === "string" ? val : undefined;
}

function getBoolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true;
}

function getNumberFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const raw = getStringFlag(flags, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`参数 --${key} 需要数字，收到：${raw}`);
  }
  return n;
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) {
    return "";
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function resolveTextInput(
  flags: Record<string, string | boolean>,
  inlineText?: string,
  fileFlag = "file",
): Promise<string> {
  if (getBoolFlag(flags, "stdin")) {
    const text = await readStdinText();
    if (!text.trim()) throw new Error("启用了 --stdin，但标准输入为空。");
    return text.trimEnd();
  }
  const filePath = getStringFlag(flags, fileFlag);
  if (filePath) {
    const abs = path.resolve(process.cwd(), filePath);
    if (!fs.existsSync(abs)) throw new Error(`找不到文件：${abs}`);
    return fs.readFileSync(abs, "utf8").trimEnd();
  }
  if (inlineText !== undefined && inlineText.length > 0) {
    return inlineText;
  }
  return "";
}

function resolveSwarmId(flags: Record<string, string | boolean>, cwd = process.cwd()): string {
  const explicit = getStringFlag(flags, "swarm");
  if (explicit) return explicit;
  const active = readActiveSwarmId(cwd);
  if (active) return active;
  throw new Error(
    "未找到活跃 Swarm ID。请先运行 `swarmdeck init \"<title>\"`，或传入 `--swarm <id>` / 设置环境变量 SWARMDECK_SWARM_ID。",
  );
}

function openBrowser(url: string): void {
  const platform = process.platform;
  if (platform === "win32") {
    const child = spawn("cmd", ["/c", "start", "", url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    return;
  }
  const cmd = platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(cmd, [url], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

function detectMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".bmp": "image/bmp",
    ".pdf": "application/pdf",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".log": "text/plain; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
  };
  return map[ext] ?? "application/octet-stream";
}

function getPackageRoot(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(thisDir, ".."),
    path.resolve(thisDir, "../.."),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "package.json"))) return c;
  }
  return path.resolve(thisDir, "..");
}

function getCliVersion(): string {
  try {
    const pkgPath = path.join(getPackageRoot(), "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function padRight(text: string, width: number): string {
  if (text.length >= width) return text;
  return text + " ".repeat(width - text.length);
}

function printTable(headers: string[], rows: string[][]): void {
  const widths = headers.map((h, idx) =>
    Math.max(h.length, ...rows.map((r) => (r[idx] ?? "").length)),
  );
  const headerLine = headers.map((h, i) => padRight(h, widths[i])).join("  ");
  const sepLine = widths.map((w) => "-".repeat(w)).join("  ");
  console.log(headerLine);
  console.log(sepLine);
  for (const row of rows) {
    console.log(row.map((cell, i) => padRight(cell ?? "", widths[i])).join("  "));
  }
}

function printJson(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

function unwrapSnapshot(
  res: SwarmSnapshot | SwarmSession,
  client: DaemonClient,
): { swarm: SwarmSession; boardUrl: string } {
  if ("swarm" in res && res.swarm) {
    return {
      swarm: res.swarm,
      boardUrl: res.boardUrl || client.boardUrl(res.swarm.id),
    };
  }
  const swarm = res as SwarmSession;
  return {
    swarm,
    boardUrl: client.boardUrl(swarm.id),
  };
}

function formatMessages(messages: BoardMessage[]): void {
  if (messages.length === 0) {
    console.log("（暂无消息）");
    return;
  }
  for (const msg of messages) {
    const time = msg.createdAt ? msg.createdAt.slice(11, 19) : "";
    const ch = msg.channel && msg.channel !== "main" ? ` [#${msg.channel}]` : "";
    const tags = msg.tags?.length ? ` [${msg.tags.join(",")}]` : "";
    console.log(`#${msg.seq} [${time}] ${msg.sender}${ch}${tags}: ${msg.text}`);
  }
}

async function cmdInit(args: ParsedArgs): Promise<void> {
  const title = args.positionals.join(" ").trim() || "SwarmDeck Session";
  const cwd = path.resolve(getStringFlag(args.flags, "cwd") || process.cwd());
  const runner = getStringFlag(args.flags, "runner") as RunnerKind | undefined;
  const model = getStringFlag(args.flags, "model");
  const modelQuery = getStringFlag(args.flags, "model-query");
  const speedMode = (getStringFlag(args.flags, "speed") || "fast") as "fast" | "balanced" | "deep";
  const turnTimeoutSec = getNumberFlag(args.flags, "turn-timeout");
  const goal = getStringFlag(args.flags, "goal") || "";
  const stallTimeoutSec = getNumberFlag(args.flags, "stall-timeout");
  const shouldOpen = getBoolFlag(args.flags, "open");
  const asJson = getBoolFlag(args.flags, "json");

  const client = await ensureDaemon(true);
  const res = await client.request<
    (SwarmSnapshot & {
      modelNotice?: {
        runner: RunnerKind;
        model: string;
        label: string;
        isDefaultCheap: boolean;
        reminder?: string;
      };
    }) |
      SwarmSession
  >("POST", "/api/swarms", {
    title,
    repoRoot: cwd,
    defaultRunner: runner,
    defaultModel: model,
    modelQuery,
    speedMode,
    turnTimeoutSec,
    stallTimeoutSec,
    goal,
  });

  const { swarm, boardUrl } = unwrapSnapshot(res, client);
  const modelNotice = "modelNotice" in res ? res.modelNotice : undefined;
  writeActiveSwarmId(cwd, swarm.id);

  if (shouldOpen) {
    openBrowser(boardUrl);
  }

  if (asJson) {
    printJson({
      swarmId: swarm.id,
      title: swarm.title,
      status: swarm.status,
      defaultRunner: swarm.defaultRunner,
      defaultModel: swarm.defaultModel,
      modelNotice,
      board_url: boardUrl,
      boardUrl,
      repoRoot: swarm.repoRoot,
      daemonPid: client.pid,
      daemonPort: client.port,
    });
    return;
  }

  console.log(`Swarm 已创建: ${swarm.title}`);
  console.log(`swarmId:   ${swarm.id}`);
  console.log(`runner:    ${swarm.defaultRunner}${swarm.defaultModel ? ` (${swarm.defaultModel})` : ""}`);
  console.log(`repoRoot:  ${swarm.repoRoot}`);
  console.log(`board_url: ${boardUrl}`);
  if (modelNotice?.reminder) {
    console.log(`提示:      ${modelNotice.reminder}`);
  } else if (modelNotice?.isDefaultCheap) {
    console.log(
      `提示:      当前默认使用便宜模型 ${modelNotice.label}（${modelNotice.runner}），随时可说「以后蜂群用某某模型」永久切换。`,
    );
  }
}

async function cmdAdd(args: ParsedArgs): Promise<void> {
  const name = args.positionals[0];
  if (!name) throw new Error("用法: swarmdeck add <name> [options]");

  const swarmId = resolveSwarmId(args.flags);
  const asJson = getBoolFlag(args.flags, "json");
  const brief = await resolveTextInput(args.flags, getStringFlag(args.flags, "brief"), "brief-file");
  if (!brief) {
    throw new Error("请通过 --brief、--brief-file 或 --stdin 提供成员任务描述（brief）。");
  }

  const tasksRaw = getStringFlag(args.flags, "tasks");
  const tasks = tasksRaw
    ? tasksRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const n = getNumberFlag(args.flags, "n");
  const autoApprove = args.flags["no-auto-approve"] ? false : true;
  const owner = getStringFlag(args.flags, "as") || process.env.SWARMDECK_MEMBER || "coordinator";

  const chRaw = getStringFlag(args.flags, "channel");
  const channels = chRaw
    ? chRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  const client = await ensureDaemon(true);
  const res = await client.request<{ members?: MemberRecord[]; member?: MemberRecord }>(
    "POST",
    `/api/swarms/${encodeURIComponent(swarmId)}/members`,
    {
      name,
      brief,
      runner: getStringFlag(args.flags, "runner"),
      model: getStringFlag(args.flags, "model"),
      modelQuery: getStringFlag(args.flags, "model-query"),
      effort: getStringFlag(args.flags, "effort") as "low" | "medium" | "high" | undefined,
      workspaceMode: getStringFlag(args.flags, "workspace") || "inherit",
      channels,
      group: getStringFlag(args.flags, "group"),
      role: getStringFlag(args.flags, "role"),
      tasks,
      n,
      forkFrom: getStringFlag(args.flags, "fork"),
      autoApprove,
      owner,
    },
  );

  if (asJson) {
    printJson(res);
    return;
  }

  const added = res.members ?? (res.member ? [res.member] : []);
  if (added.length === 0) {
    console.log(`已添加成员 ${name}`);
    return;
  }
  for (const m of added) {
    console.log(
      `已添加 @${m.name} [${m.runner}${m.model ? `/${m.model}` : ""}] workspace=${m.workspaceMode} (${m.workspacePath})`,
    );
  }
}

async function cmdPost(args: ParsedArgs): Promise<void> {
  const swarmId = resolveSwarmId(args.flags);
  const asJson = getBoolFlag(args.flags, "json");
  const inline = args.positionals.join(" ");
  const text = await resolveTextInput(args.flags, inline, "file");
  if (!text) throw new Error("用法: swarmdeck post <text...> | --stdin | --file <path>");

  const sender = getStringFlag(args.flags, "as") || process.env.SWARMDECK_MEMBER || "coordinator";
  const channel = getStringFlag(args.flags, "channel") || process.env.SWARMDECK_CHANNEL || "main";

  const client = await ensureDaemon(true);
  const res = await client.request<{ message?: BoardMessage } | BoardMessage>(
    "POST",
    `/api/swarms/${encodeURIComponent(swarmId)}/messages`,
    { sender, text, channel },
  );
  const msg = "message" in res && res.message ? res.message : (res as BoardMessage);

  if (asJson) {
    printJson(msg);
    return;
  }
  console.log(`已发送 #${msg.seq} (${msg.sender} -> #${msg.channel})`);
}

async function cmdRead(args: ParsedArgs): Promise<void> {
  const swarmId = resolveSwarmId(args.flags);
  const asJson = getBoolFlag(args.flags, "json");
  const since = getNumberFlag(args.flags, "since");
  const limit = getNumberFlag(args.flags, "limit");
  const channel = getStringFlag(args.flags, "channel");

  const qs = new URLSearchParams();
  if (since !== undefined) qs.set("since", String(since));
  if (limit !== undefined) qs.set("limit", String(limit));
  if (channel) qs.set("channel", channel);

  const query = qs.toString() ? `?${qs.toString()}` : "";
  const client = await ensureDaemon(true);
  const res = await client.request<{ messages: BoardMessage[]; head?: number } | BoardMessage[]>(
    "GET",
    `/api/swarms/${encodeURIComponent(swarmId)}/messages${query}`,
  );

  const messages = Array.isArray(res) ? res : res.messages ?? [];
  if (asJson) {
    printJson(res);
    return;
  }
  formatMessages(messages);
}

async function cmdWait(args: ParsedArgs): Promise<void> {
  const swarmId = resolveSwarmId(args.flags);
  const asJson = getBoolFlag(args.flags, "json");
  const since = getNumberFlag(args.flags, "since") ?? 0;
  const target = getStringFlag(args.flags, "target") || process.env.SWARMDECK_MEMBER || "";
  const mentionsOnly = !getBoolFlag(args.flags, "all-events");
  const timeoutSec = getNumberFlag(args.flags, "timeout") ?? 45;

  const qs = new URLSearchParams({
    since: String(since),
    mentionsOnly: String(mentionsOnly),
    timeoutSec: String(timeoutSec),
  });
  if (target) qs.set("target", target);

  const client = await ensureDaemon(true);
  const res = await client.request<{
    timedOut: boolean;
    messages: BoardMessage[];
    working?: string[];
    workingDetails?: Array<{
      name: string;
      elapsedSec: number;
      lastLogPreview?: string;
      effort?: "low" | "medium" | "high";
    }>;
    status?: string;
  }>(
    "GET",
    `/api/swarms/${encodeURIComponent(swarmId)}/wait?${qs.toString()}`,
    undefined,
    (timeoutSec + 15) * 1000,
  );

  if (asJson) {
    printJson(res);
    return;
  }
  if (res.timedOut && (!res.messages || res.messages.length === 0)) {
    console.log(`等待超时（${timeoutSec}s），暂无新消息。当前状态: ${res.status ?? "unknown"}`);
  } else {
    formatMessages(res.messages ?? []);
  }
  if (res.workingDetails && res.workingDetails.length > 0) {
    console.log("\n当前仍在执行中的成员:");
    for (const w of res.workingDetails) {
      const eff = w.effort ? ` [${w.effort}]` : "";
      const preview = w.lastLogPreview ? ` | ${w.lastLogPreview}` : "";
      console.log(`  - @${w.name}${eff} 已运行 ${w.elapsedSec}s${preview}`);
    }
  }
}

async function cmdStatus(args: ParsedArgs): Promise<void> {
  const swarmId = resolveSwarmId(args.flags);
  const asJson = getBoolFlag(args.flags, "json");

  const client = await ensureDaemon(true);
  const raw = await client.request<SwarmSnapshot | SwarmSession>(
    "GET",
    `/api/swarms/${encodeURIComponent(swarmId)}`,
  );
  const { swarm, boardUrl } = unwrapSnapshot(raw, client);

  if (asJson) {
    printJson({ ...raw, board_url: boardUrl, boardUrl });
    return;
  }

  const swarmExtra = swarm as SwarmSession & { speedMode?: string };
  console.log(`Swarm:     ${swarm.title} (${swarm.id})`);
  console.log(
    `Status:    ${swarm.status}  |  Speed: ${swarmExtra.speedMode || "fast"}  |  Messages: ${swarm.nextSeq - 1}  |  Conflicts: ${swarm.conflicts.length}`,
  );
  console.log(`Repo:      ${swarm.repoRoot}`);
  console.log(`Board URL: ${boardUrl}`);
  console.log("");

  const members = Object.values(swarm.members);
  if (members.length === 0) {
    console.log("（暂无成员）");
    return;
  }

  printTable(
    ["Name", "Status", "Runner", "Model", "Effort", "Workspace", "Turns", "Done", "Seq"],
    members.map((m) => {
      const mExtra = m as MemberRecord & { effort?: string };
      return [
        m.name,
        m.status,
        m.runner,
        m.model || "-",
        mExtra.effort || "-",
        m.branch ? `${m.workspaceMode}:${m.branch}` : m.workspaceMode,
        String(m.turns),
        m.done ? "yes" : "no",
        `#${m.lastSeq}`,
      ];
    }),
  );

  if (swarm.conflicts.length > 0) {
    console.log("\n[!] 检测到文件冲突：");
    for (const c of swarm.conflicts) {
      console.log(`  - ${c.file}  <--  ${c.members.join(", ")}`);
    }
  }
}

async function cmdKill(args: ParsedArgs): Promise<void> {
  const name = args.positionals[0];
  if (!name) throw new Error("用法: swarmdeck kill <name>");
  const swarmId = resolveSwarmId(args.flags);
  const asJson = getBoolFlag(args.flags, "json");

  const client = await ensureDaemon(true);
  const res = await client.request<unknown>(
    "POST",
    `/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/kill`,
    {},
  );

  if (asJson) {
    printJson(res);
    return;
  }
  console.log(`已终止并清理成员 @${name}`);
}

async function cmdModel(args: ParsedArgs): Promise<void> {
  const [name, model] = args.positionals;
  const effort = getStringFlag(args.flags, "effort") as "low" | "medium" | "high" | undefined;
  const runner = getStringFlag(args.flags, "runner");
  if (!name || (!model && !effort && !runner)) {
    throw new Error("用法: swarmdeck model <name> <model> [--runner <kind>] [--effort low|medium|high]");
  }
  const swarmId = resolveSwarmId(args.flags);
  const asJson = getBoolFlag(args.flags, "json");

  const client = await ensureDaemon(true);
  const res = await client.request<unknown>(
    "POST",
    `/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/model`,
    { model: model || undefined, runner, effort },
  );

  if (asJson) {
    printJson(res);
    return;
  }
  const parts = [
    model ? `模型为 ${model}` : "",
    runner ? `runner=${runner}` : "",
    effort ? `effort=${effort}` : "",
  ].filter(Boolean);
  console.log(`已更新 @${name} (${parts.join(", ")})`);
}

async function cmdTitle(args: ParsedArgs): Promise<void> {
  const title = args.positionals.join(" ").trim();
  if (!title) throw new Error("用法: swarmdeck title <new-title>");
  const swarmId = resolveSwarmId(args.flags);
  const asJson = getBoolFlag(args.flags, "json");

  const client = await ensureDaemon(true);
  const res = await client.request<unknown>(
    "POST",
    `/api/swarms/${encodeURIComponent(swarmId)}/title`,
    { title },
  );

  if (asJson) {
    printJson(res);
    return;
  }
  console.log(`Swarm 标题已更新为：${title}`);
}

async function cmdWake(args: ParsedArgs): Promise<void> {
  const name = args.positionals[0];
  if (!name) throw new Error("用法: swarmdeck wake <name> [--note <text>]");
  const swarmId = resolveSwarmId(args.flags);
  const note = getStringFlag(args.flags, "note");
  const asJson = getBoolFlag(args.flags, "json");

  const client = await ensureDaemon(true);
  const res = await client.request<unknown>(
    "POST",
    `/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/wake`,
    { note },
  );

  if (asJson) {
    printJson(res);
    return;
  }
  console.log(`已唤醒 @${name}`);
}

async function cmdChannel(args: ParsedArgs): Promise<void> {
  const [sub, channelName, memberArg] = args.positionals;
  if (!sub) {
    throw new Error("用法: swarmdeck channel <create|subscribe|unsubscribe|archive|list> [args...]");
  }
  const swarmId = resolveSwarmId(args.flags);
  const asJson = getBoolFlag(args.flags, "json");
  const client = await ensureDaemon(true);

  if (sub === "list") {
    const raw = await client.request<SwarmSnapshot | SwarmSession>(
      "GET",
      `/api/swarms/${encodeURIComponent(swarmId)}`,
    );
    const { swarm } = unwrapSnapshot(raw, client);
    const channels = Object.values(swarm.channels) as ChannelInfo[];
    if (asJson) {
      printJson(channels);
      return;
    }
    printTable(
      ["Channel", "Archived", "Creator", "Topic"],
      channels.map((c) => [c.name, c.archived ? "yes" : "no", c.creator, c.topic || "-"]),
    );
    return;
  }

  if (!channelName) {
    throw new Error(`用法: swarmdeck channel ${sub} <channel-name>`);
  }

  const member =
    getStringFlag(args.flags, "member") ||
    memberArg ||
    getStringFlag(args.flags, "as") ||
    process.env.SWARMDECK_MEMBER ||
    "coordinator";

  const res = await client.request<unknown>(
    "POST",
    `/api/swarms/${encodeURIComponent(swarmId)}/channels`,
    {
      action: sub,
      channel: channelName,
      topic: getStringFlag(args.flags, "topic") || "",
      member,
      creator: member,
    },
  );

  if (asJson) {
    printJson(res);
    return;
  }
  console.log(`频道操作完成: ${sub} #${channelName}`);
}

async function cmdOverview(args: ParsedArgs): Promise<void> {
  const swarmId = resolveSwarmId(args.flags);
  const asJson = getBoolFlag(args.flags, "json");
  const goal = getStringFlag(args.flags, "goal");
  let summary = getStringFlag(args.flags, "summary");
  if (getBoolFlag(args.flags, "stdin")) {
    summary = (await readStdinText()).trimEnd();
  }
  if (goal === undefined && summary === undefined) {
    throw new Error("用法: swarmdeck overview [--goal <text>] [--summary <text>] [--stdin]");
  }

  const updatedBy = getStringFlag(args.flags, "as") || process.env.SWARMDECK_MEMBER || "coordinator";
  const client = await ensureDaemon(true);
  const res = await client.request<unknown>(
    "POST",
    `/api/swarms/${encodeURIComponent(swarmId)}/overview`,
    { goal, summary, updatedBy },
  );

  if (asJson) {
    printJson(res);
    return;
  }
  console.log("已更新 Swarm Overview 进度板。");
}

async function cmdAttach(args: ParsedArgs): Promise<void> {
  const filePath = args.positionals[0];
  if (!filePath) throw new Error("用法: swarmdeck attach <filePath> [--caption <text>] [--as <sender>]");
  const abs = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(abs)) throw new Error(`找不到附件文件：${abs}`);

  const swarmId = resolveSwarmId(args.flags);
  const asJson = getBoolFlag(args.flags, "json");
  const caption = getStringFlag(args.flags, "caption") || "";
  const sender = getStringFlag(args.flags, "as") || process.env.SWARMDECK_MEMBER || "coordinator";

  const buf = fs.readFileSync(abs);
  const filename = path.basename(abs);
  const mimeType = detectMimeType(abs);

  const client = await ensureDaemon(true);
  const res = await client.request<unknown>(
    "POST",
    `/api/swarms/${encodeURIComponent(swarmId)}/attachments`,
    {
      sender,
      filename,
      mimeType,
      base64Content: buf.toString("base64"),
      caption,
    },
  );

  if (asJson) {
    printJson(res);
    return;
  }
  console.log(`已上传附件 ${filename} (${mimeType}, ${buf.length} bytes)`);
}

async function cmdDiff(args: ParsedArgs): Promise<void> {
  const member = args.positionals[0];
  const swarmId = resolveSwarmId(args.flags);
  const refresh = getBoolFlag(args.flags, "refresh");
  const patch = getBoolFlag(args.flags, "patch");
  const asJson = getBoolFlag(args.flags, "json");

  const client = await ensureDaemon(true);

  if (patch) {
    if (!member) throw new Error("使用 --patch 时必须指定成员名：swarmdeck diff <member> --patch");
    const res = await client.request<{ member: string; patch: string } | string>(
      "GET",
      `/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(member)}/patch`,
    );
    if (asJson) {
      printJson(res);
      return;
    }
    const patchText = typeof res === "string" ? res : res.patch;
    console.log(patchText || "（无改动）");
    return;
  }

  let diffs: Record<string, MemberDiffSummary> = {};
  let conflicts: Array<{ file: string; members: string[] }> = [];

  if (refresh) {
    const res = await client.request<{
      diffs: Record<string, MemberDiffSummary>;
      conflicts: Array<{ file: string; members: string[] }>;
    }>("POST", `/api/swarms/${encodeURIComponent(swarmId)}/diffs/refresh`, {});
    diffs = res.diffs ?? {};
    conflicts = res.conflicts ?? [];
  } else {
    const raw = await client.request<SwarmSnapshot | SwarmSession>(
      "GET",
      `/api/swarms/${encodeURIComponent(swarmId)}`,
    );
    const { swarm } = unwrapSnapshot(raw, client);
    diffs = swarm.diffs ?? {};
    conflicts = swarm.conflicts ?? [];
  }

  if (member) {
    const single = diffs[member];
    if (asJson) {
      printJson({ member, diff: single ?? null, conflicts });
      return;
    }
    if (!single) {
      console.log(`成员 @${member} 暂无 Diff 记录（可尝试加 --refresh）。`);
      return;
    }
    console.log(
      `@${single.member} (${single.branch || single.worktreePath}): +${single.totalInsertions} -${single.totalDeletions}`,
    );
    for (const f of single.files) {
      console.log(`  [${f.status}] ${f.path} (+${f.insertions} -${f.deletions})`);
    }
    return;
  }

  if (asJson) {
    printJson({ diffs, conflicts });
    return;
  }

  const list = Object.values(diffs);
  if (list.length === 0) {
    console.log("（暂无成员工作区 Diff，可运行 `swarmdeck diff --refresh` 刷新）");
  } else {
    printTable(
      ["Member", "Branch", "Files", "+/-", "Worktree"],
      list.map((d) => [
        d.member,
        d.branch || "-",
        String(d.files.length),
        `+${d.totalInsertions}/-${d.totalDeletions}`,
        d.worktreePath,
      ]),
    );
  }

  if (conflicts.length > 0) {
    console.log("\n[!] 跨成员文件冲突预警：");
    for (const c of conflicts) {
      console.log(`  - ${c.file}  <--  ${c.members.join(", ")}`);
    }
  }
}

async function cmdMerge(args: ParsedArgs): Promise<void> {
  const member = args.positionals[0];
  if (!member) throw new Error("用法: swarmdeck merge <member>");
  const swarmId = resolveSwarmId(args.flags);
  const asJson = getBoolFlag(args.flags, "json");

  const client = await ensureDaemon(true);
  const res = await client.request<unknown>(
    "POST",
    `/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(member)}/merge`,
    {},
  );

  if (asJson) {
    printJson(res);
    return;
  }
  console.log(`已合并 @${member} 的工作区改动到主工作区。`);
}

async function cmdBoard(args: ParsedArgs): Promise<void> {
  const swarmId = resolveSwarmId(args.flags);
  const shouldOpen = getBoolFlag(args.flags, "open");
  const asJson = getBoolFlag(args.flags, "json");

  const client = await ensureDaemon(true);
  const boardUrl = client.boardUrl(swarmId);

  if (shouldOpen) {
    openBrowser(boardUrl);
  }

  if (asJson) {
    printJson({ swarmId, board_url: boardUrl, boardUrl });
    return;
  }
  console.log(boardUrl);
}

interface DoctorRunnerEntry {
  kind: string;
  displayName: string;
  command: string;
  available: boolean;
  resolvedPath?: string;
  supportsNativeResume?: boolean;
  supportsModelFlag?: boolean;
  notes?: string;
}

async function offlineProbeBinary(cmd: string): Promise<{ available: boolean; resolvedPath?: string }> {
  const finder = process.platform === "win32" ? "where" : "which";
  try {
    const { stdout } = await execFileAsync(finder, [cmd], { timeout: 3000 });
    const firstLine = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return { available: Boolean(firstLine), resolvedPath: firstLine };
  } catch {
    return { available: false };
  }
}

async function cmdDoctor(args: ParsedArgs): Promise<void> {
  const asJson = getBoolFlag(args.flags, "json");
  let entries: DoctorRunnerEntry[] = [];
  let source = "offline";

  try {
    const client = await ensureDaemon(false);
    const res = await client.request<DoctorRunnerEntry[] | { runners: DoctorRunnerEntry[] }>(
      "GET",
      "/api/runners",
    );
    entries = Array.isArray(res) ? res : res.runners ?? [];
    source = "daemon";
  } catch {
    const specs = [
      {
        kind: "zcode",
        displayName: "ZCode CLI",
        command: process.env.SWARMDECK_ZCODE_BIN || "zcode",
        notes: "支持 `zcode -p` 与 `--resume`；可用 SWARMDECK_ZCODE_BIN / SWARMDECK_ZCODE_MODEL_FLAG 覆盖",
      },
      {
        kind: "claude",
        displayName: "Claude Code CLI",
        command: process.env.SWARMDECK_CLAUDE_BIN || "claude",
        notes: "支持 `claude -p` 与 `--resume`；可用 SWARMDECK_CLAUDE_BIN 覆盖",
      },
      {
        kind: "codex",
        displayName: "Codex CLI",
        command: process.env.SWARMDECK_CODEX_BIN || "codex",
        notes: "支持 `codex exec`；可用 SWARMDECK_CODEX_BIN 覆盖",
      },
      {
        kind: "deepseekharness",
        displayName: "DeepSeek Harness (dsh)",
        command: process.env.SWARMDECK_DSH_BIN || "dsh",
        notes: "支持 `dsh --profile headless`；可用 SWARMDECK_DSH_BIN / SWARMDECK_DSH_RESUME_FLAG 覆盖",
      },
    ];
    entries = await Promise.all(
      specs.map(async (s) => {
        const probe = await offlineProbeBinary(s.command);
        return {
          kind: s.kind,
          displayName: s.displayName,
          command: s.command,
          available: probe.available,
          resolvedPath: probe.resolvedPath,
          notes: s.notes,
        };
      }),
    );
  }

  if (asJson) {
    printJson({ source, runners: entries });
    return;
  }

  console.log(`SwarmDeck Runner 诊断报告 (source: ${source})\n`);
  printTable(
    ["Runner", "Status", "Command", "Path"],
    entries.map((e) => [
      e.kind,
      e.available ? "OK" : "MISSING",
      e.command,
      e.resolvedPath || "-",
    ]),
  );

  const missing = entries.filter((e) => !e.available && e.kind !== "mock" && e.kind !== "custom");
  if (missing.length > 0) {
    console.log("\n配置建议：");
    for (const m of missing) {
      console.log(`  - ${m.kind}: 未在 PATH 找到 '${m.command}'。${m.notes || ""}`);
    }
  }
}

interface CliModelOption {
  runner: RunnerKind;
  model: string;
  label: string;
  tier: "cheap" | "balanced" | "strong";
  aliases: string[];
  source: "local-config" | "builtin";
  installed: boolean;
}

interface CliModelPrefEntry {
  runner: RunnerKind;
  model: string;
  label?: string;
  tier?: "cheap" | "balanced" | "strong";
  query?: string;
  updatedAt: string;
}

interface CliSwarmDeckConfig {
  default?: CliModelPrefEntry;
  roles?: Record<string, CliModelPrefEntry>;
  updatedAt?: string;
}

interface CliModelResolution {
  matched: boolean;
  runner: RunnerKind;
  model: string;
  label: string;
  tier: "cheap" | "balanced" | "strong";
  isDefaultCheap: boolean;
  source: "explicit" | "role-pref" | "default-pref" | "auto-cheap";
  reminder?: string;
  candidates: CliModelOption[];
}

async function cmdModelPref(args: ParsedArgs): Promise<void> {
  const sub = args.positionals[0] || "show";
  const asJson = getBoolFlag(args.flags, "json");
  const repoRoot = path.resolve(getStringFlag(args.flags, "cwd") || process.cwd());
  const client = await ensureDaemon(true);

  if (sub === "show") {
    const res = await client.request<{
      options: CliModelOption[];
      config: CliSwarmDeckConfig;
      autoCheap: CliModelResolution;
    }>("GET", `/api/models/discover?repoRoot=${encodeURIComponent(repoRoot)}`);

    if (asJson) {
      printJson({ config: res.config, autoCheap: res.autoCheap });
      return;
    }

    const hasDefault = Boolean(res.config?.default);
    const roles = res.config?.roles ? Object.entries(res.config.roles) : [];
    if (!hasDefault && roles.length === 0) {
      console.log("当前未配置持久化模型偏好。");
      console.log(
        `自动便宜兜底: ${res.autoCheap.label} (${res.autoCheap.runner}/${res.autoCheap.model})`,
      );
      if (res.autoCheap.reminder) {
        console.log(`提示: ${res.autoCheap.reminder}`);
      }
      return;
    }

    if (res.config.default) {
      const d = res.config.default;
      console.log(`默认偏好: ${d.label || d.model} (${d.runner}/${d.model})${d.tier ? ` [${d.tier}]` : ""}`);
    }
    for (const [role, entry] of roles) {
      console.log(
        `角色 [${role}]: ${entry.label || entry.model} (${entry.runner}/${entry.model})${entry.tier ? ` [${entry.tier}]` : ""}`,
      );
    }
    return;
  }

  if (sub === "discover") {
    const res = await client.request<{
      options: CliModelOption[];
      config: CliSwarmDeckConfig;
      autoCheap: CliModelResolution;
    }>("GET", `/api/models/discover?repoRoot=${encodeURIComponent(repoRoot)}`);

    if (asJson) {
      printJson(res);
      return;
    }

    printTable(
      ["Runner", "Model", "Label", "Tier", "Source", "Installed"],
      res.options.map((o) => [
        o.runner,
        o.model,
        o.label,
        o.tier,
        o.source,
        o.installed ? "yes" : "no",
      ]),
    );
    return;
  }

  if (sub === "resolve") {
    const query = args.positionals.slice(1).join(" ").trim();
    const runner = getStringFlag(args.flags, "runner");
    const role = getStringFlag(args.flags, "role");
    const model = getStringFlag(args.flags, "model");
    const res = await client.request<CliModelResolution>("POST", "/api/models/resolve", {
      repoRoot,
      query: query || undefined,
      runner,
      model,
      role,
    });

    if (asJson) {
      printJson(res);
      return;
    }
    console.log(
      `匹配结果: ${res.label} (${res.runner}/${res.model}) [${res.tier}] source=${res.source}${res.isDefaultCheap ? " (auto-cheap)" : ""}`,
    );
    if (res.reminder) console.log(`提示: ${res.reminder}`);
    return;
  }

  if (sub === "set") {
    const query = args.positionals.slice(1).join(" ").trim();
    const runner = getStringFlag(args.flags, "runner");
    const model = getStringFlag(args.flags, "model");
    const role = getStringFlag(args.flags, "role") || "default";
    const scope = getStringFlag(args.flags, "scope") || "global";

    if (!query && !model && !runner) {
      throw new Error("用法: swarmdeck model-pref set <query...> [--runner <kind>] [--role default|author|verifier] [--scope global|project]");
    }

    const res = await client.request<{
      resolution: CliModelResolution;
      config: CliSwarmDeckConfig;
    }>("POST", "/api/models/preference", {
      repoRoot,
      query: query || undefined,
      runner,
      model,
      role,
      scope,
    });

    if (asJson) {
      printJson(res);
      return;
    }
    console.log(
      `已记住 [${role}] 模型偏好 (${scope}): ${res.resolution.label} (${res.resolution.runner}/${res.resolution.model}) [${res.resolution.tier}]`,
    );
    return;
  }

  if (sub === "reset") {
    const role = getStringFlag(args.flags, "role");
    const scope = getStringFlag(args.flags, "scope");
    const qs = new URLSearchParams({ repoRoot });
    if (role) qs.set("role", role);
    if (scope) qs.set("scope", scope);

    const res = await client.request<{ config: CliSwarmDeckConfig }>(
      "DELETE",
      `/api/models/preference?${qs.toString()}`,
    );

    if (asJson) {
      printJson(res);
      return;
    }
    console.log("已清除模型偏好，将恢复自动选择便宜模型。");
    return;
  }

  throw new Error("用法: swarmdeck model-pref <show|discover|resolve|set|reset> [args...]");
}

async function cmdInstallSkill(args: ParsedArgs): Promise<void> {
  const target = (getStringFlag(args.flags, "target") || "all").toLowerCase();
  const asJson = getBoolFlag(args.flags, "json");

  const skillSrc = path.join(getPackageRoot(), "skill", "SKILL.md");
  if (!fs.existsSync(skillSrc)) {
    throw new Error(`找不到内置技能文件：${skillSrc}`);
  }
  const content = fs.readFileSync(skillSrc, "utf8");
  const home = os.homedir();
  const cwd = process.cwd();

  const targetMap: Record<string, string> = {
    zcode: path.join(home, ".zcode", "skills", "swarm", "SKILL.md"),
    claude: path.join(home, ".claude", "skills", "swarm", "SKILL.md"),
    codex: path.join(home, ".codex", "skills", "swarm", "SKILL.md"),
    deepseekharness: path.join(home, ".dsh", "skills", "swarm", "SKILL.md"),
    project: path.join(cwd, ".agents", "skills", "swarm", "SKILL.md"),
  };

  const selectedKeys =
    target === "all"
      ? ["zcode", "claude", "codex", "deepseekharness", "project"]
      : target.split(",").map((s) => s.trim()).filter(Boolean);

  const installed: Array<{ target: string; path: string }> = [];
  for (const key of selectedKeys) {
    const dest = targetMap[key];
    if (!dest) {
      throw new Error(
        `未知的 --target: ${key}。可选：zcode | claude | codex | deepseekharness | project | all`,
      );
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, "utf8");
    installed.push({ target: key, path: dest });
  }

  if (asJson) {
    printJson({ source: skillSrc, installed });
    return;
  }

  console.log("已安装 SwarmDeck `/swarm` 通用技能到以下目录：");
  for (const item of installed) {
    console.log(`  - [${item.target}] ${item.path}`);
  }
}

async function cmdDaemon(args: ParsedArgs): Promise<void> {
  const sub = args.positionals[0] || "status";
  const asJson = getBoolFlag(args.flags, "json");

  if (sub === "status") {
    const lock = readDaemonLock();
    try {
      const client = await ensureDaemon(false);
      const health = await client.request<unknown>("GET", "/api/health");
      if (asJson) {
        printJson({ running: true, lock, health });
        return;
      }
      console.log(`SwarmDeck Daemon 运行中: PID=${client.pid || lock?.pid} URL=${client.baseUrl}`);
    } catch {
      if (asJson) {
        printJson({ running: false, lock });
        return;
      }
      console.log("SwarmDeck Daemon 当前未运行。");
    }
    return;
  }

  if (sub === "stop") {
    try {
      const client = await ensureDaemon(false);
      await client.request<unknown>("POST", "/api/shutdown", {});
      if (asJson) {
        printJson({ stopped: true });
        return;
      }
      console.log("已向 SwarmDeck Daemon 发送优雅关闭信号。");
    } catch {
      if (asJson) {
        printJson({ stopped: false, reason: "not_running" });
        return;
      }
      console.log("SwarmDeck Daemon 未运行，无需关闭。");
    }
    return;
  }

  if (sub === "logs") {
    const logPath = getDaemonLogPath();
    if (!fs.existsSync(logPath)) {
      if (asJson) {
        printJson({ logPath, lines: [] });
        return;
      }
      console.log(`暂无日志文件：${logPath}`);
      return;
    }
    const maxLines = getNumberFlag(args.flags, "lines") ?? 80;
    const allLines = fs.readFileSync(logPath, "utf8").split(/\r?\n/);
    const tail = allLines.slice(-maxLines);
    if (asJson) {
      printJson({ logPath, lines: tail });
      return;
    }
    console.log(tail.join("\n"));
    return;
  }

  throw new Error("用法: swarmdeck daemon <status|stop|logs>");
}

function printHelp(): void {
  console.log(`SwarmDeck CLI v${getCliVersion()} — 通用多智能体蜂群引擎与实时看板

用法:
  swarmdeck <command> [options]   (别名: swd)

核心命令:
  init <title>                 初始化 Swarm 会话（自动懒加载 Daemon）并输出 board_url
    --goal <text>              总体目标
    --runner <kind>            默认 Runner: zcode|claude|codex|deepseekharness|mock|custom
    --model <name>             默认模型
    --model-query <text>       用自然语言指定本次模型（如“便宜模型”“sonnet”）
    --speed <mode>             速度模式: fast | balanced | deep（默认 fast）
    --turn-timeout <sec>       单轮超时熔断阈值（秒）
    --stall-timeout <sec>      Watchdog 静默告警阈值（秒）
    --cwd <path>               仓库根目录（默认当前目录）
    --open                     自动用默认浏览器打开看板

  add <name>                   添加成员并立即唤醒首轮执行
    --brief <text>             任务说明（或用 --brief-file <path> / --stdin）
    --runner <kind>            指定成员 Runner（支持混编）
    --model <name>             指定模型
    --model-query <text>       用自然语言临时指定该成员模型（不修改全局偏好）
    --effort <level>           思考深度: low | medium | high
    --workspace <mode>         inherit | share | branch（默认 inherit）
    --channel <name>           初始订阅频道
    --group <name>             分组名
    --role <role>              角色标签（author | verifier | investigator 等）
    --tasks "a,b,c"            分片批量创建 <name>-1..k
    --n <k>                    同质批量创建 <name>-1..k
    --fork <member>            从已有成员上下文分叉
    --no-auto-approve          禁用自动授权参数
    --as <owner>               指定创建者（默认 SWARMDECK_MEMBER || coordinator）

  post <text...>               向消息板发帖（支持 --stdin / --file / --channel / --as）
  read                         读取消息板（--since <N> --channel <ch> --limit <N>）
  wait                         长轮询等待新消息（--since <N> --target <name> --all-events --timeout 45）
  status                       查看 Swarm 整体状态、成员四态与文件冲突
  kill <name>                  永久终止成员并清理其独立 worktree
  model <name> <model>         原地切换成员模型或思考深度（--runner / --effort low|medium|high）
  title <new-title>            修改 Swarm 标题
  wake <name>                  手动唤醒成员（可选 --note <text>）
  channel <subcmd>             频道管理: create | subscribe | unsubscribe | archive | list
  overview                     更新 0-Token Overview 进度板（--goal / --summary / --stdin）
  attach <filePath>            上传图片或文件附件到时间线（--caption / --as）
  diff [member]                查看工作区改动摘要与冲突预警（--refresh / --patch）
  merge <member>               合并指定成员 worktree 改动到主工作区
  board [--open]               打印（或打开）当前看板 URL
  model-pref <subcmd>          模型偏好管理: show | discover | resolve | set | reset
  doctor                       检测 zcode / claude / codex / deepseekharness 安装状态
  install-skill                安装通用 SKILL.md（--target zcode|claude|codex|deepseekharness|project|all）
  daemon <status|stop|logs>    管理本机后台 Daemon

全局选项:
  --swarm <id>                 指定 Swarm ID（默认读取 .swarmdeck/active.json 或 SWARMDECK_SWARM_ID）
  --json                       以 JSON 格式输出结果
  -h, --help                   显示帮助
  -v, --version                显示版本`);
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  const cmd = parsed.positionals[0];

  if (getBoolFlag(parsed.flags, "version")) {
    console.log(getCliVersion());
    return;
  }
  if (!cmd || cmd === "help" || getBoolFlag(parsed.flags, "help")) {
    printHelp();
    return;
  }

  const subArgs: ParsedArgs = {
    positionals: parsed.positionals.slice(1),
    flags: parsed.flags,
  };

  switch (cmd) {
    case "init":
      await cmdInit(subArgs);
      break;
    case "add":
      await cmdAdd(subArgs);
      break;
    case "post":
      await cmdPost(subArgs);
      break;
    case "read":
      await cmdRead(subArgs);
      break;
    case "wait":
      await cmdWait(subArgs);
      break;
    case "status":
      await cmdStatus(subArgs);
      break;
    case "kill":
      await cmdKill(subArgs);
      break;
    case "model":
      await cmdModel(subArgs);
      break;
    case "title":
      await cmdTitle(subArgs);
      break;
    case "wake":
      await cmdWake(subArgs);
      break;
    case "channel":
      await cmdChannel(subArgs);
      break;
    case "overview":
      await cmdOverview(subArgs);
      break;
    case "attach":
      await cmdAttach(subArgs);
      break;
    case "diff":
      await cmdDiff(subArgs);
      break;
    case "merge":
      await cmdMerge(subArgs);
      break;
    case "board":
      await cmdBoard(subArgs);
      break;
    case "model-pref":
      await cmdModelPref(subArgs);
      break;
    case "doctor":
      await cmdDoctor(subArgs);
      break;
    case "install-skill":
      await cmdInstallSkill(subArgs);
      break;
    case "daemon":
      await cmdDaemon(subArgs);
      break;
    default:
      throw new Error(`未知命令: ${cmd}。运行 \`swarmdeck --help\` 查看可用命令。`);
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  if (process.argv.includes("--json")) {
    console.error(JSON.stringify({ error: msg }));
  } else {
    console.error(`错误: ${msg}`);
  }
  process.exit(1);
});
