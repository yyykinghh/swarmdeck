import fs from "node:fs";
import path from "node:path";
import type { RunnerAdapter, RunnerExecutionContext, RunnerHandle } from "./types.js";

/**
 * 零依赖内置模拟 Worker（用于演示和 E2E 冒烟测试）
 * 支持在 prompt 中嵌入模拟指令：
 * - `WRITE_FILE:<relpath>:<content>`：在成员工作区 cwd 下写入文件
 * - `POST:<text>`：直接调用 Daemon API 向消息板发帖
 * - `SLEEP_MS:<ms>`：模拟执行耗时（默认 60ms）
 * - `FAIL:<message>`：模拟异常退出
 */
export const mockAdapter: RunnerAdapter = {
  kind: "mock",
  displayName: "Mock Worker (Built-in)",
  defaultBinary: "builtin-mock",
  supportsNativeResume: true,
  supportsModelFlag: true,
  notes: "零依赖内置模拟 Worker，支持 WRITE_FILE / POST / SLEEP_MS / FAIL 指令，用于演示与 E2E 测试。",

  async detectBinary() {
    return {
      available: true,
      command: "builtin-mock",
      resolvedPath: "(built-in)",
    };
  },

  runTurn(ctx: RunnerExecutionContext): RunnerHandle {
    let killed = false;
    let timer: NodeJS.Timeout | undefined;
    let resolveSleep: (() => void) | undefined;

    const done = (async () => {
      const sid = ctx.member.sessionId || `mock_${ctx.member.name}_${Date.now().toString(36)}`;
      if (!ctx.member.sessionId) {
        ctx.onSessionId(sid);
      }

      ctx.onLog("system", `[mock] 启动模拟回合 member=${ctx.member.name} model=${ctx.member.model || "mock-v1"}`);
      ctx.onLog("stderr", `[mock:reasoning] 正在解析来自消息板的上下文 (${ctx.prompt.length} chars)...`);

      const sleepMatch = ctx.prompt.match(/SLEEP_MS:(\d+)/);
      const delayMs = sleepMatch ? Math.min(Number.parseInt(sleepMatch[1], 10) || 60, 60000) : 60;

      if (!killed) {
        await new Promise<void>((resolve) => {
          resolveSleep = resolve;
          timer = setTimeout(() => {
            resolveSleep = undefined;
            resolve();
          }, delayMs);
        });
      }

      if (killed) {
        ctx.onLog("system", "[mock] 进程已被终止。");
        return {
          exitCode: 143,
          outputText: "",
          sessionId: sid,
          error: "killed",
        };
      }

      const failMatch = ctx.prompt.match(/^FAIL:(.+)$/m);
      if (failMatch) {
        const errMsg = failMatch[1].trim();
        ctx.onLog("stderr", `[mock:error] ${errMsg}`);
        return {
          exitCode: 1,
          outputText: "",
          sessionId: sid,
          error: errMsg,
        };
      }

      const outputs: string[] = [];

      // 解析 WRITE_FILE:<relpath>:<content>
      const writeMatches = ctx.prompt.matchAll(/^WRITE_FILE:([^:\r\n]+):(.*)$/gm);
      for (const m of writeMatches) {
        const relPath = m[1].trim();
        const content = m[2];
        const target = path.resolve(ctx.cwd, relPath);
        const root = path.resolve(ctx.cwd);
        if (target === root || target.startsWith(`${root}${path.sep}`)) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, content, "utf8");
          const msg = `[mock] 已写入文件 ${relPath} (${content.length} bytes)`;
          ctx.onLog("stdout", msg);
          outputs.push(msg);
        } else {
          ctx.onLog("stderr", `[mock] 拒绝越界写入路径: ${relPath}`);
        }
      }

      // 解析 POST:<text>
      const postMatches = [...ctx.prompt.matchAll(/^POST:(.+)$/gm)];
      for (const m of postMatches) {
        const postText = m[1].trim();
        if (!postText) continue;
        try {
          const res = await fetch(
            `${ctx.daemonUrl}/api/swarms/${encodeURIComponent(ctx.swarmId)}/messages`,
            {
              method: "POST",
              headers: {
                "x-swarmdeck-token": ctx.daemonToken,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                sender: ctx.member.name,
                text: postText,
                channel: ctx.member.channels[0] || "main",
              }),
            },
          );
          if (res.ok) {
            ctx.onLog("stdout", `[mock] 已主动发帖: ${postText}`);
          } else {
            ctx.onLog("stderr", `[mock] 发帖失败 HTTP ${res.status}`);
          }
        } catch (err) {
          ctx.onLog("stderr", `[mock] 发帖异常: ${err instanceof Error ? err.message : String(err)}`);
        }
        outputs.push(postText);
      }

      if (outputs.length === 0) {
        const fallback = `@coordinator [done] (${ctx.member.name}) 模拟回合执行完成。`;
        ctx.onLog("stdout", fallback);
        outputs.push(fallback);
      }

      ctx.onLog("system", "[mock] 回合执行完成，正常退出。");
      return {
        exitCode: 0,
        outputText: outputs.join("\n"),
        sessionId: sid,
      };
    })();

    return {
      pid: process.pid,
      kill: () => {
        killed = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (resolveSleep) {
          const fn = resolveSleep;
          resolveSleep = undefined;
          fn();
        }
      },
      done,
    };
  },
};
