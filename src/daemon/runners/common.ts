import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { RunnerExecutionContext, RunnerHandle } from "./types.js";

const execFileAsync = promisify(execFile);

/**
 * 跨平台探测本机命令行可执行文件（Windows 使用 where，POSIX 使用 which）
 */
export async function detectCommand(
  binary: string,
): Promise<{ available: boolean; command: string; resolvedPath?: string }> {
  const probe = process.platform === "win32" ? "where" : "which";
  try {
    const { stdout } = await execFileAsync(probe, [binary], {
      windowsHide: true,
      timeout: 3000,
    });
    const first = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    return { available: Boolean(first), command: binary, resolvedPath: first };
  } catch {
    return { available: false, command: binary };
  }
}

export function buildWorkerEnv(ctx: RunnerExecutionContext): NodeJS.ProcessEnv {
  return {
    ...process.env,
    SWARMDECK_DAEMON_URL: ctx.daemonUrl,
    SWARMDECK_TOKEN: ctx.daemonToken,
    SWARMDECK_SWARM_ID: ctx.swarmId,
    SWARMDECK_MEMBER: ctx.member.name,
    SWARMDECK_CLI: ctx.cliCommand,
    SWARMDECK_CHANNEL: ctx.member.channels[0] || "main",
  };
}

/**
 * 通用子进程启动器：
 * - Windows 下自动对 .cmd / 无后缀 npm shim 兼容 shell: true 或直接 spawn
 * - 支持 stdin 喂 prompt（避免 Windows 命令行长度限制与引号转义坑！）
 * - 支持按行回调解析 JSONL / 文本输出
 */
export function spawnCliProcess(opts: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinText?: string;
  onStdoutLine: (line: string) => void;
  onStderrLine: (line: string) => void;
  onRawOutput?: (text: string) => void;
}): RunnerHandle {
  const isWin = process.platform === "win32";
  const child = spawn(opts.command, opts.args, {
    cwd: opts.cwd,
    env: opts.env,
    windowsHide: true,
    shell: isWin,
    stdio: [opts.stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  let stderrBuf = "";
  const fullOutput: string[] = [];

  if (opts.stdinText !== undefined && child.stdin) {
    child.stdin.write(opts.stdinText, "utf8");
    child.stdin.end();
  }

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    fullOutput.push(chunk);
    opts.onRawOutput?.(chunk);
    stdoutBuf += chunk;
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? "";
    for (const line of lines) {
      if (line.length > 0) opts.onStdoutLine(line);
    }
  });

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrBuf += chunk;
    const lines = stderrBuf.split(/\r?\n/);
    stderrBuf = lines.pop() ?? "";
    for (const line of lines) {
      if (line.length > 0) opts.onStderrLine(line);
    }
  });

  const done = new Promise<{
    exitCode: number;
    outputText: string;
    error?: string;
  }>((resolve) => {
    child.on("error", (err) => {
      resolve({
        exitCode: 127,
        outputText: fullOutput.join(""),
        error: `无法启动命令 "${opts.command}": ${err.message}`,
      });
    });

    child.on("close", (code) => {
      if (stdoutBuf.length > 0) opts.onStdoutLine(stdoutBuf);
      if (stderrBuf.length > 0) opts.onStderrLine(stderrBuf);
      resolve({
        exitCode: code ?? 1,
        outputText: fullOutput.join(""),
        error: code && code !== 0 ? `进程退出码 ${code}` : undefined,
      });
    });
  });

  return {
    pid: child.pid,
    kill: () => {
      try {
        if (isWin && child.pid) {
          spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        // ignore
      }
    },
    done,
  };
}

/**
 * 尝试从单行 JSON 帧里提取常见字段（session_id / thread_id / text）
 */
export function tryParseJsonLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
}
