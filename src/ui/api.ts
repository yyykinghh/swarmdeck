import type {
  FileConflict,
  LiveLogEntry,
  MemberDiffSummary,
  MemberRecord,
  RunnerKind,
  SSEEventPayload,
  SwarmOverallStatus,
  SwarmSession,
  SwarmSnapshot,
} from "../shared/types";

export type EffortLevel = "low" | "medium" | "high";
export type SpeedMode = "fast" | "balanced" | "deep";

export type MemberRecordView = MemberRecord & {
  effort?: EffortLevel;
  turnStartedAt?: string;
  lastLogAt?: string;
  lastLogPreview?: string;
};

export type SwarmSessionView = SwarmSession & {
  speedMode?: SpeedMode;
  turnTimeoutSec?: number;
  repoSnapshot?: string;
};

export interface SwarmListItem {
  id: string;
  title: string;
  status: SwarmOverallStatus;
  repoRoot?: string;
  createdAt?: string;
  updatedAt?: string;
  memberCount?: number;
}

export interface RunnerOption {
  kind: RunnerKind;
  label: string;
  available: boolean;
}

export type ModelTier = "cheap" | "balanced" | "strong";

export interface DiscoveredModelOption {
  runner: RunnerKind;
  model: string;
  label: string;
  tier: ModelTier;
  aliases?: string[];
  source?: string;
  installed?: boolean;
}

export interface ModelNotice {
  runner: RunnerKind;
  model: string;
  label: string;
  isDefaultCheap: boolean;
  reminder?: string;
}

export interface ModelDiscoverResponse {
  options: DiscoveredModelOption[];
  config?: Record<string, unknown>;
  autoCheap?: DiscoveredModelOption | null;
}

export interface ModelPreferencePayload {
  query?: string;
  runner?: RunnerKind;
  model?: string;
  role?: string;
  scope?: string;
}

export type SwarmSnapshotView = SwarmSnapshot & {
  modelNotice?: ModelNotice;
};

export type SSEConnectionState = "connecting" | "connected" | "reconnecting" | "disconnected";

/** 从当前 URL query 读取初始 swarm 与 token */
export function getInitialQueryParams(): { swarmId: string; token: string } {
  const params = new URLSearchParams(window.location.search);
  return {
    swarmId: params.get("swarm") ?? "",
    token: params.get("token") ?? "",
  };
}

/** 同步更新浏览器 URL 中的 swarm 参数（保留 token） */
export function syncSwarmQueryParam(swarmId: string): void {
  const url = new URL(window.location.href);
  if (swarmId) {
    url.searchParams.set("swarm", swarmId);
  } else {
    url.searchParams.delete("swarm");
  }
  window.history.replaceState({}, "", url.toString());
}

export class SwarmApiClient {
  private token: string;

  constructor(token: string) {
    this.token = token;
  }

  setToken(token: string): void {
    this.token = token;
  }

  getToken(): string {
    return this.token;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers);
    if (this.token) {
      headers.set("x-swarmdeck-token", this.token);
    }
    if (init?.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    const res = await fetch(path, {
      ...init,
      headers,
    });

    if (!res.ok) {
      let detail = `${res.status} ${res.statusText}`;
      try {
        const body = (await res.json()) as { error?: string; message?: string };
        if (body.error || body.message) {
          detail = body.error || body.message || detail;
        }
      } catch {
        // 忽略非 JSON 错误体
      }
      throw new Error(detail);
    }

    return (await res.json()) as T;
  }

  async listSwarms(): Promise<SwarmListItem[]> {
    const data = await this.request<{ swarms: SwarmListItem[] }>("/api/swarms");
    return Array.isArray(data.swarms) ? data.swarms : [];
  }

  async getSwarm(swarmId: string): Promise<SwarmSnapshot> {
    return this.request<SwarmSnapshot>(`/api/swarms/${encodeURIComponent(swarmId)}`);
  }

  async getRunners(): Promise<RunnerOption[]> {
    const data = await this.request<{
      runners: Array<RunnerKind | { kind: RunnerKind; label?: string; available?: boolean }>;
    }>("/api/runners");

    if (!Array.isArray(data.runners)) return [];
    return data.runners.map((item) => {
      if (typeof item === "string") {
        return { kind: item, label: item, available: true };
      }
      return {
        kind: item.kind,
        label: item.label ?? item.kind,
        available: item.available ?? true,
      };
    });
  }

  async postMessage(
    swarmId: string,
    payload: { channel: string; text: string },
  ): Promise<unknown> {
    return this.request(`/api/swarms/${encodeURIComponent(swarmId)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        sender: "human",
        channel: payload.channel,
        text: payload.text,
      }),
    });
  }

  async updateOverview(
    swarmId: string,
    payload: { goal?: string; summary?: string },
  ): Promise<unknown> {
    return this.request(`/api/swarms/${encodeURIComponent(swarmId)}/overview`, {
      method: "POST",
      body: JSON.stringify({
        ...payload,
        updatedBy: "human",
      }),
    });
  }

  async killMember(swarmId: string, name: string): Promise<unknown> {
    return this.request(
      `/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/kill`,
      {
        method: "POST",
        body: JSON.stringify({ actor: "human" }),
      },
    );
  }

  async updateMemberModel(
    swarmId: string,
    name: string,
    payload: { model?: string; runner?: RunnerKind; effort?: EffortLevel },
  ): Promise<unknown> {
    return this.request(
      `/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/model`,
      {
        method: "POST",
        body: JSON.stringify({
          ...payload,
          actor: "human",
        }),
      },
    );
  }

  async wakeMember(swarmId: string, name: string, note?: string): Promise<unknown> {
    return this.request(
      `/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/wake`,
      {
        method: "POST",
        body: JSON.stringify(note ? { note } : {}),
      },
    );
  }

  async getMemberLogs(swarmId: string, name: string): Promise<LiveLogEntry[]> {
    const data = await this.request<{ logs: LiveLogEntry[] }>(
      `/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/logs`,
    );
    return Array.isArray(data.logs) ? data.logs : [];
  }

  async getMemberPatch(swarmId: string, name: string): Promise<string> {
    const data = await this.request<{ patch: string }>(
      `/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/patch`,
    );
    return typeof data.patch === "string" ? data.patch : "";
  }

  async mergeMemberBranch(
    swarmId: string,
    name: string,
  ): Promise<{ ok: boolean; output: string }> {
    return this.request<{ ok: boolean; output: string }>(
      `/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/merge`,
      {
        method: "POST",
        body: JSON.stringify({ actor: "human" }),
      },
    );
  }

  async refreshDiffs(
    swarmId: string,
  ): Promise<{ diffs: Record<string, MemberDiffSummary>; conflicts: FileConflict[] }> {
    return this.request<{
      diffs: Record<string, MemberDiffSummary>;
      conflicts: FileConflict[];
    }>(`/api/swarms/${encodeURIComponent(swarmId)}/diffs/refresh`, {
      method: "POST",
    });
  }

  async discoverModels(repoRoot?: string): Promise<ModelDiscoverResponse> {
    const query = repoRoot ? `?repoRoot=${encodeURIComponent(repoRoot)}` : "";
    const data = await this.request<ModelDiscoverResponse>(`/api/models/discover${query}`);
    return {
      options: Array.isArray(data.options) ? data.options : [],
      config: data.config,
      autoCheap: data.autoCheap,
    };
  }

  async setModelPreference(
    payload: ModelPreferencePayload,
  ): Promise<{ resolution?: unknown; config?: Record<string, unknown> }> {
    return this.request<{ resolution?: unknown; config?: Record<string, unknown> }>(
      "/api/models/preference",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
  }

  getAttachmentUrl(swarmId: string, attId: string): string {
    const base = `/api/swarms/${encodeURIComponent(swarmId)}/attachments/${encodeURIComponent(attId)}`;
    if (!this.token) return base;
    return `${base}?token=${encodeURIComponent(this.token)}`;
  }

  /**
   * 订阅 Swarm SSE 实时事件流，内置指数退避自动重连
   */
  subscribeEvents(
    swarmId: string,
    handlers: {
      onEvent: (event: SSEEventPayload) => void;
      onStateChange?: (state: SSEConnectionState) => void;
    },
  ): () => void {
    let closed = false;
    let source: EventSource | null = null;
    let retryTimer: number | null = null;
    let attempt = 0;

    const eventTypes: Array<SSEEventPayload["type"]> = [
      "snapshot",
      "member",
      "overview",
      "channel",
      "attachment",
      "log",
      "diffs",
      "status",
    ];

    const handleRawData = (raw: string) => {
      try {
        const parsed = JSON.parse(raw) as SSEEventPayload;
        if (parsed && typeof parsed === "object" && "type" in parsed) {
          handlers.onEvent(parsed);
        }
      } catch {
        // 忽略心跳或非 JSON 数据帧
      }
    };

    const connect = () => {
      if (closed) return;
      handlers.onStateChange?.(attempt === 0 ? "connecting" : "reconnecting");

      const params = new URLSearchParams({ swarm: swarmId });
      if (this.token) {
        params.set("token", this.token);
      }

      source = new EventSource(`/api/events?${params.toString()}`);

      source.onopen = () => {
        attempt = 0;
        handlers.onStateChange?.("connected");
      };

      source.onmessage = (ev: MessageEvent<string>) => {
        handleRawData(ev.data);
      };

      for (const evtType of eventTypes) {
        source.addEventListener(evtType, (ev) => {
          const msgEv = ev as MessageEvent<string>;
          handleRawData(msgEv.data);
        });
      }

      source.onerror = () => {
        if (source) {
          source.close();
          source = null;
        }
        if (closed) return;
        attempt += 1;
        handlers.onStateChange?.("reconnecting");
        const delayMs = Math.min(1000 * 2 ** Math.min(attempt - 1, 4), 15000);
        retryTimer = window.setTimeout(connect, delayMs);
      };
    };

    connect();

    return () => {
      closed = true;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
      if (source) {
        source.close();
        source = null;
      }
      handlers.onStateChange?.("disconnected");
    };
  }
}
