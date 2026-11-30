import { buildWorkerEnv, detectCommand, spawnCliProcess, tryParseJsonLine } from "./common.js";
import type { RunnerAdapter, RunnerExecutionContext, RunnerHandle } from "./types.js";

function quoteShellArg(value: string): string {
  if (process.platform === "win32") {
    return `"${value.replace(/"/g, '\\"')}"`;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * 自定义 CLI 适配器 (`SWARMDECK_CUSTOM_CMD`)
 * 支持在模板中使用 `{prompt}` / `{cwd}` / `{model}` / `{member}` 占位符；
 * 若模板不包含 `{prompt}`，则自动通过 stdin 传入完整 turn prompt。
 */
export const customAdapter: RunnerAdapter = {
  kind: "custom",
  displayName: "Custom CLI (SWARMDECK_CUSTOM_CMD)",
  defaultBinary: process.env.SWARMDECK_CUSTOM_CMD || "",
  supportsNativeResume: false,
  supportsModelFlag: true,
  notes:
    "通过环境变量 SWARMDECK_CUSTOM_CMD 运行任意自定义 CLI（支持 {prompt}/{cwd}/{model}/{member} 占位符或 stdin）。",

  async detectBinary() {
    const cmdTemplate = process.env.SWARMDECK_CUSTOM_CMD?.trim();
    if (!cmdTemplate) {
      return {
        available: false,
        command: "(未设置 SWARMDECK_CUSTOM_CMD)",
      };
    }
    const firstToken = cmdTemplate.split(/\s+/)[0] || cmdTemplate;
    const detected = await detectCommand(firstToken);
    return {
      available: detected.available,
      command: cmdTemplate,
      resolvedPath: detected.resolvedPath,
    };
  },

  runTurn(ctx: RunnerExecutionContext): RunnerHandle {
    const cmdTemplate = process.env.SWARMDECK_CUSTOM_CMD?.trim();
    if (!cmdTemplate) {
      const msg = "未配置环境变量 SWARMDECK_CUSTOM_CMD，无法启动 custom runner。";
      ctx.onLog("stderr", msg);
      return {
        kill: () => {},
        done: Promise.resolve({
          exitCode: 127,
          outputText: "",
          error: msg,
        }),
      };
    }

    const hasPromptPlaceholder = cmdTemplate.includes("{prompt}");
    const rendered = cmdTemplate
      .replaceAll("{cwd}", quoteShellArg(ctx.cwd))
      .replaceAll("{model}", quoteShellArg(ctx.member.model || ""))
      .replaceAll("{member}", quoteShellArg(ctx.member.name))
      .replaceAll("{prompt}", quoteShellArg(ctx.prompt));

    let capturedSessionId = ctx.member.sessionId;
    const outputLines: string[] = [];

    ctx.onLog("system", `[custom] exec: ${rendered}`);

    const handle = spawnCliProcess({
      command: rendered,
      args: [],
      cwd: ctx.cwd,
      env: buildWorkerEnv(ctx),
      stdinText: hasPromptPlaceholder ? undefined : ctx.prompt,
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
        }
        outputLines.push(line);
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
        outputText: outputLines.join("\n").trim() || res.outputText,
        sessionId: capturedSessionId,
      })),
    };
  },
};
