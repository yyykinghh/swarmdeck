import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { EffortLevel, SpeedMode, SSEEventPayload } from "../shared/types.js";
import type { AddMembersInput, SwarmEngine } from "./engine.js";
import {
  discoverModels,
  resetPreference,
  resolveModel,
  savePreference,
} from "./model-catalog.js";
import { detectAllRunners } from "./runners/index.js";

const MAX_BODY_BYTES = 25 * 1024 * 1024;
const SSE_HEARTBEAT_MS = 15_000;

export interface DaemonServerOptions {
  engine: SwarmEngine;
  token: string;
  onShutdownRequested: () => void;
}

export interface DaemonServerHandle {
  server: http.Server;
  getPort: () => number;
  getActiveConnectionsCount: () => number;
  getLastActivityAt: () => number;
  closeAllSse: () => void;
}

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readJsonBody<T = Record<string, unknown>>(req: http.IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({} as T);
        return;
      }
      try {
        resolve(JSON.parse(raw) as T);
      } catch {
        reject(new Error("无效的 JSON 请求体"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

function resolveDashboardHtml(): string | null {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(thisDir, "index.html"),
    path.resolve(thisDir, "../../dist/index.html"),
    path.resolve(process.cwd(), "dist/index.html"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, "utf8");
    }
  }
  return null;
}

function fallbackHtmlPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>SwarmDeck Daemon</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { max-width: 560px; padding: 28px; border-radius: 12px; background: #1e293b; border: 1px solid #334155; }
    code { background: #0f172a; padding: 2px 6px; border-radius: 4px; color: #38bdf8; }
  </style>
</head>
<body>
  <div class="card">
    <h2>SwarmDeck 守护进程运行中</h2>
    <p>未找到前端构建产物 <code>dist/index.html</code>。</p>
    <p>请运行 <code>npm run build:ui</code> 构建看板界面，或使用 CLI / REST API 进行交互。</p>
  </div>
</body>
</html>`;
}

export function createDaemonServer(opts: DaemonServerOptions): DaemonServerHandle {
  const startedAtMs = Date.now();
  let lastActivityAt = Date.now();
  let inFlightRequests = 0;
  const sseClients = new Set<http.ServerResponse>();

  const server = http.createServer(async (req, res) => {
    lastActivityAt = Date.now();
    inFlightRequests += 1;
    let isSse = false;

    const cleanupRequest = () => {
      if (!isSse) {
        inFlightRequests = Math.max(0, inFlightRequests - 1);
      }
      lastActivityAt = Date.now();
    };
    res.on("close", cleanupRequest);

    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const method = (req.method || "GET").toUpperCase();
      const pathname = url.pathname;

      // 根路径返回看板 HTML
      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const html = resolveDashboardHtml() ?? fallbackHtmlPage();
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      // 所有 /api/* 接口统一鉴权
      if (pathname.startsWith("/api/")) {
        const headerToken = req.headers["x-swarmdeck-token"];
        const provided =
          (typeof headerToken === "string" ? headerToken : "") ||
          url.searchParams.get("token") ||
          "";
        if (!provided || !safeTokenEqual(provided, opts.token)) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
      } else {
        sendJson(res, 404, { error: "Not Found" });
        return;
      }

      // GET /api/health
      if (method === "GET" && pathname === "/api/health") {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          port,
          uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
        });
        return;
      }

      // GET /api/runners
      if (method === "GET" && pathname === "/api/runners") {
        const runners = await detectAllRunners();
        sendJson(res, 200, { runners });
        return;
      }

      // POST /api/shutdown
      if (method === "POST" && pathname === "/api/shutdown") {
        sendJson(res, 200, { ok: true });
        setTimeout(() => opts.onShutdownRequested(), 50);
        return;
      }

      // GET /api/events?swarm=<id>&token=<token>
      if (method === "GET" && pathname === "/api/events") {
        isSse = true;
        inFlightRequests = Math.max(0, inFlightRequests - 1);
        const swarmId = url.searchParams.get("swarm") || "";

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        });

        const sendEvent = (payload: SSEEventPayload) => {
          if (res.writableEnded) return;
          res.write(`event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`);
        };

        if (swarmId) {
          try {
            const snapshot = opts.engine.getSnapshot(swarmId);
            sendEvent({ type: "snapshot", data: snapshot });
          } catch {
            // 若 swarmId 不存在则跳过初始快照
          }
        }

        const listener = (payload: SSEEventPayload) => {
          if (swarmId && payload.type !== "snapshot" && payload.swarmId !== swarmId) {
            return;
          }
          sendEvent(payload);
        };

        opts.engine.on("sse", listener);
        sseClients.add(res);

        const heartbeat = setInterval(() => {
          if (!res.writableEnded) {
            res.write(": heartbeat\n\n");
          }
        }, SSE_HEARTBEAT_MS);

        req.on("close", () => {
          clearInterval(heartbeat);
          opts.engine.off("sse", listener);
          sseClients.delete(res);
          lastActivityAt = Date.now();
        });
        return;
      }

      // GET /api/models/discover?repoRoot=
      if (method === "GET" && pathname === "/api/models/discover") {
        const repoRoot = url.searchParams.get("repoRoot") || undefined;
        const result = await discoverModels(repoRoot);
        sendJson(res, 200, result);
        return;
      }

      // POST /api/models/resolve
      if (method === "POST" && pathname === "/api/models/resolve") {
        const body = await readJsonBody<{
          repoRoot?: string;
          query?: string;
          runner?: AddMembersInput["runner"];
          model?: string;
          role?: string;
        }>(req);
        const resolution = await resolveModel(body);
        sendJson(res, 200, resolution);
        return;
      }

      // POST /api/models/preference
      if (method === "POST" && pathname === "/api/models/preference") {
        const body = await readJsonBody<{
          repoRoot?: string;
          query?: string;
          runner?: AddMembersInput["runner"];
          model?: string;
          role?: string;
          scope?: "global" | "project";
        }>(req);
        const resolution = await resolveModel({
          repoRoot: body.repoRoot,
          query: body.query,
          runner: body.runner,
          model: body.model,
        });
        const config = savePreference({
          repoRoot: body.repoRoot,
          scope: body.scope || "global",
          role: body.role || "default",
          entry: {
            runner: resolution.runner,
            model: resolution.model,
            label: resolution.label,
            tier: resolution.tier,
            query: body.query,
            updatedAt: new Date().toISOString(),
          },
        });
        sendJson(res, 200, { resolution, config });
        return;
      }

      // DELETE /api/models/preference?repoRoot=&role=&scope=
      if (method === "DELETE" && pathname === "/api/models/preference") {
        const repoRoot = url.searchParams.get("repoRoot") || undefined;
        const role = url.searchParams.get("role") || undefined;
        const scopeRaw = url.searchParams.get("scope");
        const scope = scopeRaw === "project" || scopeRaw === "global" ? scopeRaw : undefined;
        const config = resetPreference({ repoRoot, role, scope });
        sendJson(res, 200, { config });
        return;
      }

      // GET /api/swarms
      if (method === "GET" && pathname === "/api/swarms") {
        sendJson(res, 200, { swarms: opts.engine.listSwarms() });
        return;
      }

      // POST /api/swarms
      if (method === "POST" && pathname === "/api/swarms") {
        const body = await readJsonBody<{
          title?: string;
          goal?: string;
          repoRoot?: string;
          defaultRunner?: string;
          defaultModel?: string;
          modelQuery?: string;
          speedMode?: SpeedMode;
          turnTimeoutSec?: number;
          stallTimeoutSec?: number;
        }>(req);
        const snapshot = await opts.engine.createSwarm({
          title: body.title || "Untitled Swarm",
          goal: body.goal,
          repoRoot: body.repoRoot || process.cwd(),
          defaultRunner: body.defaultRunner as AddMembersInput["runner"],
          defaultModel: body.defaultModel,
          modelQuery: body.modelQuery,
          speedMode: body.speedMode,
          turnTimeoutSec: body.turnTimeoutSec,
          stallTimeoutSec: body.stallTimeoutSec,
        });
        sendJson(res, 201, snapshot);
        return;
      }

      // 匹配 /api/swarms/:id/...
      const parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (parts[0] === "api" && parts[1] === "swarms" && parts[2]) {
        const swarmId = parts[2];

        // GET /api/swarms/:id
        if (method === "GET" && parts.length === 3) {
          sendJson(res, 200, opts.engine.getSnapshot(swarmId));
          return;
        }

        // POST /api/swarms/:id/title
        if (method === "POST" && parts.length === 4 && parts[3] === "title") {
          const body = await readJsonBody<{ title?: string }>(req);
          if (!body.title) {
            sendJson(res, 400, { error: "缺少 title" });
            return;
          }
          const session = opts.engine.updateTitle(swarmId, body.title);
          sendJson(res, 200, { title: session.title, status: session.status });
          return;
        }

        // POST /api/swarms/:id/overview
        if (method === "POST" && parts.length === 4 && parts[3] === "overview") {
          const body = await readJsonBody<{
            goal?: string;
            summary?: string;
            updatedBy?: string;
          }>(req);
          const overview = opts.engine.updateOverview(swarmId, body);
          sendJson(res, 200, overview);
          return;
        }

        // POST /api/swarms/:id/members
        if (method === "POST" && parts.length === 4 && parts[3] === "members") {
          const body = await readJsonBody<AddMembersInput>(req);
          if (!body.name) {
            sendJson(res, 400, { error: "缺少成员名 name" });
            return;
          }
          const members = await opts.engine.addMembers(swarmId, {
            ...body,
            brief: body.brief || "",
          });
          sendJson(res, 201, { members });
          return;
        }

        // /api/swarms/:id/members/:name/...
        if (parts.length === 5 && parts[3] === "members" && parts[4]) {
          // 预留
        }
        if (parts.length === 6 && parts[3] === "members" && parts[4]) {
          const memberName = parts[4];
          const action = parts[5];

          if (method === "POST" && action === "kill") {
            const member = await opts.engine.killMember(swarmId, memberName);
            sendJson(res, 200, { member });
            return;
          }
          if (method === "POST" && action === "model") {
            const body = await readJsonBody<{
              model?: string;
              runner?: AddMembersInput["runner"];
              effort?: EffortLevel;
            }>(req);
            const member = opts.engine.switchModel(
              swarmId,
              memberName,
              body.model,
              body.runner,
              body.effort,
            );
            sendJson(res, 200, { member });
            return;
          }
          if (method === "POST" && action === "wake") {
            const member = opts.engine.wakeMember(swarmId, memberName);
            sendJson(res, 200, { member });
            return;
          }
          if (method === "GET" && action === "logs") {
            const logs = opts.engine.getMemberLogs(swarmId, memberName);
            sendJson(res, 200, { logs });
            return;
          }
          if (method === "GET" && action === "patch") {
            const patch = await opts.engine.getMemberPatch(swarmId, memberName);
            sendJson(res, 200, { patch });
            return;
          }
          if (method === "POST" && action === "merge") {
            const result = await opts.engine.mergeMember(swarmId, memberName);
            sendJson(res, 200, result);
            return;
          }
        }

        // POST /api/swarms/:id/messages
        if (method === "POST" && parts.length === 4 && parts[3] === "messages") {
          const body = await readJsonBody<{ sender?: string; text?: string; channel?: string }>(req);
          if (!body.text) {
            sendJson(res, 400, { error: "缺少消息正文 text" });
            return;
          }
          const message = await opts.engine.postMessage(swarmId, {
            sender: body.sender || "coordinator",
            text: body.text,
            channel: body.channel,
          });
          sendJson(res, 201, { message });
          return;
        }

        // GET /api/swarms/:id/messages?since=&channel=
        if (method === "GET" && parts.length === 4 && parts[3] === "messages") {
          const since = Number.parseInt(url.searchParams.get("since") || "0", 10) || 0;
          const channel = url.searchParams.get("channel") || undefined;
          const messages = opts.engine.getMessages(swarmId, { since, channel });
          sendJson(res, 200, { messages });
          return;
        }

        // GET /api/swarms/:id/wait?since=&target=&mentionsOnly=&timeoutSec=
        if (method === "GET" && parts.length === 4 && parts[3] === "wait") {
          const since = Number.parseInt(url.searchParams.get("since") || "0", 10) || 0;
          const target = url.searchParams.get("target") || undefined;
          const mentionsOnlyRaw = url.searchParams.get("mentionsOnly");
          const mentionsOnly = mentionsOnlyRaw === null ? true : mentionsOnlyRaw !== "false";
          const timeoutSec = Number.parseInt(url.searchParams.get("timeoutSec") || "45", 10) || 45;
          const result = await opts.engine.waitMessages(swarmId, {
            since,
            target,
            mentionsOnly,
            timeoutSec,
          });
          sendJson(res, 200, result);
          return;
        }

        // POST /api/swarms/:id/channels
        if (method === "POST" && parts.length === 4 && parts[3] === "channels") {
          const body = await readJsonBody<{
            action?: "create" | "subscribe" | "unsubscribe" | "archive" | "list";
            channel?: string;
            topic?: string;
            member?: string;
            actor?: string;
          }>(req);
          const result = opts.engine.manageChannel(swarmId, {
            action: body.action || "list",
            channel: body.channel,
            topic: body.topic,
            member: body.member,
            actor: body.actor,
          });
          sendJson(res, 200, result);
          return;
        }

        // POST /api/swarms/:id/attachments
        if (method === "POST" && parts.length === 4 && parts[3] === "attachments") {
          const body = await readJsonBody<{
            sourcePath?: string;
            base64Content?: string;
            filename?: string;
            mimeType?: string;
            caption?: string;
            sender?: string;
          }>(req);
          if (!body.filename) {
            sendJson(res, 400, { error: "缺少 filename" });
            return;
          }
          const attachment = opts.engine.addAttachment(swarmId, {
            sourcePath: body.sourcePath,
            base64Content: body.base64Content,
            filename: body.filename,
            mimeType: body.mimeType || "application/octet-stream",
            caption: body.caption || "",
            sender: body.sender || "coordinator",
          });
          sendJson(res, 201, { attachment });
          return;
        }

        // GET /api/swarms/:id/attachments/:attId
        if (method === "GET" && parts.length === 5 && parts[3] === "attachments" && parts[4]) {
          const found = opts.engine.getAttachmentFile(swarmId, parts[4]);
          if (!found) {
            sendJson(res, 404, { error: "附件不存在" });
            return;
          }
          res.writeHead(200, {
            "content-type": found.record.mimeType || "application/octet-stream",
            "content-disposition": `inline; filename="${found.record.filename}"`,
          });
          fs.createReadStream(found.path).pipe(res);
          return;
        }

        // POST /api/swarms/:id/diffs/refresh
        if (
          method === "POST" &&
          parts.length === 5 &&
          parts[3] === "diffs" &&
          parts[4] === "refresh"
        ) {
          const result = await opts.engine.refreshDiffs(swarmId);
          sendJson(res, 200, result);
          return;
        }
      }

      sendJson(res, 404, { error: `未找到路由: ${method} ${pathname}` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes("未找到") || msg.includes("不存在") ? 404 : 400;
      if (!res.headersSent) {
        sendJson(res, status, { error: msg });
      }
    }
  });

  return {
    server,
    getPort: () => {
      const addr = server.address();
      return typeof addr === "object" && addr ? addr.port : 0;
    },
    getActiveConnectionsCount: () => inFlightRequests + sseClients.size,
    getLastActivityAt: () => lastActivityAt,
    closeAllSse: () => {
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
    },
  };
}
