import { buildWorkerEnv, detectCommand, spawnCliProcess, tryParseJsonLine } from "./common.js";
import type { RunnerAdapter, RunnerExecutionContext, RunnerHandle } from "./types.js";

/**
 * Claude Code CLI 适配器 (`claude`)
 * - 无头流式模式：`claude -p --output-format stream-json --verbose`
 * - 续聊模式：`--resume <session_id>`
 * - 原生切模型：`--model <model>`
 * - 自动审批：默认启用 `--permission-mode bypassPermissions`（可通过 member.autoApprove=false 关闭）
 */
export const claudeAdapter: RunnerAdapter = {
  kind: "claude",
  displayName: "Claude Code CLI",
  defaultBinary: process.env.SWARMDECK_CLAUDE_BIN || "claude",
  supportsNativeResume: true,
  supportsModelFlag: true,
  notes: "使用 `claude -p --output-format stream-json --verbose`，自动捕获 session_id 支持热续聊与 --model 原地切换。",

  async detectBinary() {
    return detectCommand(this.defaultBinary);
  },

  runTurn(ctx: RunnerExecutionContext): RunnerHandle {
    const bin = process.env.SWARMDECK_CLAUDE_BIN || "claude";
    const args: string[] = ["-p", "--output-format", "stream-json", "--verbose"];

    if (ctx.member.sessionId) {
      args.push("--resume", ctx.member.sessionId);
    }
    if (ctx.member.model) {
      args.push("--model", ctx.member.model);
    }
    if (ctx.member.autoApprove !== false) {
      args.push("--permission-mode", "bypassPermissions");
    }
    const maxTurns = process.env.SWARMDECK_CLAUDE_MAX_TURNS?.trim();
    if (maxTurns) {
      args.push("--max-turns", maxTurns);
    }

    const effort = ctx.member.effort || "low";
    const thinkingBudgetMap = {
      low: "2048",
      medium: "8192",
      high: "24576",
    } as const;
    const env = buildWorkerEnv(ctx);
    env.MAX_THINKING_TOKENS = thinkingBudgetMap[effort];

    let capturedSessionId = ctx.member.sessionId;
    const finalChunks: string[] = [];

    ctx.onLog("system", `[claude] spawn: ${bin} ${args.join(" ")}`);

    const handle = spawnCliProcess({
      command: bin,
      args,
      cwd: ctx.cwd,
      env,
      stdinText: ctx.prompt,
      onStdoutLine: (line) => {
        const obj = tryParseJsonLine(line);
        if (!obj) {
          ctx.onLog("stdout", line);
          finalChunks.push(line);
          return;
        }

        if (typeof obj.session_id === "string" && obj.session_id !== capturedSessionId) {
          capturedSessionId = obj.session_id;
          ctx.onSessionId(obj.session_id);
        }

        const type = String(obj.type || "");
        if (type === "assistant" && typeof obj.message === "object" && obj.message !== null) {
          const msg = obj.message as { content?: Array<{ type?: string; text?: string; name?: string }> };
          for (const block of msg.content || []) {
            if (block.type === "text" && block.text) {
              ctx.onLog("stdout", block.text);
              finalChunks.push(block.text);
            } else if (block.type === "tool_use" && block.name) {
              ctx.onLog("system", `[tool] ${block.name}`);
            }
          }
          return;
        }

        if (type === "result" && typeof obj.result === "string") {
          ctx.onLog("stdout", obj.result);
          finalChunks.push(obj.result);
          return;
        }

        if (type === "system" && typeof obj.subtype === "string") {
          ctx.onLog("system", `[claude:${obj.subtype}]`);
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
