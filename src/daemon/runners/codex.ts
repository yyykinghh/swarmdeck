import { buildWorkerEnv, detectCommand, spawnCliProcess, tryParseJsonLine } from "./common.js";
import type { RunnerAdapter, RunnerExecutionContext, RunnerHandle } from "./types.js";

/**
 * OpenAI Codex CLI 适配器 (`codex exec`)
 * - 首轮：`codex exec --json --full-auto [-m <model>] -`
 * - 续聊：`codex exec resume <session_id> --json [-m <model>] -`
 * - 自动解析 JSONL 中的 thread_id / session_id 与 agent_message 事件
 */
export const codexAdapter: RunnerAdapter = {
  kind: "codex",
  displayName: "OpenAI Codex CLI",
  defaultBinary: process.env.SWARMDECK_CODEX_BIN || "codex",
  supportsNativeResume: true,
  supportsModelFlag: true,
  notes: "使用 `codex exec --json` 及 `codex exec resume <thread_id>`，支持 `-m <model>` 切模型与流式日志解析。",

  async detectBinary() {
    return detectCommand(this.defaultBinary);
  },

  runTurn(ctx: RunnerExecutionContext): RunnerHandle {
    const bin = process.env.SWARMDECK_CODEX_BIN || "codex";
    const args: string[] = ["exec"];

    if (ctx.member.sessionId) {
      args.push("resume", ctx.member.sessionId);
    } else if (ctx.member.autoApprove !== false) {
      args.push("--full-auto");
    }

    args.push("--json");

    if (ctx.member.model) {
      args.push("-m", ctx.member.model);
    }
    if (ctx.member.effort) {
      args.push("-c", `model_reasoning_effort="${ctx.member.effort}"`);
    }

    // `-` 表示从 stdin 读取 prompt，避免命令行长度和转义限制
    args.push("-");

    let capturedSessionId = ctx.member.sessionId;
    const finalChunks: string[] = [];

    ctx.onLog("system", `[codex] spawn: ${bin} ${args.join(" ")}`);

    const handle = spawnCliProcess({
      command: bin,
      args,
      cwd: ctx.cwd,
      env: buildWorkerEnv(ctx),
      stdinText: ctx.prompt,
      onStdoutLine: (line) => {
        const obj = tryParseJsonLine(line);
        if (!obj) {
          ctx.onLog("stdout", line);
          finalChunks.push(line);
          return;
        }

        const sid =
          (typeof obj.thread_id === "string" && obj.thread_id) ||
          (typeof obj.session_id === "string" && obj.session_id);
        if (sid && sid !== capturedSessionId) {
          capturedSessionId = sid;
          ctx.onSessionId(sid);
        }

        const type = String(obj.type || "");
        if (type === "item.completed" && typeof obj.item === "object" && obj.item !== null) {
          const item = obj.item as { type?: string; text?: string; command?: string };
          if (item.text) {
            ctx.onLog("stdout", item.text);
            finalChunks.push(item.text);
          } else if (item.command) {
            ctx.onLog("system", `[cmd] ${item.command}`);
          }
          return;
        }

        if (typeof obj.message === "string") {
          ctx.onLog("stdout", obj.message);
          finalChunks.push(obj.message);
        }
      },
      onStderrLine: (line) => {
        ctx.onLog("stderr", line);
      },
    });

    return {
      pid: handle.pid,
      kill: handle.kill,
      done: handle.done.then((res) => ({
        ...res,
        outputText: finalChunks.join("\n").trim() || res.outputText,
        sessionId: capturedSessionId,
      })),
    };
  },
};
