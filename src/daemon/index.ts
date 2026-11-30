import crypto from "node:crypto";
import { removeDaemonLock, writeDaemonLock } from "../shared/paths.js";
import { SwarmEngine } from "./engine.js";
import { createDaemonServer } from "./server.js";
import { SwarmStore } from "./store.js";

const DEFAULT_IDLE_MS = 15 * 60 * 1000;
const IDLE_CHECK_INTERVAL_MS = 30_000;
const DAEMON_VERSION = "0.1.0";

function parseIdleTimeoutMs(): number {
  const raw = process.env.SWARMDECK_IDLE_MS;
  if (!raw) return DEFAULT_IDLE_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_IDLE_MS;
}

function parsePort(): number {
  const raw = process.env.SWARMDECK_PORT;
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : 0;
}

async function main(): Promise<void> {
  const token = process.env.SWARMDECK_TOKEN || crypto.randomBytes(24).toString("hex");
  const port = parsePort();
  const idleMs = parseIdleTimeoutMs();
  const store = new SwarmStore();

  let actualPort = port;
  const engine = new SwarmEngine(store, () => ({
    port: actualPort,
    token,
    pid: process.pid,
  }));

  let shuttingDown = false;
  let idleTimer: NodeJS.Timeout | undefined;

  const shutdown = (reason: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) clearInterval(idleTimer);
    console.error(`[swarmdeck-daemon] shutting down (${reason})...`);
    removeDaemonLock();
    serverHandle.closeAllSse();
    engine.close();
    serverHandle.server.close(() => {
      process.exit(exitCode);
    });
    // 兜底强制退出，防止遗留句柄挂死
    setTimeout(() => process.exit(exitCode), 1500).unref();
  };

  const serverHandle = createDaemonServer({
    engine,
    token,
    onShutdownRequested: () => shutdown("api/shutdown"),
  });

  await new Promise<void>((resolve, reject) => {
    serverHandle.server.once("error", reject);
    serverHandle.server.listen(port, "127.0.0.1", () => {
      actualPort = serverHandle.getPort();
      resolve();
    });
  });

  writeDaemonLock({
    pid: process.pid,
    port: actualPort,
    token,
    startedAt: new Date().toISOString(),
    version: DAEMON_VERSION,
  });

  console.error(
    `[swarmdeck-daemon] listening on http://127.0.0.1:${actualPort} (pid=${process.pid})`,
  );

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("uncaughtException", (err) => {
    console.error("[swarmdeck-daemon] uncaughtException:", err);
    shutdown("uncaughtException", 1);
  });
  process.on("unhandledRejection", (err) => {
    console.error("[swarmdeck-daemon] unhandledRejection:", err);
  });

  // 空闲自动回收：无 working 成员、无活跃请求或 SSE 连接且超过空闲阈值时退出
  idleTimer = setInterval(() => {
    if (engine.hasWorkingMembers()) return;
    if (serverHandle.getActiveConnectionsCount() > 0) return;
    const idleElapsed = Date.now() - serverHandle.getLastActivityAt();
    if (idleElapsed >= idleMs) {
      shutdown(`idle >= ${idleMs}ms`);
    }
  }, IDLE_CHECK_INTERVAL_MS);
  idleTimer.unref();
}

main().catch((err) => {
  console.error("[swarmdeck-daemon] fatal startup error:", err);
  removeDaemonLock();
  process.exit(1);
});
