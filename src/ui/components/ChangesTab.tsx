import React, { useMemo, useState } from "react";
import type { MemberDiffSummary, SwarmSession } from "../../shared/types";

interface ChangesTabProps {
  swarm: SwarmSession;
  onRefreshDiffs: () => Promise<void>;
  onLoadPatch: (memberName: string) => Promise<string>;
  onMergeBranch: (memberName: string) => Promise<{ ok: boolean; output: string }>;
}

const FILE_STATUS_STYLE: Record<string, string> = {
  A: "bg-emerald-500/15 text-emerald-500",
  M: "bg-amber-500/15 text-amber-500",
  D: "bg-rose-500/15 text-rose-500",
  R: "bg-sky-500/15 text-sky-500",
};

export const ChangesTab: React.FC<ChangesTabProps> = ({
  swarm,
  onRefreshDiffs,
  onLoadPatch,
  onMergeBranch,
}) => {
  const [refreshing, setRefreshing] = useState(false);
  const [expandedMembers, setExpandedMembers] = useState<Record<string, boolean>>({});
  const [patches, setPatches] = useState<Record<string, string>>({});
  const [loadingPatch, setLoadingPatch] = useState<Record<string, boolean>>({});
  const [confirmMergeMember, setConfirmMergeMember] = useState<string | null>(null);
  const [mergingMember, setMergingMember] = useState<string | null>(null);
  const [mergeResult, setMergeResult] = useState<
    Record<string, { ok: boolean; output: string }>
  >({});
  const [copiedMember, setCopiedMember] = useState<string | null>(null);

  const diffList: MemberDiffSummary[] = useMemo(
    () => Object.values(swarm.diffs),
    [swarm.diffs],
  );

  const totalFiles = useMemo(
    () => diffList.reduce((acc, d) => acc + d.files.length, 0),
    [diffList],
  );

  const conflictFileSet = useMemo(
    () => new Set(swarm.conflicts.map((c) => c.file)),
    [swarm.conflicts],
  );

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshDiffs();
    } finally {
      setRefreshing(false);
    }
  };

  const toggleMember = (name: string) => {
    setExpandedMembers((prev) => ({ ...prev, [name]: !(prev[name] ?? true) }));
  };

  const handleLoadPatch = async (name: string) => {
    setLoadingPatch((prev) => ({ ...prev, [name]: true }));
    try {
      const patchText = await onLoadPatch(name);
      setPatches((prev) => ({ ...prev, [name]: patchText }));
    } finally {
      setLoadingPatch((prev) => ({ ...prev, [name]: false }));
    }
  };

  const handleMerge = async (name: string) => {
    setMergingMember(name);
    try {
      const res = await onMergeBranch(name);
      setMergeResult((prev) => ({ ...prev, [name]: res }));
      setConfirmMergeMember(null);
    } catch (err) {
      setMergeResult((prev) => ({
        ...prev,
        [name]: { ok: false, output: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      setMergingMember(null);
    }
  };

  const copyMergeCmd = async (name: string, branch: string) => {
    const cmd = `git merge --no-ff ${branch}`;
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedMember(name);
      window.setTimeout(() => {
        setCopiedMember((prev) => (prev === name ? null : prev));
      }, 1800);
    } catch {
      // 忽略剪贴板权限错误
    }
  };

  const renderUnifiedDiff = (patch: string) => {
    if (!patch.trim()) {
      return (
        <div className="p-3 text-xs" style={{ color: "var(--text-muted)" }}>
          当前工作区暂无可展示的 Diff 内容。
        </div>
      );
    }

    const lines = patch.split(/\r?\n/);
    return (
      <div
        className="max-h-[420px] overflow-auto rounded-lg border font-mono text-[11px] leading-5"
        style={{
          backgroundColor: "var(--bg-code)",
          borderColor: "var(--border-subtle)",
        }}
      >
        {lines.map((line, i) => {
          let style: React.CSSProperties = { color: "var(--text-secondary)" };
          if (line.startsWith("+") && !line.startsWith("+++")) {
            style = {
              backgroundColor: "var(--diff-add-bg)",
              color: "var(--diff-add-text)",
            };
          } else if (line.startsWith("-") && !line.startsWith("---")) {
            style = {
              backgroundColor: "var(--diff-del-bg)",
              color: "var(--diff-del-text)",
            };
          } else if (line.startsWith("@@")) {
            style = {
              backgroundColor: "var(--diff-hunk-bg)",
              color: "var(--diff-hunk-text)",
            };
          } else if (
            line.startsWith("diff --git") ||
            line.startsWith("+++") ||
            line.startsWith("---")
          ) {
            style = { color: "var(--text-primary)", fontWeight: 600 };
          }

          return (
            <div key={i} className="whitespace-pre px-3 py-0.2" style={style}>
              {line || " "}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div className="space-y-4 p-4 md:p-5">
      {/* 顶部工具栏 */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3.5"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className="font-semibold" style={{ color: "var(--text-primary)" }}>
            工作区变更总览
          </span>
          <span
            className="rounded-md px-2 py-0.5 font-mono text-[11px]"
            style={{ backgroundColor: "var(--bg-elevated)", color: "var(--text-secondary)" }}
          >
            总改动文件：{totalFiles}
          </span>
          <span
            className="rounded-md px-2 py-0.5 font-mono text-[11px]"
            style={{ backgroundColor: "var(--bg-elevated)", color: "var(--text-secondary)" }}
          >
            活跃工作区：{diffList.length}
          </span>
        </div>

        <button
          type="button"
          onClick={() => void handleRefresh()}
          disabled={refreshing}
          className="cursor-pointer rounded-lg px-3 py-1.5 text-xs font-medium text-white transition-opacity disabled:opacity-60"
          style={{ backgroundColor: "var(--accent)" }}
        >
          {refreshing ? "刷新中..." : "刷新 Diff"}
        </button>
      </div>

      {/* 跨成员文件冲突预警横幅 */}
      {swarm.conflicts.length > 0 && (
        <div
          className="rounded-xl border p-3.5"
          style={{
            backgroundColor: "rgba(239, 68, 68, 0.08)",
            borderColor: "rgba(239, 68, 68, 0.45)",
          }}
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-rose-500">
            <span>跨成员文件冲突预警（{swarm.conflicts.length} 个文件）</span>
          </div>
          <p className="mt-1 text-xs" style={{ color: "var(--text-secondary)" }}>
            以下文件同时被多个成员修改，合并前请先协调或检查 Patch：
          </p>
          <ul className="mt-2 space-y-1.5">
            {swarm.conflicts.map((conflict) => (
              <li
                key={conflict.file}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/25 bg-rose-500/5 px-2.5 py-1.5 text-xs"
              >
                <span className="font-mono font-semibold text-rose-400">{conflict.file}</span>
                <div className="flex flex-wrap items-center gap-1">
                  {conflict.members.map((m) => (
                    <span
                      key={m}
                      className="rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[11px] text-rose-400"
                    >
                      @{m}
                    </span>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 成员改动列表 */}
      {diffList.length === 0 ? (
        <div
          className="rounded-xl border border-dashed p-8 text-center text-xs"
          style={{ borderColor: "var(--border-strong)", color: "var(--text-muted)" }}
        >
          暂无成员工作区 Diff 记录，可点击右上角「刷新 Diff」重新扫描。
        </div>
      ) : (
        <div className="space-y-3">
          {diffList.map((diff) => {
            const isExpanded = expandedMembers[diff.member] ?? true;
            const patchLoaded = patches[diff.member] !== undefined;
            const isLoadingPatch = Boolean(loadingPatch[diff.member]);
            const result = mergeResult[diff.member];

            return (
              <div
                key={diff.member}
                className="overflow-hidden rounded-xl border"
                style={{
                  backgroundColor: "var(--bg-panel)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                {/* 成员卡片头 */}
                <div
                  className="flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <button
                    type="button"
                    onClick={() => toggleMember(diff.member)}
                    className="flex cursor-pointer items-center gap-2 text-left"
                  >
                    <span className="font-mono text-xs" style={{ color: "var(--text-muted)" }}>
                      {isExpanded ? "▼" : "▶"}
                    </span>
                    <span className="font-mono text-sm font-semibold">@{diff.member}</span>
                    {diff.branch && (
                      <span
                        className="rounded px-1.5 py-0.5 font-mono text-[11px]"
                        style={{
                          backgroundColor: "var(--bg-elevated)",
                          color: "var(--accent-text)",
                        }}
                      >
                        {diff.branch}
                      </span>
                    )}
                    <span className="font-mono text-xs text-emerald-500">
                      +{diff.totalInsertions}
                    </span>
                    <span className="font-mono text-xs text-rose-500">
                      -{diff.totalDeletions}
                    </span>
                    <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                      ({diff.files.length} 个文件)
                    </span>
                  </button>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleLoadPatch(diff.member)}
                      disabled={isLoadingPatch}
                      className="cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium transition-colors hover:opacity-85 disabled:opacity-50"
                      style={{
                        borderColor: "var(--border-strong)",
                        backgroundColor: "var(--bg-elevated)",
                        color: "var(--text-primary)",
                      }}
                    >
                      {isLoadingPatch
                        ? "加载 Patch..."
                        : patchLoaded
                          ? "重新加载 Diff"
                          : "查看完整 Diff"}
                    </button>

                    {diff.branch && (
                      <>
                        <button
                          type="button"
                          onClick={() => void copyMergeCmd(diff.member, diff.branch!)}
                          className="cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium"
                          style={{
                            borderColor: "var(--border-strong)",
                            backgroundColor: "var(--bg-elevated)",
                            color: "var(--text-secondary)",
                          }}
                        >
                          {copiedMember === diff.member ? "已复制命令" : "复制 merge 命令"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmMergeMember(diff.member)}
                          className="cursor-pointer rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500"
                        >
                          合并到主分支
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* 二次确认合并条 */}
                {confirmMergeMember === diff.member && diff.branch && (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2 text-xs"
                    style={{
                      backgroundColor: "rgba(16, 185, 129, 0.08)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <span>
                      确认将分支 <code className="font-mono font-semibold">{diff.branch}</code>{" "}
                      合并到主分支？
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setConfirmMergeMember(null)}
                        disabled={mergingMember === diff.member}
                        className="cursor-pointer rounded border px-2.5 py-1 text-xs"
                        style={{ borderColor: "var(--border-strong)" }}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleMerge(diff.member)}
                        disabled={mergingMember === diff.member}
                        className="cursor-pointer rounded bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white disabled:opacity-60"
                      >
                        {mergingMember === diff.member ? "合并中..." : "确认合并"}
                      </button>
                    </div>
                  </div>
                )}

                {/* 合并结果反馈 */}
                {result && (
                  <div
                    className={`border-b px-3.5 py-2 font-mono text-xs ${
                      result.ok
                        ? "bg-emerald-500/10 text-emerald-400"
                        : "bg-rose-500/10 text-rose-400"
                    }`}
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    {result.ok ? "合并成功：" : "合并失败："}
                    {result.output}
                  </div>
                )}

                {/* 展开的文件清单与统一 Diff */}
                {isExpanded && (
                  <div className="space-y-3 p-3.5">
                    {diff.files.length === 0 ? (
                      <div className="text-xs" style={{ color: "var(--text-muted)" }}>
                        暂无文件改动。
                      </div>
                    ) : (
                      <div className="space-y-1">
                        {diff.files.map((f) => {
                          const isConflict = conflictFileSet.has(f.path);
                          const statusBadge =
                            FILE_STATUS_STYLE[f.status.toUpperCase()] ??
                            "bg-slate-500/15 text-slate-400";
                          return (
                            <div
                              key={f.path}
                              className="flex items-center justify-between gap-2 rounded-md px-2 py-1 text-xs"
                              style={{
                                backgroundColor: isConflict
                                  ? "rgba(239, 68, 68, 0.08)"
                                  : "var(--bg-elevated)",
                              }}
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                <span
                                  className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${statusBadge}`}
                                >
                                  {f.status || "M"}
                                </span>
                                <span
                                  className={`truncate font-mono ${
                                    isConflict ? "font-semibold text-rose-400" : ""
                                  }`}
                                >
                                  {f.path}
                                </span>
                                {isConflict && (
                                  <span className="shrink-0 rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-rose-400">
                                    冲突
                                  </span>
                                )}
                              </div>
                              <div className="flex shrink-0 items-center gap-2 font-mono text-[11px]">
                                <span className="text-emerald-500">+{f.insertions}</span>
                                <span className="text-rose-500">-{f.deletions}</span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {patchLoaded && renderUnifiedDiff(patches[diff.member])}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
