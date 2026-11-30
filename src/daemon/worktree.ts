import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { ensureDir } from "../shared/paths.js";
import type {
  FileConflict,
  MemberDiffSummary,
  MemberRecord,
  WorkspaceMode,
} from "../shared/types.js";

const execFileAsync = promisify(execFile);

async function runGit(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", args, {
    cwd,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
}

export async function isGitRepository(dir: string): Promise<boolean> {
  try {
    const { stdout } = await runGit(["rev-parse", "--is-inside-work-tree"], dir);
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

export async function getCurrentHead(dir: string): Promise<string> {
  try {
    const { stdout } = await runGit(["rev-parse", "--short", "HEAD"], dir);
    return stdout.trim();
  } catch {
    return "";
  }
}

/**
 * 为 Worker 准备工作区：
 * - inherit：共享主工作区（只读调研员 / Verifier）
 * - share：git worktree 独立工作副本（并行编码 Author，共享底层 .git 对象）
 * - branch：完全独立的本地 clone
 */
export async function prepareWorkspace(opts: {
  repoRoot: string;
  swarmId: string;
  memberName: string;
  mode: WorkspaceMode;
}): Promise<{ workspacePath: string; branch?: string; fallbackNote?: string }> {
  if (opts.mode === "inherit") {
    return { workspacePath: opts.repoRoot };
  }

  let isGit = await isGitRepository(opts.repoRoot);
  if (!isGit && opts.mode === "share") {
    try {
      // 新建空项目自动初始化 Git 与空提交，确保开箱即可丝滑创建独立 worktree
      await runGit(["init"], opts.repoRoot);
      const giPath = path.join(opts.repoRoot, ".gitignore");
      const giText = fs.existsSync(giPath) ? fs.readFileSync(giPath, "utf8") : "";
      if (!giText.includes(".swarmdeck")) {
        fs.appendFileSync(giPath, `${giText && !giText.endsWith("\n") ? "\n" : ""}.swarmdeck/\n`, "utf8");
      }
      await runGit(
        ["-c", "user.name=SwarmDeck", "-c", "user.email=swarmdeck@local", "commit", "--allow-empty", "-m", "chore: init swarmdeck workspace"],
        opts.repoRoot,
      );
      isGit = true;
    } catch {
      return {
        workspacePath: opts.repoRoot,
        fallbackNote: "当前目录不是 Git 仓库且自动初始化失败，已回退为 inherit 共享工作区。",
      };
    }
  } else if (!isGit) {
    return {
      workspacePath: opts.repoRoot,
      fallbackNote: "当前目录不是 Git 仓库，自动回退为 inherit 共享工作区。",
    };
  }

  const wtRoot = path.join(opts.repoRoot, ".swarmdeck", "worktrees", opts.swarmId);
  ensureDir(wtRoot);
  const targetPath = path.join(wtRoot, opts.memberName);
  const branchName = `swarm/${opts.swarmId.slice(-6)}/${opts.memberName}`;

  if (fs.existsSync(targetPath)) {
    return { workspacePath: targetPath, branch: branchName };
  }

  if (opts.mode === "share") {
    let head = await getCurrentHead(opts.repoRoot);
    if (!head) {
      try {
        await runGit(
          ["-c", "user.name=SwarmDeck", "-c", "user.email=swarmdeck@local", "commit", "--allow-empty", "-m", "chore: initial empty commit"],
          opts.repoRoot,
        );
        head = await getCurrentHead(opts.repoRoot);
      } catch {
        // ignore
      }
    }
    if (!head) {
      return {
        workspacePath: opts.repoRoot,
        fallbackNote: "Git 仓库尚无初始提交，无法创建 worktree，已回退为 inherit。",
      };
    }
    try {
      await runGit(["worktree", "add", "-b", branchName, targetPath, "HEAD"], opts.repoRoot);
    } catch {
      // 若分支已存在则直接 checkout 已有分支
      await runGit(["worktree", "add", targetPath, branchName], opts.repoRoot);
    }
    return { workspacePath: targetPath, branch: branchName };
  }

  // branch 模式：本地独立 clone
  await runGit(["clone", "--local", opts.repoRoot, targetPath], opts.repoRoot);
  await runGit(["checkout", "-b", branchName], targetPath);
  return { workspacePath: targetPath, branch: branchName };
}

/**
 * 清理被 kill 成员的独立工作区（inherit 模式绝不删除主工作区）
 */
export async function cleanupWorkspace(opts: {
  repoRoot: string;
  member: MemberRecord;
}): Promise<void> {
  if (opts.member.workspaceMode === "inherit") return;
  if (path.resolve(opts.member.workspacePath) === path.resolve(opts.repoRoot)) return;
  if (!fs.existsSync(opts.member.workspacePath)) return;

  if (opts.member.workspaceMode === "share") {
    try {
      await runGit(["worktree", "remove", "--force", opts.member.workspacePath], opts.repoRoot);
      return;
    } catch {
      // 兜底直接删除目录并 prune
      fs.rmSync(opts.member.workspacePath, { recursive: true, force: true });
      try {
        await runGit(["worktree", "prune"], opts.repoRoot);
      } catch {
        // ignore
      }
      return;
    }
  }

  fs.rmSync(opts.member.workspacePath, { recursive: true, force: true });
}

/**
 * 计算单个成员工作区相对 HEAD（含未暂存与已提交改动）的文件变更统计
 */
export async function computeMemberDiff(
  repoRoot: string,
  member: MemberRecord,
): Promise<MemberDiffSummary | null> {
  if (!fs.existsSync(member.workspacePath)) return null;
  if (!(await isGitRepository(member.workspacePath))) return null;

  const filesMap = new Map<
    string,
    { path: string; insertions: number; deletions: number; status: string }
  >();

  // 1. 统计相对主仓库 HEAD 的 diff（覆盖已提交到 worktree 分支 + 未提交改动）
  let baseRef = "HEAD";
  if (member.workspaceMode !== "inherit") {
    const mainHead = await getCurrentHead(repoRoot);
    if (mainHead) baseRef = mainHead;
  }

  try {
    const { stdout: numstat } = await runGit(
      ["diff", "--numstat", baseRef],
      member.workspacePath,
    );
    for (const line of numstat.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [insStr, delStr, ...rest] = line.split("\t");
      const filePath = rest.join("\t");
      if (!filePath || filePath.startsWith(".swarmdeck/")) continue;
      const insertions = insStr === "-" ? 0 : Number.parseInt(insStr, 10) || 0;
      const deletions = delStr === "-" ? 0 : Number.parseInt(delStr, 10) || 0;
      filesMap.set(filePath, {
        path: filePath,
        insertions,
        deletions,
        status: "M",
      });
    }
  } catch {
    // 忽略无 baseRef 情况
  }

  // 2. 补充未跟踪的新文件（untracked）
  try {
    const { stdout: statusOut } = await runGit(
      ["status", "--porcelain"],
      member.workspacePath,
    );
    for (const line of statusOut.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const code = line.slice(0, 2).trim();
      const filePath = line.slice(3).trim();
      if (!filePath || filePath.startsWith(".swarmdeck/")) continue;
      const existing = filesMap.get(filePath);
      if (existing) {
        existing.status = code || existing.status;
      } else {
        filesMap.set(filePath, {
          path: filePath,
          insertions: 0,
          deletions: 0,
          status: code || "?",
        });
      }
    }
  } catch {
    // ignore
  }

  const files = [...filesMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  const totalInsertions = files.reduce((acc, f) => acc + f.insertions, 0);
  const totalDeletions = files.reduce((acc, f) => acc + f.deletions, 0);

  return {
    member: member.name,
    branch: member.branch,
    worktreePath: member.workspacePath,
    files,
    totalInsertions,
    totalDeletions,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 获取单个成员的完整统一 diff 文本（供看板 Diff 查看器渲染）
 */
export async function getMemberPatch(repoRoot: string, member: MemberRecord): Promise<string> {
  if (!fs.existsSync(member.workspacePath)) return "";
  if (!(await isGitRepository(member.workspacePath))) return "";

  let baseRef = "HEAD";
  if (member.workspaceMode !== "inherit") {
    const mainHead = await getCurrentHead(repoRoot);
    if (mainHead) baseRef = mainHead;
  }

  try {
    const { stdout } = await runGit(
      ["diff", baseRef, "--", ".", ":(exclude).swarmdeck"],
      member.workspacePath,
    );
    return stdout;
  } catch {
    return "";
  }
}

/**
 * 扫描所有活跃成员的 diff，自动识别多成员修改同一文件的冲突风险
 */
export function detectFileConflicts(
  diffs: Record<string, MemberDiffSummary>,
): FileConflict[] {
  const fileOwners = new Map<string, Set<string>>();
  for (const [memberName, summary] of Object.entries(diffs)) {
    for (const f of summary.files) {
      if (!fileOwners.has(f.path)) {
        fileOwners.set(f.path, new Set());
      }
      fileOwners.get(f.path)!.add(memberName);
    }
  }

  const conflicts: FileConflict[] = [];
  for (const [file, owners] of fileOwners.entries()) {
    if (owners.size > 1) {
      conflicts.push({ file, members: [...owners].sort() });
    }
  }
  return conflicts.sort((a, b) => a.file.localeCompare(b.file));
}

/**
 * 将某个独立 worktree 成员的分支合并回主工作区（仅在用户主动触发 merge 时执行）
 */
export async function mergeMemberBranch(
  repoRoot: string,
  member: MemberRecord,
): Promise<{ ok: boolean; output: string }> {
  if (!member.branch) {
    return { ok: false, output: `成员 ${member.name} 没有独立分支（当前模式：${member.workspaceMode}）。` };
  }
  try {
    const { stdout, stderr } = await runGit(
      ["merge", "--no-ff", member.branch, "-m", `swarmdeck: merge ${member.name} (${member.branch})`],
      repoRoot,
    );
    return { ok: true, output: `${stdout}\n${stderr}`.trim() };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, output: msg };
  }
}
