import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ensureDir,
  getDaemonLogPath,
  getSwarmHomeDir,
  isProcessAlive,
  readDaemonLock,
  removeDaemonLock,
} from "./paths.js";
import type { DaemonLockInfo } from "./types.js";

const HEALTH_TIMEOUT_MS = 1500;
const STARTUP_WAIT_MS = 10000;

export class DaemonClient {
  constructor(
    public readonly baseUrl: string,
    public readonly token: string,
    public readonly pid: number,
    public readonly port: number,
  ) {}

  boardUrl(swarmId: string): string {
    return `${this.baseUrl}/?swarm=${encodeURIComponent(swarmId)}&token=${encodeURIComponent(this.token)}`;
  }

  async request<T>(method: string, route: string, body?: unknown, timeoutMs = 60000): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        "x-swarmdeck-token": this.token,
      };
      if (body !== undefined) {
        headers["content-type"] = "application/json";
      }
      const res = await fetch(`${this.baseUrl}${route}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = { raw: text };
      }
      if (!res.ok) {
        const msg =
          typeof parsed === "object" && parsed !== null && "error" in parsed
            ? String((parsed as { error: unknown }).error)
            : `HTTP ${res.status}: ${text}`;
        throw new Error(msg);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }
}

async function pingDaemon(info: DaemonLockInfo): Promise<boolean> {
  if (!isProcessAlive(info.pid)) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/api/health`, {
      headers: { "x-swarmdeck-token": info.token },
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function resolveDaemonScriptPath(): string {
  const thisFile = fileURLToPath(import.meta.url);
  const thisDir = path.dirname(thisFile);
  // 打包后 cli.js 和 daemon.js 在同一 dist/ 目录
  const sameDir = path.join(thisDir, "daemon.js");
  if (fs.existsSync(sameDir)) return sameDir;
  // 开发态兜底
  const distDaemon = path.resolve(thisDir, "../../dist/daemon.js");
  if (fs.existsSync(distDaemon)) return distDaemon;
  throw new Error(`找不到 daemon.js，请先运行 npm run build (searched ${sameDir})`);
}

/**
 * 懒加载单实例 Daemon：
 * 1. 若环境变量 SWARMDECK_DAEMON_URL / SWARMDECK_TOKEN 已注入（Worker 子进程），直接连接；
 * 2. 若本机锁文件有效且健康检查通过，直接复用；
 * 3. 否则后台静默拉起唯一一个 Daemon 进程并等待其就绪。
 */
export async function ensureDaemon(autoStart = true): Promise<DaemonClient> {
  const envUrl = process.env.SWARMDECK_DAEMON_URL;
  const envToken = process.env.SWARMDECK_TOKEN;
  if (envUrl && envToken) {
    const u = new URL(envUrl);
    return new DaemonClient(envUrl.replace(/\/$/, ""), envToken, 0, Number(u.port || 80));
  }

  const existing = readDaemonLock();
  if (existing && (await pingDaemon(existing))) {
    return new DaemonClient(
      `http://127.0.0.1:${existing.port}`,
      existing.token,
      existing.pid,
      existing.port,
    );
  }

  if (existing) {
    removeDaemonLock();
  }

  if (!autoStart) {
    throw new Error("SwarmDeck Daemon 当前未运行。");
  }

  ensureDir(getSwarmHomeDir());
  const daemonScript = resolveDaemonScriptPath();
  const logFd = fs.openSync(getDaemonLogPath(), "a");

  const child = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    windowsHide: true,
    env: {
      ...process.env,
      SWARMDECK_HOME: getSwarmHomeDir(),
    },
  });
  child.unref();
  fs.closeSync(logFd);

  const deadline = Date.now() + STARTUP_WAIT_MS;
  while (Date.now() < deadline) {
    const info = readDaemonLock();
    if (info && (await pingDaemon(info))) {
      return new DaemonClient(
        `http://127.0.0.1:${info.port}`,
        info.token,
        info.pid,
        info.port,
      );
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  throw new Error(`SwarmDeck Daemon 启动超时，请查看日志：${getDaemonLogPath()}`);
}
