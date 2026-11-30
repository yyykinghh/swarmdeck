import type { RunnerKind } from "../../shared/types.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { customAdapter } from "./custom.js";
import { deepseekHarnessAdapter } from "./deepseekharness.js";
import { mockAdapter } from "./mock.js";
import type { RunnerAdapter } from "./types.js";
import { zcodeAdapter } from "./zcode.js";

const RUNNERS: Record<RunnerKind, RunnerAdapter> = {
  zcode: zcodeAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
  deepseekharness: deepseekHarnessAdapter,
  mock: mockAdapter,
  custom: customAdapter,
};

export function getRunner(kind: RunnerKind): RunnerAdapter {
  const adapter = RUNNERS[kind];
  if (!adapter) {
    throw new Error(`未知的 Runner 类型: ${String(kind)}`);
  }
  return adapter;
}

export function listRunners(): RunnerAdapter[] {
  return Object.values(RUNNERS);
}

export interface DetectedRunnerInfo {
  kind: RunnerKind;
  displayName: string;
  defaultBinary: string;
  supportsNativeResume: boolean;
  supportsModelFlag: boolean;
  notes: string;
  available: boolean;
  command: string;
  resolvedPath?: string;
}

export async function detectAllRunners(): Promise<DetectedRunnerInfo[]> {
  const adapters = listRunners();
  return Promise.all(
    adapters.map(async (adapter) => {
      const probe = await adapter.detectBinary();
      return {
        kind: adapter.kind,
        displayName: adapter.displayName,
        defaultBinary: adapter.defaultBinary,
        supportsNativeResume: adapter.supportsNativeResume,
        supportsModelFlag: adapter.supportsModelFlag,
        notes: adapter.notes,
        available: probe.available,
        command: probe.command,
        resolvedPath: probe.resolvedPath,
      };
    }),
  );
}
