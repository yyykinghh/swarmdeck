import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ensureDir,
  getAttachmentsDir,
  getSwarmDir,
  getSwarmsDataDir,
} from "../shared/paths.js";
import type {
  AttachmentRecord,
  BoardMessage,
  ChannelInfo,
  MemberRecord,
  OverviewData,
  RunnerKind,
  SwarmSession,
} from "../shared/types.js";

/**
 * 纯 JS 零原生编译依赖的持久化存储层：
 * - state.json 存放会话元信息、成员名册、频道与附件索引（原子重命名写入）
 * - messages.jsonl 存放 Append-Only 消息板日志，崩溃安全且可按序重放
 */
export class SwarmStore {
  private sessions = new Map<string, SwarmSession>();

  constructor() {
    this.loadExisting();
  }

  private loadExisting(): void {
    const root = getSwarmsDataDir();
    if (!fs.existsSync(root)) return;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const swarmId = entry.name;
      const stateFile = path.join(root, swarmId, "state.json");
      if (!fs.existsSync(stateFile)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Omit<
          SwarmSession,
          "messages"
        >;
        const messages = this.readMessagesFile(swarmId);
        const session: SwarmSession = {
          ...meta,
          messages,
          nextSeq: Math.max(meta.nextSeq || 1, (messages[messages.length - 1]?.seq || 0) + 1),
        };
        // 服务重启后，原先未 kill 的成员状态置为 stopped，等下次 @mention 自动唤醒
        for (const m of Object.values(session.members)) {
          if (m.status === "working" || m.status === "waiting") {
            m.status = "stopped";
          }
        }
        this.sessions.set(swarmId, session);
      } catch {
        // 跳过损坏目录
      }
    }
  }

  private readMessagesFile(swarmId: string): BoardMessage[] {
    const msgFile = path.join(getSwarmDir(swarmId), "messages.jsonl");
    if (!fs.existsSync(msgFile)) return [];
    const lines = fs.readFileSync(msgFile, "utf8").split(/\r?\n/).filter(Boolean);
    const result: BoardMessage[] = [];
    for (const line of lines) {
      try {
        result.push(JSON.parse(line) as BoardMessage);
      } catch {
        // 忽略尾部半行
      }
    }
    return result;
  }

  private saveMeta(session: SwarmSession): void {
    const dir = getSwarmDir(session.id);
    ensureDir(dir);
    const { messages: _omit, ...meta } = session;
    const stateFile = path.join(dir, "state.json");
    const tmpFile = `${stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(meta, null, 2), "utf8");
    fs.renameSync(tmpFile, stateFile);
  }

  private appendMessageFile(swarmId: string, msg: BoardMessage): void {
    const dir = getSwarmDir(swarmId);
    ensureDir(dir);
    const msgFile = path.join(dir, "messages.jsonl");
    fs.appendFileSync(msgFile, `${JSON.stringify(msg)}\n`, "utf8");
  }

  createSwarm(opts: {
    title: string;
    goal?: string;
    repoRoot: string;
    defaultRunner: RunnerKind;
    defaultModel?: string;
    stallTimeoutSec?: number;
  }): SwarmSession {
    const id = `sw_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const now = new Date().toISOString();
    const session: SwarmSession = {
      id,
      title: opts.title.trim() || "Untitled Swarm",
      repoRoot: path.resolve(opts.repoRoot),
      defaultRunner: opts.defaultRunner,
      defaultModel: opts.defaultModel,
      status: "idle",
      stallTimeoutSec: opts.stallTimeoutSec ?? 180,
      createdAt: now,
      updatedAt: now,
      overview: {
        goal: (opts.goal || opts.title || "").trim(),
        summary: "",
        updatedAt: now,
        updatedBy: "coordinator",
      },
      channels: {
        main: {
          name: "main",
          topic: "Cross-area decisions, milestones, and final deliverables",
          creator: "coordinator",
          archived: false,
          createdAt: now,
        },
      },
      members: {},
      messages: [],
      attachments: [],
      diffs: {},
      conflicts: [],
      nextSeq: 1,
    };
    this.sessions.set(id, session);
    this.saveMeta(session);
    return session;
  }

  getSwarm(swarmId: string): SwarmSession | undefined {
    return this.sessions.get(swarmId);
  }

  listSwarms(): SwarmSession[] {
    return [...this.sessions.values()].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  saveSwarm(session: SwarmSession): void {
    session.updatedAt = new Date().toISOString();
    this.saveMeta(session);
  }

  appendMessage(session: SwarmSession, msg: Omit<BoardMessage, "seq" | "createdAt">): BoardMessage {
    const full: BoardMessage = {
      ...msg,
      seq: session.nextSeq++,
      createdAt: new Date().toISOString(),
    };
    session.messages.push(full);
    session.updatedAt = full.createdAt;
    this.appendMessageFile(session.id, full);
    this.saveMeta(session);
    return full;
  }

  upsertMember(session: SwarmSession, member: MemberRecord): void {
    member.updatedAt = new Date().toISOString();
    session.members[member.name] = member;
    this.saveSwarm(session);
  }

  upsertChannel(session: SwarmSession, channel: ChannelInfo): void {
    session.channels[channel.name] = channel;
    this.saveSwarm(session);
  }

  updateOverview(session: SwarmSession, patch: Partial<OverviewData>): OverviewData {
    session.overview = {
      ...session.overview,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.saveSwarm(session);
    return session.overview;
  }

  saveAttachment(
    session: SwarmSession,
    opts: {
      sourcePath?: string;
      base64Content?: string;
      filename: string;
      mimeType: string;
      caption: string;
      sender: string;
    },
  ): AttachmentRecord {
    const attachDir = getAttachmentsDir(session.id);
    ensureDir(attachDir);
    const id = `att_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const safeName = path.basename(opts.filename).replace(/[^a-zA-Z0-9._-]/g, "_");
    const storedName = `${id}_${safeName}`;
    const destPath = path.join(attachDir, storedName);

    let size = 0;
    if (opts.sourcePath) {
      fs.copyFileSync(opts.sourcePath, destPath);
      size = fs.statSync(destPath).size;
    } else if (opts.base64Content) {
      const buf = Buffer.from(opts.base64Content, "base64");
      fs.writeFileSync(destPath, buf);
      size = buf.length;
    } else {
      throw new Error("必须提供 sourcePath 或 base64Content");
    }

    const record: AttachmentRecord = {
      id,
      swarmId: session.id,
      sender: opts.sender,
      filename: safeName,
      storedName,
      mimeType: opts.mimeType,
      size,
      caption: opts.caption,
      createdAt: new Date().toISOString(),
    };
    session.attachments.push(record);
    this.saveSwarm(session);
    return record;
  }

  getAttachmentFilePath(swarmId: string, attachmentId: string): { path: string; record: AttachmentRecord } | null {
    const session = this.sessions.get(swarmId);
    if (!session) return null;
    const record = session.attachments.find((a) => a.id === attachmentId);
    if (!record) return null;
    const fullPath = path.join(getAttachmentsDir(swarmId), record.storedName);
    if (!fs.existsSync(fullPath)) return null;
    return { path: fullPath, record };
  }
}
