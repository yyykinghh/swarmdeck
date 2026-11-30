import React, { useEffect, useMemo, useRef, useState } from "react";
import type { LiveLogEntry, MemberRecord, RunnerKind } from "../../shared/types";
import type {
  DiscoveredModelOption,
  EffortLevel,
  MemberRecordView,
  ModelTier,
  RunnerOption,
} from "../api";

interface InspectorDrawerProps {
  member: MemberRecord | null;
  logs: LiveLogEntry[];
  runners: RunnerOption[];
  discoveredModels: DiscoveredModelOption[];
  onClose: () => void;
  onLoadLogs: (memberName: string) => Promise<void>;
  onClearLogs: (memberName: string) => void;
  onUpdateModel: (
    memberName: string,
    payload: { model?: string; runner?: RunnerKind; effort?: EffortLevel },
  ) => Promise<void>;
  onSaveModelPreference?: (payload: {
    runner: RunnerKind;
    model: string;
    role?: string;
  }) => Promise<void>;
  onWakeMember: (memberName: string, note?: string) => Promise<void>;
  onKillMember: (memberName: string) => Promise<void>;
}

const TIER_META: Record<ModelTier, { label: string; className: string }> = {
  cheap: { label: "便宜", className: "bg-emerald-500/15 text-emerald-500" },
  balanced: { label: "均衡", className: "bg-sky-500/15 text-sky-500" },
  strong: { label: "强力", className: "bg-violet-500/15 text-violet-400" },
};

const STATUS_LABEL: Record<MemberRecord["status"], string> = {
  working: "工作中",
  waiting: "等待中",
  stopped: "已停止",
  killed: "已终止",
};

const LOG_STREAM_COLOR: Record<LiveLogEntry["stream"], string> = {
  stdout: "text-emerald-400",
  stderr: "text-amber-400",
  system: "text-sky-400",
};

export const InspectorDrawer: React.FC<InspectorDrawerProps> = ({
  member,
  logs,
  runners,
  discoveredModels,
  onClose,
  onLoadLogs,
  onClearLogs,
  onUpdateModel,
  onSaveModelPreference,
  onWakeMember,
  onKillMember,
}) => {
  const [runnerDraft, setRunnerDraft] = useState<RunnerKind>("zcode");
  const [modelDraft, setModelDraft] = useState("");
  const [effortDraft, setEffortDraft] = useState<EffortLevel>("low");
  const [showAllRunners, setShowAllRunners] = useState(false);
  const [saveAsDefault, setSaveAsDefault] = useState(false);
  const [wakeNote, setWakeNote] = useState("");
  const [streamFilter, setStreamFilter] = useState<"all" | LiveLogEntry["stream"]>("all");
  const [autoScroll, setAutoScroll] = useState(true);
  const [savingModel, setSavingModel] = useState(false);
  const [waking, setWaking] = useState(false);
  const [confirmKill, setConfirmKill] = useState(false);
  const [killing, setKilling] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);

  const logEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!member) return;
    const mView = member as MemberRecordView;
    setRunnerDraft(member.runner);
    setModelDraft(member.model ?? "");
    setEffortDraft(mView.effort ?? "low");
    setConfirmKill(false);
    setActionFeedback(null);
    void onLoadLogs(member.name);
  }, [member?.name]);

  const filteredLogs = useMemo(() => {
    if (streamFilter === "all") return logs;
    return logs.filter((entry) => entry.stream === streamFilter);
  }, [logs, streamFilter]);

  const quickModels = useMemo(() => {
    if (!member) return [];
    const list = showAllRunners
      ? discoveredModels
      : discoveredModels.filter((opt) => opt.runner === runnerDraft);
    return list;
  }, [discoveredModels, member, runnerDraft, showAllRunners]);

  useEffect(() => {
    if (autoScroll) {
      logEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [filteredLogs.length, autoScroll]);

  if (!member) return null;

  const applyModelSelection = async (
    nextRunner: RunnerKind,
    nextModel: string,
    nextEffort: EffortLevel = effortDraft,
  ) => {
    setSavingModel(true);
    setActionFeedback(null);
    try {
      await onUpdateModel(member.name, {
        runner: nextRunner,
        model: nextModel || undefined,
        effort: nextEffort,
      });
      if (saveAsDefault && onSaveModelPreference && nextModel) {
        await onSaveModelPreference({
          runner: nextRunner,
          model: nextModel,
          role: member.role,
        });
        setActionFeedback("已热切模型/思考深度并记住为以后默认");
      } else {
        setActionFeedback("Runner / Model / 思考深度已更新");
      }
    } catch (err) {
      setActionFeedback(err instanceof Error ? err.message : "更新失败");
    } finally {
      setSavingModel(false);
    }
  };

  const handleSelectEffort = async (nextEffort: EffortLevel) => {
    if (member.status === "killed" || savingModel) return;
    setEffortDraft(nextEffort);
    await applyModelSelection(runnerDraft, modelDraft.trim(), nextEffort);
  };

  const handleSaveModel = async () => {
    await applyModelSelection(runnerDraft, modelDraft.trim());
  };

  const handleSelectQuickModel = async (opt: DiscoveredModelOption) => {
    if (member.status === "killed" || savingModel) return;
    setRunnerDraft(opt.runner);
    setModelDraft(opt.model);
    await applyModelSelection(opt.runner, opt.model);
  };

  const handleWake = async () => {
    setWaking(true);
    setActionFeedback(null);
    try {
      await onWakeMember(member.name, wakeNote.trim() || undefined);
      setWakeNote("");
      setActionFeedback("已发送唤醒指令");
    } catch (err) {
      setActionFeedback(err instanceof Error ? err.message : "唤醒失败");
    } finally {
      setWaking(false);
    }
  };

  const handleKill = async () => {
    setKilling(true);
    setActionFeedback(null);
    try {
      await onKillMember(member.name);
      setConfirmKill(false);
      setActionFeedback("成员已终止");
    } catch (err) {
      setActionFeedback(err instanceof Error ? err.message : "终止失败");
    } finally {
      setKilling(false);
    }
  };

  const runnerOptions: RunnerOption[] =
    runners.length > 0
      ? runners
      : [
          { kind: "zcode", label: "zcode", available: true },
          { kind: "claude", label: "claude", available: true },
          { kind: "codex", label: "codex", available: true },
          { kind: "deepseekharness", label: "deepseekharness", available: true },
          { kind: "mock", label: "mock", available: true },
          { kind: "custom", label: "custom", available: true },
        ];

  return (
    <aside
      className="fixed inset-0 z-40 flex flex-col border-l lg:static lg:inset-auto lg:z-auto lg:w-[390px] xl:w-[420px] lg:shrink-0"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-subtle)",
      }}
    >
      {/* 抽屉顶栏 */}
      <div
        className="flex shrink-0 items-center justify-between border-b px-4 py-3"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className={`h-2.5 w-2.5 shrink-0 rounded-full dot-${member.status}`} />
          <span className="truncate font-mono text-sm font-semibold">@{member.name}</span>
          <span
            className="rounded px-1.5 py-0.5 text-[10px]"
            style={{ backgroundColor: "var(--bg-elevated)", color: "var(--text-secondary)" }}
          >
            {STATUS_LABEL[member.status]}
          </span>
          {member.done && (
            <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-500">
              [done]
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="cursor-pointer rounded-md border px-2 py-1 text-xs"
          style={{
            borderColor: "var(--border-strong)",
            color: "var(--text-secondary)",
          }}
        >
          关闭
        </button>
      </div>

      {/* 主体滚动区：元信息 + Brief + 微操控制 */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div
          className="shrink-0 space-y-3 overflow-y-auto border-b p-4 max-h-[46%]"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          {/* 元信息网格 */}
          <div className="grid grid-cols-2 gap-2 text-[11px]">
            <div
              className="rounded-lg border px-2.5 py-1.5"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <div style={{ color: "var(--text-muted)" }}>Runner / Model</div>
              <div className="mt-0.5 truncate font-mono font-medium">
                {member.runner}
                {member.model ? ` · ${member.model}` : ""}
              </div>
            </div>
            <div
              className="rounded-lg border px-2.5 py-1.5"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <div style={{ color: "var(--text-muted)" }}>Workspace / Turns</div>
              <div className="mt-0.5 truncate font-mono font-medium">
                {member.workspaceMode} · T{member.turns}
              </div>
            </div>
            <div
              className="rounded-lg border px-2.5 py-1.5"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <div style={{ color: "var(--text-muted)" }}>Branch</div>
              <div className="mt-0.5 truncate font-mono font-medium">
                {member.branch || "（继承主工作区）"}
              </div>
            </div>
            <div
              className="rounded-lg border px-2.5 py-1.5"
              style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
            >
              <div style={{ color: "var(--text-muted)" }}>Session ID</div>
              <div
                className="mt-0.5 truncate font-mono font-medium"
                title={member.sessionId || ""}
              >
                {member.sessionId || "--"}
              </div>
            </div>
          </div>

          {member.lastError && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-2 font-mono text-[11px] text-rose-400">
              最近错误：{member.lastError}
            </div>
          )}

          {/* Brief 原文 */}
          <div>
            <div
              className="mb-1 text-[11px] font-semibold uppercase"
              style={{ color: "var(--text-muted)" }}
            >
              职责 Brief
            </div>
            <div
              className="max-h-28 overflow-y-auto whitespace-pre-wrap rounded-lg border p-2.5 text-xs leading-relaxed"
              style={{
                backgroundColor: "var(--bg-code)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-secondary)",
              }}
            >
              {member.brief || "无 Brief 内容"}
            </div>
          </div>

          {/* 微操控制栏 */}
          <div className="space-y-2.5 pt-1">
            {discoveredModels.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-semibold" style={{ color: "var(--text-muted)" }}>
                    快捷切换模型
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowAllRunners((v) => !v)}
                    className="cursor-pointer text-[10px] underline"
                    style={{ color: "var(--accent-text)" }}
                  >
                    {showAllRunners ? `仅看 ${runnerDraft}` : "查看全部智能体"}
                  </button>
                </div>
                <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
                  {quickModels.map((opt) => {
                    const isCurrent =
                      opt.runner === runnerDraft && opt.model === modelDraft;
                    const tier = TIER_META[opt.tier] ?? TIER_META.balanced;
                    return (
                      <button
                        key={`${opt.runner}:${opt.model}`}
                        type="button"
                        onClick={() => void handleSelectQuickModel(opt)}
                        disabled={savingModel || member.status === "killed"}
                        title={`${opt.runner} · ${opt.model}${opt.installed ? " (已安装)" : ""}`}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors disabled:opacity-50"
                        style={{
                          backgroundColor: isCurrent
                            ? "var(--accent-soft)"
                            : "var(--bg-elevated)",
                          borderColor: isCurrent
                            ? "var(--accent)"
                            : "var(--border-subtle)",
                          color: isCurrent
                            ? "var(--accent-text)"
                            : "var(--text-primary)",
                        }}
                      >
                        {opt.installed && (
                          <span
                            className="h-1.5 w-1.5 rounded-full bg-emerald-500"
                            title="已安装"
                          />
                        )}
                        {showAllRunners && (
                          <span
                            className="font-mono text-[10px]"
                            style={{ color: "var(--text-muted)" }}
                          >
                            {opt.runner}:
                          </span>
                        )}
                        <span className="max-w-[120px] truncate font-medium">
                          {opt.label || opt.model}
                        </span>
                        <span
                          className={`rounded px-1 py-0.2 text-[9px] font-semibold ${tier.className}`}
                        >
                          {tier.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="flex items-center gap-1.5">
              <select
                value={runnerDraft}
                onChange={(e) => setRunnerDraft(e.target.value as RunnerKind)}
                className="rounded-md border px-2 py-1 font-mono text-xs outline-none"
                style={{
                  backgroundColor: "var(--bg-input)",
                  borderColor: "var(--border-strong)",
                  color: "var(--text-primary)",
                }}
              >
                {runnerOptions.map((r) => (
                  <option key={r.kind} value={r.kind}>
                    {r.label}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={modelDraft}
                onChange={(e) => setModelDraft(e.target.value)}
                placeholder="自定义 Model ID..."
                className="min-w-0 flex-1 rounded-md border px-2 py-1 font-mono text-xs outline-none"
                style={{
                  backgroundColor: "var(--bg-input)",
                  borderColor: "var(--border-strong)",
                  color: "var(--text-primary)",
                }}
              />
              <button
                type="button"
                onClick={() => void handleSaveModel()}
                disabled={savingModel || member.status === "killed"}
                className="cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium text-white disabled:opacity-50"
                style={{ backgroundColor: "var(--accent)" }}
              >
                {savingModel ? "..." : "保存"}
              </button>
            </div>

            {onSaveModelPreference && (
              <label
                className="flex cursor-pointer items-center gap-1.5 text-[11px]"
                style={{ color: "var(--text-secondary)" }}
              >
                <input
                  type="checkbox"
                  checked={saveAsDefault}
                  onChange={(e) => setSaveAsDefault(e.target.checked)}
                  className="rounded border"
                />
                <span>顺便设为以后默认（持久化偏好）</span>
              </label>
            )}

            {/* 思考深度（Effort）三档分段快捷按钮 */}
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium" style={{ color: "var(--text-muted)" }}>
                思考深度 (Effort)
              </span>
              <div
                className="inline-flex rounded-lg border p-0.5"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                {(
                  [
                    { id: "low", label: "低 · 快" },
                    { id: "medium", label: "中 · 均衡" },
                    { id: "high", label: "高 · 深度" },
                  ] as const
                ).map((item) => {
                  const active = effortDraft === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => void handleSelectEffort(item.id)}
                      disabled={savingModel || member.status === "killed"}
                      className="cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-50"
                      style={{
                        backgroundColor: active ? "var(--accent-soft)" : "transparent",
                        color: active ? "var(--accent-text)" : "var(--text-secondary)",
                      }}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={wakeNote}
                onChange={(e) => setWakeNote(e.target.value)}
                placeholder="可选唤醒附言..."
                className="min-w-0 flex-1 rounded-md border px-2 py-1 text-xs outline-none"
                style={{
                  backgroundColor: "var(--bg-input)",
                  borderColor: "var(--border-strong)",
                  color: "var(--text-primary)",
                }}
              />
              <button
                type="button"
                onClick={() => void handleWake()}
                disabled={waking || member.status === "killed"}
                className="cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium disabled:opacity-50"
                style={{
                  borderColor: "var(--border-strong)",
                  backgroundColor: "var(--bg-elevated)",
                  color: "var(--text-primary)",
                }}
              >
                {waking ? "唤醒中" : "唤醒 Wake"}
              </button>
              {!confirmKill ? (
                <button
                  type="button"
                  onClick={() => setConfirmKill(true)}
                  disabled={member.status === "killed"}
                  className="cursor-pointer rounded-md border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-500 disabled:opacity-40"
                >
                  Kill
                </button>
              ) : (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void handleKill()}
                    disabled={killing}
                    className="cursor-pointer rounded-md bg-rose-600 px-2 py-1 text-xs font-medium text-white"
                  >
                    {killing ? "..." : "确认Kill"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmKill(false)}
                    className="cursor-pointer rounded-md border px-2 py-1 text-xs"
                    style={{ borderColor: "var(--border-strong)" }}
                  >
                    取消
                  </button>
                </div>
              )}
            </div>

            {actionFeedback && (
              <div className="text-[11px]" style={{ color: "var(--accent-text)" }}>
                {actionFeedback}
              </div>
            )}
          </div>
        </div>

        {/* 实时终端日志流 (Live Transcript) */}
        <div className="flex min-h-0 flex-1 flex-col">
          <div
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2"
            style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-subtle)" }}
          >
            <span className="text-[11px] font-semibold uppercase" style={{ color: "var(--text-muted)" }}>
              Live Transcript ({filteredLogs.length})
            </span>

            <div className="flex items-center gap-1">
              {(["all", "stdout", "stderr", "system"] as const).map((stream) => (
                <button
                  key={stream}
                  type="button"
                  onClick={() => setStreamFilter(stream)}
                  className="cursor-pointer rounded px-1.5 py-0.5 font-mono text-[10px]"
                  style={{
                    backgroundColor:
                      streamFilter === stream ? "var(--accent-soft)" : "transparent",
                    color:
                      streamFilter === stream ? "var(--accent-text)" : "var(--text-muted)",
                  }}
                >
                  {stream}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setAutoScroll((v) => !v)}
                className="cursor-pointer rounded px-1.5 py-0.5 text-[10px]"
                style={{
                  backgroundColor: autoScroll ? "var(--accent-soft)" : "transparent",
                  color: autoScroll ? "var(--accent-text)" : "var(--text-muted)",
                }}
              >
                {autoScroll ? "自动滚底" : "已暂停"}
              </button>
              <button
                type="button"
                onClick={() => onClearLogs(member.name)}
                className="cursor-pointer rounded px-1.5 py-0.5 text-[10px]"
                style={{ color: "var(--text-muted)" }}
              >
                清空
              </button>
            </div>
          </div>

          <div
            className="flex-1 space-y-1 overflow-y-auto p-3 font-mono text-[11px] leading-relaxed"
            style={{ backgroundColor: "var(--bg-code)" }}
          >
            {filteredLogs.length === 0 ? (
              <div className="py-6 text-center" style={{ color: "var(--text-muted)" }}>
                暂无终端日志输出。
              </div>
            ) : (
              filteredLogs.map((entry) => (
                <div key={`${entry.id}-${entry.timestamp}`} className="flex items-start gap-2">
                  <span className="shrink-0 text-[10px]" style={{ color: "var(--text-muted)" }}>
                    {new Date(entry.timestamp).toLocaleTimeString("zh-CN", { hour12: false })}
                  </span>
                  <span className={`shrink-0 text-[10px] uppercase ${LOG_STREAM_COLOR[entry.stream]}`}>
                    [{entry.stream}]
                  </span>
                  <span className="whitespace-pre-wrap break-all" style={{ color: "var(--text-primary)" }}>
                    {entry.text}
                  </span>
                </div>
              ))
            )}
            <div ref={logEndRef} />
          </div>
        </div>
      </div>
    </aside>
  );
};
