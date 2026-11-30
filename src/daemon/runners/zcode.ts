import { buildWorkerEnv, detectCommand, spawnCliProcess, tryParseJsonLine } from "./common.js";
import type { RunnerAdapter, RunnerExecutionContext, RunnerHandle } from "./types.js";

/**
 * ZCode CLI 适配器 (zai-org/ZCode)
 * - 无头执行：`zcode -p "<prompt>"`（通过 stdin 或参数传递）
 * - 续聊模式：`zcode --resume <session_id> -p "<prompt>"`
 * - 环境变量覆盖：`SWARMDECK_ZCODE_BIN`、`SWARMDECK_ZCODE_MODEL_FLAG`
 */
export const zcodeAdapter: RunnerAdapter = {
  kind: "zcode",
  displayName: "ZCode CLI",
  defaultBinary: process.env.SWARMDECK_ZCODE_BIN || "zcode",
  supportsNativeResume: true,
  supportsModelFlag: Boolean(process.env.SWARMDECK_ZCODE_MODEL_FLAG),
  notes:
    "使用 `zcode -p` 无头运行并支持 `--resume <session_id>`。若 ZCode CLI 版本不支持 `--model`，请在 ~/.zcode 配置默认模型或设置 SWARMDECK_ZCODE_MODEL_FLAG=--model。",

  async detectBinary() {
    return detectCommand(this.defaultBinary);
  },

  runTurn(ctx: RunnerExecutionContext): RunnerHandle {
    const bin = process.env.SWARMDECK_ZCODE_BIN || "zcode";
    const args: string[] = [];

    if (ctx.member.sessionId) {
      args.push("--resume", ctx.member.sessionId);
    }

    // 兼容未来支持 --model 的 ZCode CLI 版本，默认不硬塞不支持的 flag 以免报错
    const modelFlag = process.env.SWARMDECK_ZCODE_MODEL_FLAG;
    if (ctx.member.model && modelFlag) {
      args.push(modelFlag, ctx.member.model);
    }

    // 使用 -p 并在参数传入简短提示，完整上下文经由 stdin 投递（兼容超长 brief 与 Windows 转义）
    args.push("-p", "Follow the SwarmDeck turn instructions provided on stdin.");

    let capturedSessionId = ctx.member.sessionId;
    const textChunks: string[] = [];

    ctx.onLog("system", `[zcode] spawn: ${bin} ${args.join(" ")}`);

    const env = buildWorkerEnv(ctx);
    env.SWARMDECK_EFFORT = ctx.member.effort || "low";

    const handle = spawnCliProcess({
      command: bin,
      args,
      cwd: ctx.cwd,
      env,
      stdinText: ctx.prompt,
      onStdoutLine: (line) => {
        const obj = tryParseJsonLine(line);
        if (obj) {
          const sid =
            (typeof obj.session_id === "string" && obj.session_id) ||
            (typeof obj.sessionId === "string" && obj.sessionId);
          if (sid && sid !== capturedSessionId) {
            capturedSessionId = sid;
            ctx.onSessionId(sid);
          }
          const content =
            (typeof obj.result === "string" && obj.result) ||
            (typeof obj.text === "string" && obj.text) ||
            (typeof obj.content === "string" && obj.content);
          if (content) {
            textChunks.push(content);
            ctx.onLog("stdout", content);
            return;
          }
        }
        // 纯文本行也检查是否包含 Session ID
        const sidMatch = line.match(/session[_\s-]?id[:=\s]+([a-zA-Z0-9_-]{8,})/i);
        if (sidMatch && sidMatch[1] !== capturedSessionId) {
          capturedSessionId = sidMatch[1];
          ctx.onSessionId(sidMatch[1]);
        }
        textChunks.push(line);
        ctx.onLog("stdout", line);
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
        outputText: textChunks.join("\n").trim() || res.outputText,
        sessionId: capturedSessionId,
      })),
    };
  },
};
