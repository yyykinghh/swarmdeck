import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DaemonLockInfo } from "./types.js";

/**
 * 统一管理 ~/.swarmdeck 目录结构、锁文件与当前工作区会话指针
 */
export function getSwarmHomeDir(): string {
  return process.env.SWARMDECK_HOME || path.join(os.homedir(), ".swarmdeck");
}

export function getDaemonLockPath(): string {
  return path.join(getSwarmHomeDir(), "daemon.json");
}

export function getDaemonLogPath(): string {
  return path.join(getSwarmHomeDir(), "daemon.log");
}

export function getSwarmsDataDir(): string {
  return path.join(getSwarmHomeDir(), "swarms");
}

export function getSwarmDir(swarmId: string): string {
  return path.join(getSwarmsDataDir(), swarmId);
}

export function getAttachmentsDir(swarmId: string): string {
  return path.join(getSwarmDir(swarmId), "attachments");
}

export function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

export function readDaemonLock(): DaemonLockInfo | null {
  const lockPath = getDaemonLockPath();
  if (!fs.existsSync(lockPath)) return null;
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    return JSON.parse(raw) as DaemonLockInfo;
  } catch {
    return null;
  }
}

export function writeDaemonLock(info: DaemonLockInfo): void {
  ensureDir(getSwarmHomeDir());
  const lockPath = getDaemonLockPath();
  const tmpPath = `${lockPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(info, null, 2), "utf8");
  fs.renameSync(tmpPath, lockPath);
}

export function removeDaemonLock(): void {
  const lockPath = getDaemonLockPath();
  try {
    if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
  } catch {
    // 忽略清理竞争异常
  }
}

/**
 * 在当前项目根目录的 .swarmdeck/active.json 中记录当前活跃 swarmId，
 * 这样 Coordinator 和 Worker 无需每次手动传 --swarm 参数。
 */
export function getActiveSwarmPointerPath(cwd: string): string {
  return path.join(cwd, ".swarmdeck", "active.json");
}

export function writeActiveSwarmId(cwd: string, swarmId: string): void {
  const pointer = getActiveSwarmPointerPath(cwd);
  ensureDir(path.dirname(pointer));
  fs.writeFileSync(
    pointer,
    JSON.stringify({ swarmId, updatedAt: new Date().toISOString() }, null, 2),
    "utf8",
  );
}

export function readActiveSwarmId(cwd: string): string | null {
  if (process.env.SWARMDECK_SWARM_ID) {
    return process.env.SWARMDECK_SWARM_ID;
  }
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < 8; depth++) {
    const pointer = getActiveSwarmPointerPath(dir);
    if (fs.existsSync(pointer)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pointer, "utf8")) as { swarmId?: string };
        if (parsed.swarmId) return parsed.swarmId;
      } catch {
        // 继续向上找
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function isProcessAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
