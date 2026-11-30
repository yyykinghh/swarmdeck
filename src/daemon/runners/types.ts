import type { MemberRecord, RunnerKind } from "../../shared/types.js";

export interface RunnerExecutionContext {
  swarmId: string;
  member: MemberRecord;
  prompt: string;
  cwd: string;
  daemonUrl: string;
  daemonToken: string;
  cliCommand: string;
  onLog: (stream: "stdout" | "stderr" | "system", text: string) => void;
  onSessionId: (sessionId: string) => void;
}

export interface RunnerExecutionResult {
  exitCode: number;
  outputText: string;
  sessionId?: string;
  error?: string;
}

export interface RunnerHandle {
  pid?: number;
  kill: () => void;
  done: Promise<RunnerExecutionResult>;
}

export interface RunnerAdapter {
  readonly kind: RunnerKind;
  readonly displayName: string;
  readonly defaultBinary: string;
  readonly supportsNativeResume: boolean;
  readonly supportsModelFlag: boolean;
  readonly notes: string;
  detectBinary: () => Promise<{ available: boolean; command: string; resolvedPath?: string }>;
  runTurn: (ctx: RunnerExecutionContext) => RunnerHandle;
}
