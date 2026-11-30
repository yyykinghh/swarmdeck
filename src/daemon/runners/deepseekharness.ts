import { buildWorkerEnv, detectCommand, spawnCliProcess, tryParseJsonLine } from "./common.js";
import type { RunnerAdapter, RunnerExecutionContext, RunnerHandle } from "./types.js";

/**
 * DeepSeek Harness 适配器 (`dsh` / `@deepseek-ai/dsh`)
 * - 无头模式：`dsh --profile headless "<prompt>"`
 * - 特性：stderr 输出 reasoning 思考过程，stdout 输出最终交付内容
 * - 续聊策略：默认 one-shot，SwarmDeck 引擎会自动通过消息板历史重建上下文；
 *   若用户安装了 dsh-resume-headless 插件，可设置 SWARMDECK_DSH_RESUME_FLAG=--resume 启用原生续聊。
 */
export const deepseekHarnessAdapter: RunnerAdapter = {
  kind: "deepseekharness",
  displayName: "DeepSeek Harness (dsh)",
  defaultBinary: process.env.SWARMDECK_DSH_BIN || "dsh",
  supportsNativeResume: Boolean(process.env.SWARMDECK_DSH_RESUME_FLAG),
  supportsModelFlag: Boolean(process.env.SWARMDECK_DSH_MODEL_FLAG),
  notes:
    "使用 `dsh --profile headless`（stderr 捕获推理过程，stdout 捕获最终输出）。未安装原生 resume 插件时由 SwarmDeck 消息板自动重建上下文续接。",

  async detectBinary() {
    const primary = await detectCommand(this.defaultBinary);
    if (primary.available) return primary;
    // 也检查是否有 npx 可作按需回退
    const npx = await detectCommand("npx");
    return {
      available: false,
      command: this.defaultBinary,
      resolvedPath: npx.available ? "(可通过 npx @deepseek-ai/dsh 运行)" : undefined,
    };
  },

  runTurn(ctx: RunnerExecutionContext): RunnerHandle {
    const bin = process.env.SWARMDECK_DSH_BIN || "dsh";
    const profile = process.env.SWARMDECK_DSH_PROFILE || "headless";
    const args: string[] = ["--profile", profile];

    const resumeFlag = process.env.SWARMDECK_DSH_RESUME_FLAG;
    if (resumeFlag && ctx.member.sessionId) {
      args.push(resumeFlag, ctx.member.sessionId);
    }

    const modelFlag = process.env.SWARMDECK_DSH_MODEL_FLAG;
    if (modelFlag && ctx.member.model) {
      args.push(modelFlag, ctx.member.model);
    }

    // dsh headless 支持直接传任务字符串或读 stdin；这里通过 stdin + 简短指令避免 Windows 命令行截断
    args.push("Read and execute the SwarmDeck turn brief from stdin.");

    let capturedSessionId = ctx.member.sessionId;
    const outputLines: string[] = [];

    ctx.onLog("system", `[dsh] spawn: ${bin} ${args.join(" ")}`);

    const env = buildWorkerEnv(ctx);
    env.SWARMDECK_EFFORT = ctx.member.effort || "low";
    if (ctx.member.model && !modelFlag) {
      // 将模型名同时注入常见环境变量，便于用户自定义 Cordis patch 读取
      env.DSH_MODEL = ctx.member.model;
      env.DEEPSEEK_MODEL = ctx.member.model;
    }

    const handle = spawnCliProcess({
      command: bin,
      args,
      cwd: ctx.cwd,
      env,
      stdinText: ctx.prompt,
      onStdoutLine: (line) => {
        const obj = tryParseJsonLine(line);
        if (obj && typeof obj.session_id === "string" && obj.session_id !== capturedSessionId) {
          capturedSessionId = obj.session_id;
          ctx.onSessionId(obj.session_id);
        }
        outputLines.push(line);
        ctx.onLog("stdout", line);
      },
      onStderrLine: (line) => {
        // DeepSeek Harness 的 reasoning 输出在 stderr，实时呈现在看板 Live 日志中
        ctx.onLog("stderr", line);
      },
    });

    return {
      pid: handle.pid,
      kill: handle.kill,
      done: handle.done.then((res) => ({
        ...res,
        outputText: outputLines.join("\n").trim() || res.outputText,
        sessionId: capturedSessionId,
      })),
    };
  },
};
