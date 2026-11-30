import React, { useMemo, useState } from "react";
import type { AttachmentRecord, MemberRecord, SwarmSession } from "../../shared/types";
import type { EffortLevel, MemberRecordView, ModelNotice } from "../api";

interface OverviewTabProps {
  swarm: SwarmSession;
  modelNotice?: ModelNotice;
  nowMs: number;
  getAttachmentUrl: (attId: string) => string;
  onSaveOverview: (payload: { goal?: string; summary?: string }) => Promise<void>;
  onSelectMember: (name: string) => void;
  onJumpToChanges: () => void;
}

const STATUS_LABEL: Record<MemberRecord["status"], string> = {
  working: "工作中",
  waiting: "等待中",
  stopped: "已停止",
  killed: "已终止",
};

const EFFORT_LABEL: Record<EffortLevel, string> = {
  low: "低思考",
  medium: "中思考",
  high: "高思考",
};

function formatStopwatch(iso: string | undefined, nowMs: number): string | null {
  if (!iso) return null;
  const start = new Date(iso).getTime();
  if (Number.isNaN(start)) return null;
  const sec = Math.max(0, Math.floor((nowMs - start) / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function formatTime(iso?: string): string {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString("zh-CN", { hour12: false });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const OverviewTab: React.FC<OverviewTabProps> = ({
  swarm,
  modelNotice,
  nowMs,
  getAttachmentUrl,
  onSaveOverview,
  onSelectMember,
  onJumpToChanges,
}) => {
  const [editing, setEditing] = useState(false);
  const [goalDraft, setGoalDraft] = useState(swarm.overview.goal);
  const [summaryDraft, setSummaryDraft] = useState(swarm.overview.summary);
  const [saving, setSaving] = useState(false);
  const [lightboxAtt, setLightboxAtt] = useState<AttachmentRecord | null>(null);

  const members = useMemo(() => Object.values(swarm.members), [swarm.members]);

  const stats = useMemo(() => {
    let working = 0;
    let waiting = 0;
    let done = 0;
    for (const m of members) {
      if (m.status === "working") working += 1;
      if (m.status === "waiting") waiting += 1;
      if (m.done) done += 1;
    }

    let totalIns = 0;
    let totalDel = 0;
    for (const diff of Object.values(swarm.diffs)) {
      totalIns += diff.totalInsertions;
      totalDel += diff.totalDeletions;
    }

    return {
      total: members.length,
      working,
      waiting,
      done,
      totalIns,
      totalDel,
      conflictCount: swarm.conflicts.length,
    };
  }, [members, swarm.diffs, swarm.conflicts]);

  const groupedMembers = useMemo(() => {
    const groups = new Map<string, MemberRecord[]>();
    for (const m of members) {
      const key = m.group?.trim() || "独立成员";
      const list = groups.get(key) ?? [];
      list.push(m);
      groups.set(key, list);
    }
    return Array.from(groups.entries());
  }, [members]);

  const sortedAttachments = useMemo(
    () => [...swarm.attachments].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [swarm.attachments],
  );

  const startEdit = () => {
    setGoalDraft(swarm.overview.goal);
    setSummaryDraft(swarm.overview.summary);
    setEditing(true);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSaveOverview({
        goal: goalDraft.trim(),
        summary: summaryDraft.trim(),
      });
      setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5 p-4 md:p-5">
      {/* 默认模型 / 便宜模型提示标签 */}
      {modelNotice && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-xs"
          style={{
            backgroundColor: modelNotice.isDefaultCheap
              ? "rgba(16, 185, 129, 0.07)"
              : "var(--bg-panel)",
            borderColor: modelNotice.isDefaultCheap
              ? "rgba(16, 185, 129, 0.3)"
              : "var(--border-subtle)",
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                modelNotice.isDefaultCheap
                  ? "bg-emerald-500/15 text-emerald-500"
                  : "bg-sky-500/15 text-sky-500"
              }`}
            >
              {modelNotice.isDefaultCheap ? "默认便宜模型" : "当前默认模型"}
            </span>
            <span className="font-mono font-medium" style={{ color: "var(--text-primary)" }}>
              {modelNotice.label || modelNotice.model}
            </span>
            <span className="font-mono text-[11px]" style={{ color: "var(--text-muted)" }}>
              ({modelNotice.runner})
            </span>
          </div>
          {modelNotice.reminder && (
            <span className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
              {modelNotice.reminder}
            </span>
          )}
        </div>
      )}

      {/* Goal 目标卡片 */}
      <section
        className="rounded-xl border p-4"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-subtle)",
          boxShadow: "var(--shadow-sm)",
        }}
      >
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span
              className="inline-flex h-5 items-center rounded px-1.5 text-[11px] font-semibold tracking-wide uppercase"
              style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent-text)" }}
            >
              Goal
            </span>
            <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
              任务目标与阶段摘要
            </h2>
          </div>
          {!editing && (
            <button
              type="button"
              onClick={startEdit}
              className="cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium transition-colors hover:opacity-85"
              style={{
                borderColor: "var(--border-strong)",
                color: "var(--text-secondary)",
                backgroundColor: "var(--bg-elevated)",
              }}
            >
              编辑目标
            </button>
          )}
        </div>

        {editing ? (
          <div className="space-y-3">
            <div>
              <label
                className="mb-1 block text-xs font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                核心目标（Goal）
              </label>
              <input
                type="text"
                value={goalDraft}
                onChange={(e) => setGoalDraft(e.target.value)}
                placeholder="输入本次 Swarm 协作的最终目标..."
                className="w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                style={{
                  backgroundColor: "var(--bg-input)",
                  borderColor: "var(--border-strong)",
                  color: "var(--text-primary)",
                }}
              />
            </div>
            <div>
              <label
                className="mb-1 block text-xs font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                进展摘要（Summary）
              </label>
              <textarea
                rows={3}
                value={summaryDraft}
                onChange={(e) => setSummaryDraft(e.target.value)}
                placeholder="记录当前阶段决策、阻塞点或里程碑..."
                className="w-full rounded-lg border px-3 py-2 text-sm outline-none focus:ring-2"
                style={{
                  backgroundColor: "var(--bg-input)",
                  borderColor: "var(--border-strong)",
                  color: "var(--text-primary)",
                }}
              />
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditing(false)}
                disabled={saving}
                className="cursor-pointer rounded-md border px-3 py-1.5 text-xs font-medium"
                style={{
                  borderColor: "var(--border-strong)",
                  color: "var(--text-secondary)",
                }}
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleSave}
                disabled={saving}
                className="cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium text-white disabled:opacity-60"
                style={{ backgroundColor: "var(--accent)" }}
              >
                {saving ? "保存中..." : "保存更新"}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-sm leading-relaxed font-medium" style={{ color: "var(--text-primary)" }}>
              {swarm.overview.goal || "暂未设置核心目标，点击右上角「编辑目标」补充。"}
            </p>
            {swarm.overview.summary && (
              <p
                className="whitespace-pre-wrap text-xs leading-relaxed"
                style={{ color: "var(--text-secondary)" }}
              >
                {swarm.overview.summary}
              </p>
            )}
            <div
              className="flex items-center gap-3 pt-1 text-[11px]"
              style={{ color: "var(--text-muted)" }}
            >
              <span>更新者：{swarm.overview.updatedBy || "system"}</span>
              <span>更新时间：{formatTime(swarm.overview.updatedAt)}</span>
            </div>
          </div>
        )}
      </section>

      {/* 0 Token 自动生成进度总览 */}
      <section className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
        <div
          className="rounded-xl border p-3"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
            成员总数
          </div>
          <div className="mt-1 font-mono text-xl font-semibold">{stats.total}</div>
        </div>
        <div
          className="rounded-xl border p-3"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
            Working / Waiting
          </div>
          <div className="mt-1 flex items-baseline gap-1.5 font-mono text-xl font-semibold">
            <span className="text-emerald-500">{stats.working}</span>
            <span className="text-xs" style={{ color: "var(--text-muted)" }}>
              /
            </span>
            <span className="text-amber-500">{stats.waiting}</span>
          </div>
        </div>
        <div
          className="rounded-xl border p-3"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
            已完成 [done]
          </div>
          <div className="mt-1 font-mono text-xl font-semibold text-emerald-500">
            {stats.done}
            <span className="ml-1 text-xs font-normal" style={{ color: "var(--text-muted)" }}>
              / {stats.total}
            </span>
          </div>
        </div>
        <div
          className="rounded-xl border p-3"
          style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
        >
          <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
            代码 Diff 统计
          </div>
          <div className="mt-1 flex items-center gap-2 font-mono text-base font-semibold">
            <span className="text-emerald-500">+{stats.totalIns}</span>
            <span className="text-rose-500">-{stats.totalDel}</span>
          </div>
        </div>
        <button
          type="button"
          onClick={onJumpToChanges}
          className="col-span-2 cursor-pointer rounded-xl border p-3 text-left transition-colors hover:opacity-90 sm:col-span-1"
          style={{
            backgroundColor:
              stats.conflictCount > 0 ? "rgba(239, 68, 68, 0.08)" : "var(--bg-panel)",
            borderColor:
              stats.conflictCount > 0 ? "rgba(239, 68, 68, 0.45)" : "var(--border-subtle)",
          }}
        >
          <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
            跨成员冲突告警
          </div>
          <div
            className={`mt-1 font-mono text-xl font-semibold ${
              stats.conflictCount > 0 ? "text-rose-500" : ""
            }`}
          >
            {stats.conflictCount > 0 ? `${stats.conflictCount} 处冲突` : "0 冲突"}
          </div>
        </button>
      </section>

      {/* 分组任务卡片 */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold tracking-wider uppercase" style={{ color: "var(--text-muted)" }}>
            成员职责与实时状态
          </h3>
          <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
            点击卡片打开 Inspector
          </span>
        </div>

        {members.length === 0 ? (
          <div
            className="rounded-xl border border-dashed p-8 text-center text-xs"
            style={{ borderColor: "var(--border-strong)", color: "var(--text-muted)" }}
          >
            当前 Swarm 暂无成员加入。
          </div>
        ) : (
          <div className="space-y-4">
            {groupedMembers.map(([groupName, groupList]) => (
              <div key={groupName} className="space-y-2">
                {groupedMembers.length > 1 && (
                  <div
                    className="flex items-center gap-2 text-xs font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    <span>{groupName}</span>
                    <span
                      className="rounded-full px-1.5 py-0.5 font-mono text-[10px]"
                      style={{ backgroundColor: "var(--bg-elevated)" }}
                    >
                      {groupList.length}
                    </span>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                  {groupList.map((rawMember) => {
                    const m = rawMember as MemberRecordView;
                    const diff = swarm.diffs[m.name];
                    const stopwatch =
                      m.status === "working" ? formatStopwatch(m.turnStartedAt, nowMs) : null;
                    const lastActivityIso = m.lastLogAt || m.turnStartedAt;
                    const lastActivityMs = lastActivityIso
                      ? new Date(lastActivityIso).getTime()
                      : NaN;
                    const isSlowThinking =
                      m.status === "working" &&
                      !Number.isNaN(lastActivityMs) &&
                      nowMs - lastActivityMs > 60_000;
                    const effortLabel = m.effort ? EFFORT_LABEL[m.effort] : null;
                    return (
                      <button
                        key={m.name}
                        type="button"
                        onClick={() => onSelectMember(m.name)}
                        className="group cursor-pointer rounded-xl border p-3.5 text-left transition-all hover:-translate-y-0.5"
                        style={{
                          backgroundColor: "var(--bg-panel)",
                          borderColor: isSlowThinking
                            ? "rgba(245, 158, 11, 0.5)"
                            : "var(--border-subtle)",
                          boxShadow: "var(--shadow-sm)",
                        }}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className={`h-2.5 w-2.5 shrink-0 rounded-full dot-${m.status}`}
                              title={STATUS_LABEL[m.status]}
                            />
                            <span className="truncate font-mono text-sm font-semibold">
                              @{m.name}
                            </span>
                            {m.role && (
                              <span
                                className="truncate rounded px-1.5 py-0.5 text-[10px]"
                                style={{
                                  backgroundColor: "var(--bg-elevated)",
                                  color: "var(--text-secondary)",
                                }}
                              >
                                {m.role}
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {isSlowThinking && (
                              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-500">
                                思考较久
                              </span>
                            )}
                            {stopwatch && (
                              <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-500">
                                {stopwatch}
                              </span>
                            )}
                            {m.done && (
                              <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-500">
                                [done]
                              </span>
                            )}
                            <span
                              className="rounded px-1.5 py-0.5 text-[10px]"
                              style={{
                                backgroundColor: "var(--bg-elevated)",
                                color: "var(--text-muted)",
                              }}
                            >
                              {STATUS_LABEL[m.status]}
                            </span>
                          </div>
                        </div>

                        <p
                          className="mt-2 line-clamp-2 text-xs leading-relaxed"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          {m.brief || "暂无职责描述"}
                        </p>

                        {m.lastLogPreview && (
                          <div
                            className="mt-2 truncate rounded px-2 py-1 font-mono text-[10px]"
                            style={{
                              backgroundColor: "var(--bg-code)",
                              color: "var(--text-muted)",
                            }}
                            title={m.lastLogPreview}
                          >
                            &gt; {m.lastLogPreview}
                          </div>
                        )}

                        <div
                          className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-[11px]"
                          style={{ borderColor: "var(--border-subtle)", color: "var(--text-muted)" }}
                        >
                          <div className="flex flex-wrap items-center gap-1.5 font-mono">
                            <span
                              className="rounded px-1.5 py-0.5"
                              style={{ backgroundColor: "var(--bg-code)" }}
                            >
                              {m.runner}
                            </span>
                            {m.model && (
                              <span
                                className="max-w-[140px] truncate rounded px-1.5 py-0.5"
                                style={{ backgroundColor: "var(--bg-code)" }}
                                title={m.model}
                              >
                                {m.model}
                              </span>
                            )}
                            {effortLabel && (
                              <span
                                className="rounded px-1.5 py-0.5 font-sans text-[10px]"
                                style={{
                                  backgroundColor: "var(--bg-elevated)",
                                  color: "var(--text-secondary)",
                                }}
                              >
                                {effortLabel}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-2 font-mono">
                            {diff ? (
                              <>
                                <span className="text-emerald-500">+{diff.totalInsertions}</span>
                                <span className="text-rose-500">-{diff.totalDeletions}</span>
                              </>
                            ) : (
                              <span>+0 -0</span>
                            )}
                            <span>T{m.turns}</span>
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 产物与截图时间线 */}
      <section className="space-y-2.5">
        <h3 className="text-xs font-semibold tracking-wider uppercase" style={{ color: "var(--text-muted)" }}>
          产物与截图时间线 ({sortedAttachments.length})
        </h3>

        {sortedAttachments.length === 0 ? (
          <div
            className="rounded-xl border border-dashed p-6 text-center text-xs"
            style={{ borderColor: "var(--border-strong)", color: "var(--text-muted)" }}
          >
            暂无上传的截图或产物附件。
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {sortedAttachments.map((att) => {
              const isImage = att.mimeType.startsWith("image/");
              const url = getAttachmentUrl(att.id);
              return (
                <div
                  key={att.id}
                  className="overflow-hidden rounded-xl border"
                  style={{
                    backgroundColor: "var(--bg-panel)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  {isImage ? (
                    <button
                      type="button"
                      onClick={() => setLightboxAtt(att)}
                      className="block w-full cursor-zoom-in overflow-hidden bg-black/10"
                    >
                      <img
                        src={url}
                        alt={att.caption || att.filename}
                        className="h-36 w-full object-cover transition-transform duration-200 hover:scale-[1.02]"
                        loading="lazy"
                      />
                    </button>
                  ) : (
                    <a
                      href={url}
                      target="_blank"
                      rel="noreferrer"
                      className="flex h-20 items-center justify-center border-b px-3 text-xs font-mono underline"
                      style={{
                        borderColor: "var(--border-subtle)",
                        backgroundColor: "var(--bg-elevated)",
                        color: "var(--accent-text)",
                      }}
                    >
                      {att.filename} ({formatBytes(att.size)})
                    </a>
                  )}

                  <div className="p-2.5">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="font-mono font-semibold" style={{ color: "var(--accent-text)" }}>
                        @{att.sender}
                      </span>
                      <span style={{ color: "var(--text-muted)" }}>{formatTime(att.createdAt)}</span>
                    </div>
                    <p className="mt-1 truncate text-xs" style={{ color: "var(--text-primary)" }}>
                      {att.caption || att.filename}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 灯箱大图预览 */}
      {lightboxAtt && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-xs"
          onClick={() => setLightboxAtt(null)}
        >
          <div
            className="relative max-h-[90vh] max-w-5xl overflow-hidden rounded-xl border bg-black"
            style={{ borderColor: "var(--border-strong)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-white/10 px-4 py-2 text-xs text-white">
              <div className="flex items-center gap-2">
                <span className="font-mono font-semibold">@{lightboxAtt.sender}</span>
                <span className="text-white/70">{lightboxAtt.caption || lightboxAtt.filename}</span>
              </div>
              <button
                type="button"
                onClick={() => setLightboxAtt(null)}
                className="cursor-pointer rounded px-2 py-0.5 text-white/80 hover:bg-white/10 hover:text-white"
              >
                关闭 (Esc)
              </button>
            </div>
            <img
              src={getAttachmentUrl(lightboxAtt.id)}
              alt={lightboxAtt.caption || lightboxAtt.filename}
              className="max-h-[82vh] w-auto object-contain"
            />
          </div>
        </div>
      )}
    </div>
  );
};
