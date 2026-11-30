import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  LiveLogEntry,
  RunnerKind,
  SSEEventPayload,
  SwarmOverallStatus,
} from "../shared/types";
import {
  getInitialQueryParams,
  SwarmApiClient,
  syncSwarmQueryParam,
  type DiscoveredModelOption,
  type EffortLevel,
  type MemberRecordView,
  type RunnerOption,
  type SpeedMode,
  type SSEConnectionState,
  type SwarmListItem,
  type SwarmSessionView,
  type SwarmSnapshotView,
} from "./api";
import { BoardTab } from "./components/BoardTab";
import { ChangesTab } from "./components/ChangesTab";
import { InspectorDrawer } from "./components/InspectorDrawer";
import { OverviewTab } from "./components/OverviewTab";

type ActiveTab = "overview" | "board" | "members" | "changes";
type ThemeMode = "light" | "dark";

const OVERALL_STATUS_MAP: Record<
  SwarmOverallStatus,
  { label: string; className: string }
> = {
  running: { label: "运行中", className: "bg-emerald-500/15 text-emerald-500" },
  idle: { label: "空闲中", className: "bg-amber-500/15 text-amber-500" },
  stalled: { label: "已停滞", className: "bg-rose-500/15 text-rose-500" },
  done: { label: "已完成", className: "bg-sky-500/15 text-sky-500" },
};

const SPEED_MODE_MAP: Record<SpeedMode, { label: string; className: string }> = {
  fast: { label: "极速 · fast", className: "bg-emerald-500/15 text-emerald-500" },
  balanced: { label: "均衡 · balanced", className: "bg-sky-500/15 text-sky-500" },
  deep: { label: "深度 · deep", className: "bg-violet-500/15 text-violet-400" },
};

const EFFORT_BADGE: Record<EffortLevel, string> = {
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

const SSE_STATE_MAP: Record<SSEConnectionState, { label: string; dot: string }> = {
  connected: { label: "SSE 已连接", dot: "bg-emerald-500" },
  connecting: { label: "SSE 连接中", dot: "bg-amber-500 animate-pulse" },
  reconnecting: { label: "SSE 重连中", dot: "bg-amber-500 animate-pulse" },
  disconnected: { label: "SSE 已断开", dot: "bg-rose-500" },
};

function formatElapsed(createdAt?: string, nowMs = Date.now()): string {
  if (!createdAt) return "00:00:00";
  const start = new Date(createdAt).getTime();
  if (Number.isNaN(start)) return "00:00:00";
  const diffSec = Math.max(0, Math.floor((nowMs - start) / 1000));
  const h = String(Math.floor(diffSec / 3600)).padStart(2, "0");
  const m = String(Math.floor((diffSec % 3600) / 60)).padStart(2, "0");
  const s = String(diffSec % 60).padStart(2, "0");
  return `${h}:${m}:${s}`;
}

function getInitialTheme(): ThemeMode {
  const saved = window.localStorage.getItem("swarmdeck-theme");
  if (saved === "light" || saved === "dark") return saved;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export const App: React.FC = () => {
  const initialQuery = useMemo(() => getInitialQueryParams(), []);
  const api = useMemo(() => new SwarmApiClient(initialQuery.token), [initialQuery.token]);

  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [swarms, setSwarms] = useState<SwarmListItem[]>([]);
  const [activeSwarmId, setActiveSwarmId] = useState<string>(initialQuery.swarmId);
  const [snapshot, setSnapshot] = useState<SwarmSnapshotView | null>(null);
  const [runners, setRunners] = useState<RunnerOption[]>([]);
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredModelOption[]>([]);
  const [logsByMember, setLogsByMember] = useState<Record<string, LiveLogEntry[]>>({});

  const [activeTab, setActiveTab] = useState<ActiveTab>("overview");
  const [selectedChannel, setSelectedChannel] = useState<string>("all");
  const [inspectedMemberName, setInspectedMemberName] = useState<string | null>(null);

  const [sseState, setSseState] = useState<SSEConnectionState>("disconnected");
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // 同步主题到 html[data-theme]
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    window.localStorage.setItem("swarmdeck-theme", theme);
  }, [theme]);

  // 已用时长每秒刷新
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // 初始化加载 Swarm 列表与 Runners
  useEffect(() => {
    let cancelled = false;

    const bootstrap = async () => {
      setLoading(true);
      setErrorMsg(null);
      try {
        const [swarmList, runnerList] = await Promise.all([
          api.listSwarms(),
          api.getRunners().catch(() => [] as RunnerOption[]),
        ]);
        if (cancelled) return;

        setSwarms(swarmList);
        setRunners(runnerList);

        let targetId = initialQuery.swarmId;
        if (!targetId && swarmList.length > 0) {
          targetId = swarmList[0].id;
        }
        if (targetId) {
          setActiveSwarmId(targetId);
          syncSwarmQueryParam(targetId);
        } else {
          setLoading(false);
        }
      } catch (err) {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : "加载 Swarm 列表失败");
        setLoading(false);
      }
    };

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [api, initialQuery.swarmId]);

  // 处理 SSE 增量事件
  const handleSSEEvent = useCallback((event: SSEEventPayload) => {
    if (event.type === "snapshot") {
      setSnapshot(event.data);
      return;
    }

    if (event.type === "log") {
      const entry = event.data;
      setLogsByMember((prev) => {
        const existing = prev[entry.member] ?? [];
        if (existing.some((item) => item.id === entry.id && item.timestamp === entry.timestamp)) {
          return prev;
        }
        const nextList = [...existing, entry];
        if (nextList.length > 1000) {
          nextList.splice(0, nextList.length - 1000);
        }
        return { ...prev, [entry.member]: nextList };
      });
      return;
    }

    setSnapshot((prev) => {
      if (!prev || prev.swarm.id !== event.swarmId) return prev;
      const swarm = prev.swarm;

      switch (event.type) {
        case "message": {
          if (swarm.messages.some((m) => m.seq === event.data.seq)) return prev;
          return {
            ...prev,
            swarm: {
              ...swarm,
              messages: [...swarm.messages, event.data],
              nextSeq: Math.max(swarm.nextSeq, event.data.seq + 1),
            },
          };
        }
        case "member": {
          return {
            ...prev,
            swarm: {
              ...swarm,
              members: {
                ...swarm.members,
                [event.data.name]: event.data,
              },
            },
          };
        }
        case "overview": {
          return {
            ...prev,
            swarm: {
              ...swarm,
              overview: event.data,
            },
          };
        }
        case "channel": {
          return {
            ...prev,
            swarm: {
              ...swarm,
              channels: {
                ...swarm.channels,
                [event.data.name]: event.data,
              },
            },
          };
        }
        case "attachment": {
          if (swarm.attachments.some((a) => a.id === event.data.id)) return prev;
          return {
            ...prev,
            swarm: {
              ...swarm,
              attachments: [...swarm.attachments, event.data],
            },
          };
        }
        case "diffs": {
          return {
            ...prev,
            swarm: {
              ...swarm,
              diffs: event.data.diffs,
              conflicts: event.data.conflicts,
            },
          };
        }
        case "status": {
          return {
            ...prev,
            swarm: {
              ...swarm,
              status: event.data.status,
              title: event.data.title,
            },
          };
        }
        default:
          return prev;
      }
    });
  }, []);

  // 选中 Swarm 后拉取 Snapshot 并建立 SSE 订阅
  useEffect(() => {
    if (!activeSwarmId) return;
    let cancelled = false;

    setLoading(true);
    setErrorMsg(null);
    setInspectedMemberName(null);
    setSelectedChannel("all");

    api
      .getSwarm(activeSwarmId)
      .then((snap) => {
        if (cancelled) return;
        setSnapshot(snap as SwarmSnapshotView);
        setLoading(false);
        void api
          .discoverModels(snap.swarm.repoRoot)
          .then((res) => {
            if (!cancelled) setDiscoveredModels(res.options);
          })
          .catch(() => {
            if (!cancelled) setDiscoveredModels([]);
          });
      })
      .catch((err) => {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : "加载 Swarm 详情失败");
        setLoading(false);
      });

    const unsubscribe = api.subscribeEvents(activeSwarmId, {
      onEvent: handleSSEEvent,
      onStateChange: setSseState,
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [activeSwarmId, api, handleSSEEvent]);

  const handleSwitchSwarm = (nextId: string) => {
    setActiveSwarmId(nextId);
    syncSwarmQueryParam(nextId);
  };

  const handleLoadLogs = useCallback(
    async (memberName: string) => {
      if (!activeSwarmId) return;
      const logs = await api.getMemberLogs(activeSwarmId, memberName);
      setLogsByMember((prev) => ({ ...prev, [memberName]: logs }));
    },
    [activeSwarmId, api],
  );

  const handleClearLogs = useCallback((memberName: string) => {
    setLogsByMember((prev) => ({ ...prev, [memberName]: [] }));
  }, []);

  const swarm = snapshot?.swarm ?? null;
  const members = useMemo(
    () => (swarm ? Object.values(swarm.members) : []),
    [swarm],
  );
  const channels = useMemo(
    () => (swarm ? Object.values(swarm.channels) : []),
    [swarm],
  );
  const inspectedMember =
    swarm && inspectedMemberName ? swarm.members[inspectedMemberName] ?? null : null;

  const renderChannelsAndMembers = () => {
    if (!swarm) return null;
    return (
      <div className="space-y-5 p-3">
        {/* 频道列表 */}
        <div>
          <div
            className="mb-2 px-1 text-[11px] font-semibold tracking-wider uppercase"
            style={{ color: "var(--text-muted)" }}
          >
            Channels ({channels.length})
          </div>
          <div className="space-y-0.5">
            <button
              type="button"
              onClick={() => {
                setSelectedChannel("all");
                setActiveTab("board");
              }}
              className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-xs transition-colors"
              style={{
                backgroundColor:
                  selectedChannel === "all" && activeTab === "board"
                    ? "var(--accent-soft)"
                    : "transparent",
                color:
                  selectedChannel === "all" && activeTab === "board"
                    ? "var(--accent-text)"
                    : "var(--text-secondary)",
              }}
            >
              <span>全部频道</span>
              <span className="font-mono text-[10px]">{swarm.messages.length}</span>
            </button>
            {channels.map((ch) => {
              const count = swarm.messages.filter((m) => m.channel === ch.name).length;
              const isActive = selectedChannel === ch.name && activeTab === "board";
              return (
                <button
                  key={ch.name}
                  type="button"
                  onClick={() => {
                    setSelectedChannel(ch.name);
                    setActiveTab("board");
                  }}
                  className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 font-mono text-xs transition-colors"
                  style={{
                    backgroundColor: isActive ? "var(--accent-soft)" : "transparent",
                    color: isActive ? "var(--accent-text)" : "var(--text-secondary)",
                  }}
                >
                  <span className="truncate">#{ch.name}</span>
                  <span className="text-[10px] opacity-75">{count}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 成员列表 */}
        <div>
          <div
            className="mb-2 px-1 text-[11px] font-semibold tracking-wider uppercase"
            style={{ color: "var(--text-muted)" }}
          >
            Members ({members.length})
          </div>
          <div className="space-y-1">
            {members.map((rawMember) => {
              const m = rawMember as MemberRecordView;
              const selected = inspectedMemberName === m.name;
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
              return (
                <button
                  key={m.name}
                  type="button"
                  onClick={() => setInspectedMemberName(m.name)}
                  className="flex w-full cursor-pointer flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors"
                  style={{
                    backgroundColor: selected ? "var(--accent-soft)" : "var(--bg-elevated)",
                    borderColor: selected
                      ? "var(--accent)"
                      : isSlowThinking
                        ? "rgba(245, 158, 11, 0.45)"
                        : "transparent",
                  }}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className={`h-2 w-2 shrink-0 rounded-full dot-${m.status}`} />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-mono text-xs font-semibold">
                            @{m.name}
                          </span>
                          {m.effort && (
                            <span
                              className="shrink-0 rounded px-1 py-0.2 text-[9px]"
                              style={{
                                backgroundColor: "var(--bg-code)",
                                color: "var(--text-secondary)",
                              }}
                            >
                              {EFFORT_BADGE[m.effort]}
                            </span>
                          )}
                        </div>
                        <div
                          className="truncate font-mono text-[10px]"
                          style={{ color: "var(--text-muted)" }}
                        >
                          {m.runner}
                          {m.model ? ` · ${m.model}` : ""}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {isSlowThinking && (
                        <span className="rounded bg-amber-500/15 px-1 py-0.5 text-[9px] font-semibold text-amber-500">
                          思考较久
                        </span>
                      )}
                      {stopwatch && (
                        <span className="rounded bg-emerald-500/15 px-1 py-0.5 font-mono text-[10px] font-semibold text-emerald-500">
                          {stopwatch}
                        </span>
                      )}
                      {m.done && (
                        <span className="rounded bg-emerald-500/15 px-1 py-0.5 font-mono text-[10px] text-emerald-500">
                          done
                        </span>
                      )}
                    </div>
                  </div>
                  {m.lastLogPreview && (
                    <div
                      className="w-full truncate font-mono text-[10px]"
                      style={{ color: "var(--text-muted)" }}
                      title={m.lastLogPreview}
                    >
                      &gt; {m.lastLogPreview}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    );
  };

  const overallBadge = swarm ? OVERALL_STATUS_MAP[swarm.status] : null;
  const speedMode = (swarm as SwarmSessionView | null)?.speedMode;
  const speedBadge = speedMode ? SPEED_MODE_MAP[speedMode] : null;
  const sseInfo = SSE_STATE_MAP[sseState];

  return (
    <div
      className="flex h-screen flex-col overflow-hidden"
      style={{ backgroundColor: "var(--bg-app)", color: "var(--text-primary)" }}
    >
      {/* 顶栏 */}
      <header
        className="flex h-12 shrink-0 items-center justify-between gap-2 border-b px-3 md:px-4"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          {/* SwarmDeck Logo */}
          <div className="flex shrink-0 items-center gap-1.5">
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
              style={{ color: "var(--accent)" }}
            >
              <rect
                x="3"
                y="3"
                width="8"
                height="8"
                rx="2"
                stroke="currentColor"
                strokeWidth="2"
              />
              <rect
                x="13"
                y="3"
                width="8"
                height="8"
                rx="2"
                fill="currentColor"
                fillOpacity="0.25"
                stroke="currentColor"
                strokeWidth="2"
              />
              <rect
                x="3"
                y="13"
                width="8"
                height="8"
                rx="2"
                fill="currentColor"
                fillOpacity="0.25"
                stroke="currentColor"
                strokeWidth="2"
              />
              <rect
                x="13"
                y="13"
                width="8"
                height="8"
                rx="2"
                stroke="currentColor"
                strokeWidth="2"
              />
            </svg>
            <span className="hidden text-sm font-bold tracking-tight sm:inline">SwarmDeck</span>
          </div>

          {/* Swarm 切换下拉 */}
          <select
            value={activeSwarmId}
            onChange={(e) => handleSwitchSwarm(e.target.value)}
            className="max-w-[160px] truncate rounded-md border px-2 py-1 text-xs font-medium outline-none sm:max-w-[240px]"
            style={{
              backgroundColor: "var(--bg-input)",
              borderColor: "var(--border-strong)",
              color: "var(--text-primary)",
            }}
          >
            {swarms.length === 0 ? (
              <option value="">暂无 Swarm 会话</option>
            ) : (
              swarms.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title || item.id}
                </option>
              ))
            )}
          </select>

          {overallBadge && (
            <span
              className={`hidden rounded-full px-2 py-0.5 text-[11px] font-semibold sm:inline-block ${overallBadge.className}`}
            >
              {overallBadge.label}
            </span>
          )}

          {speedBadge && (
            <span
              className={`hidden rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold md:inline-block ${speedBadge.className}`}
              title="集群速度模式"
            >
              {speedBadge.label}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          {/* 已用时长 */}
          {swarm && (
            <span
              className="hidden font-mono text-xs md:inline"
              style={{ color: "var(--text-secondary)" }}
              title="已用时长"
            >
              {formatElapsed(swarm.createdAt, nowMs)}
            </span>
          )}

          {/* SSE 连接状态点 */}
          <div
            className="flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px]"
            style={{ borderColor: "var(--border-subtle)", color: "var(--text-secondary)" }}
            title={sseInfo.label}
          >
            <span className={`h-2 w-2 rounded-full ${sseInfo.dot}`} />
            <span className="hidden sm:inline">{sseInfo.label}</span>
          </div>

          {/* 暗/亮主题切换 */}
          <button
            type="button"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            className="cursor-pointer rounded-md border px-2 py-1 text-xs transition-colors"
            style={{
              borderColor: "var(--border-strong)",
              backgroundColor: "var(--bg-elevated)",
              color: "var(--text-secondary)",
            }}
            title="切换亮色 / 暗色主题"
          >
            {theme === "dark" ? "亮色" : "暗色"}
          </button>
        </div>
      </header>

      {/* 主体区域 */}
      {loading && !swarm ? (
        <div className="flex flex-1 items-center justify-center text-xs" style={{ color: "var(--text-muted)" }}>
          正在连接 SwarmDeck 守护进程...
        </div>
      ) : errorMsg && !swarm ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <div className="text-sm font-semibold text-rose-500">加载失败</div>
          <div className="text-xs" style={{ color: "var(--text-secondary)" }}>
            {errorMsg}
          </div>
        </div>
      ) : !swarm ? (
        <div className="flex flex-1 items-center justify-center p-6 text-xs" style={{ color: "var(--text-muted)" }}>
          暂无活跃的 Swarm 会话，请先通过 CLI 或 Skill 启动一个 Swarm。
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* 宽屏左侧栏 (>=1024px) */}
          <aside
            className="hidden w-[250px] shrink-0 overflow-y-auto border-r lg:block"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            {renderChannelsAndMembers()}
          </aside>

          {/* 中间主工作区 */}
          <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {/* Tab 导航栏：宽屏 3 个 Tab，窄屏 (<1024px) 4 个紧凑 Tab */}
            <nav
              className="flex shrink-0 items-center gap-1 border-b px-3 py-1.5"
              style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
            >
              {(
                [
                  { id: "overview", label: "概览", mobileOnly: false },
                  { id: "board", label: `消息板 (${swarm.messages.length})`, mobileOnly: false },
                  { id: "members", label: `成员 (${members.length})`, mobileOnly: true },
                  {
                    id: "changes",
                    label:
                      swarm.conflicts.length > 0
                        ? `改动 (${swarm.conflicts.length}冲突)`
                        : "改动",
                    mobileOnly: false,
                  },
                ] as const
              ).map((tab) => {
                const effectiveTab =
                  activeTab === "members" ? "members" : activeTab;
                const isActive = effectiveTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    className={`cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                      tab.mobileOnly ? "lg:hidden" : ""
                    }`}
                    style={{
                      backgroundColor: isActive ? "var(--accent-soft)" : "transparent",
                      color: isActive ? "var(--accent-text)" : "var(--text-secondary)",
                    }}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </nav>

            {/* Tab 内容区 */}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {activeTab === "overview" && (
                <OverviewTab
                  swarm={swarm}
                  modelNotice={snapshot?.modelNotice}
                  nowMs={nowMs}
                  getAttachmentUrl={(attId) => api.getAttachmentUrl(swarm.id, attId)}
                  onSaveOverview={(payload) => api.updateOverview(swarm.id, payload).then(() => undefined)}
                  onSelectMember={(name) => setInspectedMemberName(name)}
                  onJumpToChanges={() => setActiveTab("changes")}
                />
              )}

              {activeTab === "board" && (
                <BoardTab
                  swarm={swarm}
                  selectedChannel={selectedChannel}
                  onSelectChannel={setSelectedChannel}
                  onSendMessage={(payload) =>
                    api.postMessage(swarm.id, payload).then(() => undefined)
                  }
                />
              )}

              {activeTab === "members" && (
                <div className="lg:hidden">{renderChannelsAndMembers()}</div>
              )}

              {activeTab === "changes" && (
                <ChangesTab
                  swarm={swarm}
                  onRefreshDiffs={async () => {
                    const res = await api.refreshDiffs(swarm.id);
                    setSnapshot((prev) =>
                      prev
                        ? {
                            ...prev,
                            swarm: {
                              ...prev.swarm,
                              diffs: res.diffs,
                              conflicts: res.conflicts,
                            },
                          }
                        : prev,
                    );
                  }}
                  onLoadPatch={(name) => api.getMemberPatch(swarm.id, name)}
                  onMergeBranch={(name) => api.mergeMemberBranch(swarm.id, name)}
                />
              )}
            </div>
          </main>

          {/* 右侧 Inspector 抽屉（宽屏侧栏 / 窄屏全屏） */}
          <InspectorDrawer
            member={inspectedMember}
            logs={inspectedMember ? logsByMember[inspectedMember.name] ?? [] : []}
            runners={runners}
            discoveredModels={discoveredModels}
            onClose={() => setInspectedMemberName(null)}
            onLoadLogs={handleLoadLogs}
            onClearLogs={handleClearLogs}
            onUpdateModel={(
              name,
              payload: { model?: string; runner?: RunnerKind; effort?: EffortLevel },
            ) => api.updateMemberModel(swarm.id, name, payload).then(() => undefined)}
            onSaveModelPreference={(payload) =>
              api.setModelPreference(payload).then(() => undefined)
            }
            onWakeMember={(name, note) =>
              api.wakeMember(swarm.id, name, note).then(() => undefined)
            }
            onKillMember={(name) => api.killMember(swarm.id, name).then(() => undefined)}
          />
        </div>
      )}
    </div>
  );
};
