import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RunnerExecutionContext, RunnerHandle } from "./types.js";

const execFileAsync = promisify(execFile);

/**
 * 常见用户级 CLI 安装目录（当 Electron 桌面端未继承完整 PATH 时兜底扫描）
 */
function getCommonExtraBinDirs(): string[] {
  const home = os.homedir();
  if (process.platform === "win32") {
    return [
      process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : "",
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "pnpm") : "",
      path.join(home, ".local", "bin"),
      path.join(home, ".bun", "bin"),
    ].filter(Boolean);
  }
  return [
    path.join(home, ".local", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".npm-global", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
}

/**
 * 跨平台探测本机命令行可执行文件（支持绝对路径、PATH 探测与常见用户 bin 目录兜底）
 */
export async function detectCommand(
  binary: string,
): Promise<{ available: boolean; command: string; resolvedPath?: string }> {
  if (path.isAbsolute(binary) || binary.includes(path.sep) || binary.includes("/")) {
    const resolved = path.resolve(binary);
    if (fs.existsSync(resolved)) {
      return { available: true, command: binary, resolvedPath: resolved };
    }
    return { available: false, command: binary };
  }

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
    if (first) {
      return { available: true, command: binary, resolvedPath: first };
    }
  } catch {
    // 继续查常见目录
  }

  const exts = process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const dir of getCommonExtraBinDirs()) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${binary}${ext}`);
      if (fs.existsSync(candidate)) {
        return { available: true, command: binary, resolvedPath: candidate };
      }
    }
  }
  return { available: false, command: binary };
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
  shell?: boolean;
  onStdoutLine: (line: string) => void;
  onStderrLine: (line: string) => void;
  onRawOutput?: (text: string) => void;
}): RunnerHandle {
  const isWin = process.platform === "win32";
  // 直接执行 .exe（如 node.exe）时无需 cmd.exe 外壳，可彻底避免 Windows 多行/引号参数转义问题
  const defaultShell = isWin && !opts.command.toLowerCase().endsWith(".exe");
  const child = spawn(opts.command, opts.args, {
    cwd: opts.cwd,
    env: opts.env,
    windowsHide: true,
    shell: opts.shell ?? defaultShell,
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
