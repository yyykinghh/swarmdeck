/**
 * SwarmDeck 核心类型定义
 * 涵盖 Swarm 会话、成员四态机、消息板、频道、工作区 Diff、附件时间线与 SSE 事件
 */

export type RunnerKind =
  | "zcode"
  | "claude"
  | "codex"
  | "deepseekharness"
  | "mock"
  | "custom";

export type MemberStatus = "waiting" | "working" | "stopped" | "killed";

export type WorkspaceMode = "inherit" | "share" | "branch";

export type SwarmOverallStatus = "running" | "idle" | "stalled" | "done";

export interface ChannelInfo {
  name: string;
  topic: string;
  creator: string;
  archived: boolean;
  createdAt: string;
}

export interface MemberDiffSummary {
  member: string;
  branch?: string;
  worktreePath: string;
  files: Array<{
    path: string;
    insertions: number;
    deletions: number;
    status: string;
  }>;
  totalInsertions: number;
  totalDeletions: number;
  updatedAt: string;
}

export interface FileConflict {
  file: string;
  members: string[];
}

export type EffortLevel = "low" | "medium" | "high";

export type SpeedMode = "fast" | "balanced" | "deep";

export interface MemberRecord {
  name: string;
  group?: string;
  role?: string;
  runner: RunnerKind;
  model?: string;
  effort?: EffortLevel;
  status: MemberStatus;
  workspaceMode: WorkspaceMode;
  workspacePath: string;
  branch?: string;
  brief: string;
  channels: string[];
  owner: string; // 创建者（coordinator 或某 worker）
  sessionId?: string;
  lastSeq: number;
  turns: number;
  done: boolean;
  lastError?: string;
  autoApprove?: boolean;
  createdAt: string;
  updatedAt: string;
  lastActiveAt?: string;
  turnStartedAt?: string;
  lastLogAt?: string;
  lastLogPreview?: string;
}

export interface BoardMessage {
  seq: number;
  channel: string;
  sender: string;
  text: string;
  mentions: string[];
  channelMentions: string[];
  refs: number[]; // 引用的 #seq 列表
  isBroadcast: boolean;
  tags: string[]; // 如 done / stall / error / human
  createdAt: string;
}

export interface AttachmentRecord {
  id: string;
  swarmId: string;
  sender: string;
  filename: string;
  storedName: string;
  mimeType: string;
  size: number;
  caption: string;
  createdAt: string;
}

export interface OverviewData {
  goal: string;
  summary: string;
  updatedAt: string;
  updatedBy: string;
}

export interface LiveLogEntry {
  id: number;
  member: string;
  stream: "stdout" | "stderr" | "system";
  text: string;
  timestamp: string;
}

export interface SwarmSession {
  id: string;
  title: string;
  repoRoot: string;
  defaultRunner: RunnerKind;
  defaultModel?: string;
  speedMode?: SpeedMode;
  turnTimeoutSec?: number;
  repoSnapshot?: string;
  status: SwarmOverallStatus;
  stallTimeoutSec: number;
  createdAt: string;
  updatedAt: string;
  overview: OverviewData;
  channels: Record<string, ChannelInfo>;
  members: Record<string, MemberRecord>;
  messages: BoardMessage[];
  attachments: AttachmentRecord[];
  diffs: Record<string, MemberDiffSummary>;
  conflicts: FileConflict[];
  nextSeq: number;
}

export type ModelTier = "cheap" | "balanced" | "strong";

export interface ModelOption {
  runner: RunnerKind;
  model: string;
  label: string;
  tier: ModelTier;
  aliases: string[];
  source: "local-config" | "builtin";
  installed: boolean;
}

export interface ModelPreferenceEntry {
  runner: RunnerKind;
  model: string;
  label?: string;
  tier?: ModelTier;
  query?: string;
  updatedAt: string;
}

export interface SwarmDeckConfig {
  default?: ModelPreferenceEntry;
  roles?: Record<string, ModelPreferenceEntry>;
  updatedAt?: string;
}

export interface ModelResolution {
  matched: boolean;
  runner: RunnerKind;
  model: string;
  label: string;
  tier: ModelTier;
  isDefaultCheap: boolean;
  source: "explicit" | "role-pref" | "default-pref" | "auto-cheap";
  reminder?: string;
  candidates: ModelOption[];
}

export interface SwarmSnapshot {
  swarm: SwarmSession;
  boardUrl: string;
  daemonPid: number;
  daemonPort: number;
  modelNotice?: {
    runner: RunnerKind;
    model: string;
    label: string;
    isDefaultCheap: boolean;
    reminder?: string;
  };
}

export interface DaemonLockInfo {
  pid: number;
  port: number;
  token: string;
  startedAt: string;
  version: string;
}

export type SSEEventPayload =
  | { type: "snapshot"; data: SwarmSnapshot }
  | { type: "message"; swarmId: string; data: BoardMessage }
  | { type: "member"; swarmId: string; data: MemberRecord }
  | { type: "overview"; swarmId: string; data: OverviewData }
  | { type: "channel"; swarmId: string; data: ChannelInfo }
  | { type: "attachment"; swarmId: string; data: AttachmentRecord }
  | { type: "log"; swarmId: string; data: LiveLogEntry }
  | {
      type: "diffs";
      swarmId: string;
      data: { diffs: Record<string, MemberDiffSummary>; conflicts: FileConflict[] };
    }
  | { type: "status"; swarmId: string; data: { status: SwarmOverallStatus; title: string } };
