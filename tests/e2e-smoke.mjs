import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const CLI_PATH = path.join(ROOT_DIR, "dist", "cli.js");

// 合法 1x1 透明 PNG（67 bytes）
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function logStep(msg) {
  console.log(`[e2e-smoke] ${msg}`);
}

async function runCli(args, { env, cwd }) {
  const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env,
    timeout: 30000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

async function runCliJson(args, opts) {
  const { stdout } = await runCli([...args, "--json"], opts);
  try {
    return JSON.parse(stdout);
  } catch (err) {
    throw new Error(`解析 CLI JSON 失败 (${args.join(" ")}): ${err.message}\n原始输出:\n${stdout}`);
  }
}

async function runGit(args, cwd) {
  const { stdout } = await execFileAsync("git", args, { cwd, timeout: 15000 });
  return stdout.trim();
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, { timeoutMs = 20000, intervalMs = 250, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`等待超时 (${label}, ${timeoutMs}ms)${lastErr ? `: ${lastErr.message}` : ""}`);
}

function startSseCollector(url) {
  const controller = new AbortController();
  const events = [];
  let buffer = "";

  const done = (async () => {
    try {
      const res = await fetch(url, { signal: controller.signal });
      assert.equal(res.status, 200, `SSE HTTP 状态应为 200，实际 ${res.status}`);
      assert.ok(res.body, "SSE 响应应包含 readable body");

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true });

        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!frame.trim() || frame.startsWith(":")) continue;

          let eventType = "message";
          const dataLines = [];
          for (const line of frame.split(/\r?\n/)) {
            if (line.startsWith("event:")) {
              eventType = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length > 0) {
            try {
              const parsed = JSON.parse(dataLines.join("\n"));
              events.push({ eventType, payload: parsed });
            } catch {
              // 忽略非 JSON 数据帧
            }
          }
        }
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
      throw err;
    }
  })();

  return {
    events,
    close: () => controller.abort(),
    done,
  };
}

async function main() {
  assert.ok(fs.existsSync(CLI_PATH), `找不到打包产物 ${CLI_PATH}，请先执行 npm run build`);

  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "swarmdeck-e2e-home-"));
  const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), "swarmdeck-e2e-repo-"));
  const env = {
    ...process.env,
    SWARMDECK_HOME: tempHome,
    SWARMDECK_PORT: "0",
    SWARMDECK_NO_OPEN: "1",
  };
  delete env.SWARMDECK_DAEMON_URL;
  delete env.SWARMDECK_TOKEN;
  delete env.SWARMDECK_SWARM_ID;

  let sse = null;

  try {
    logStep(`准备临时仓库 ${tempRepo} 与临时 SWARMDECK_HOME ${tempHome}`);
    await runGit(["init"], tempRepo);
    await runGit(["config", "user.name", "SwarmDeck E2E"], tempRepo);
    await runGit(["config", "user.email", "e2e@swarmdeck.local"], tempRepo);
    fs.writeFileSync(path.join(tempRepo, "README.md"), "# E2E Repo\n", "utf8");
    await runGit(["add", "README.md"], tempRepo);
    await runGit(["commit", "-m", "init"], tempRepo);

    // 1. doctor 探测
    logStep("1. 验证 dist/cli.js doctor --json");
    const doctorRes = await runCliJson(["doctor"], { env, cwd: tempRepo });
    assert.ok(Array.isArray(doctorRes.runners), "doctor 应返回 runners 数组");
    assert.ok(doctorRes.runners.length >= 4, "doctor 应探测至少 4 个适配器");

    // 1b. 模型自动探测、自然语言模糊匹配与持久化偏好闭环
    logStep('1b-1. 验证未配置偏好时 init "Auto Cheap Test" 自动落入便宜模型');
    const autoCheapInit = await runCliJson(["init", "Auto Cheap Test", "--cwd", tempRepo], {
      env,
      cwd: tempRepo,
    });
    assert.ok(autoCheapInit.modelNotice, "未指定 runner/model 时应返回 modelNotice");
    assert.equal(autoCheapInit.modelNotice.isDefaultCheap, true, "未配置偏好时应自动落入便宜模型");
    assert.ok(
      typeof autoCheapInit.modelNotice.reminder === "string" && autoCheapInit.modelNotice.reminder.length > 0,
      "应返回中文 reminder 提醒语",
    );

    logStep("1b-2. 验证 model-pref discover --json 返回模型目录");
    const discoverRes = await runCliJson(["model-pref", "discover"], { env, cwd: tempRepo });
    assert.ok(Array.isArray(discoverRes.options) && discoverRes.options.length >= 10, "discover 应返回内置模型目录");

    logStep('1b-3. 验证 model-pref set "sonnet" 模糊匹配 claude-sonnet-4-6 并持久化');
    const setSonnet = await runCliJson(["model-pref", "set", "sonnet"], { env, cwd: tempRepo });
    assert.equal(setSonnet.resolution?.runner, "claude", "sonnet 应匹配到 claude");
    assert.equal(setSonnet.resolution?.model, "claude-sonnet-4-6", "sonnet 应匹配到 claude-sonnet-4-6");

    logStep('1b-4. 验证再次 init "Persisted Test" 自动继承 claude-sonnet-4-6 且 isDefaultCheap === false');
    const persistedInit = await runCliJson(["init", "Persisted Test", "--cwd", tempRepo], {
      env,
      cwd: tempRepo,
    });
    assert.equal(persistedInit.modelNotice?.runner, "claude", "应继承持久化的 claude");
    assert.equal(persistedInit.modelNotice?.model, "claude-sonnet-4-6", "应继承持久化的 claude-sonnet-4-6");
    assert.equal(persistedInit.modelNotice?.isDefaultCheap, false, "命中持久化偏好时 isDefaultCheap 应为 false");

    logStep('1b-5. 验证 model-pref set "codex mini" --role verifier 与 add --role verifier 继承');
    const setVerifier = await runCliJson(["model-pref", "set", "codex mini", "--role", "verifier"], {
      env,
      cwd: tempRepo,
    });
    assert.equal(setVerifier.resolution?.runner, "codex", "codex mini 应匹配到 codex");
    assert.equal(setVerifier.resolution?.model, "gpt-5.4-mini", "codex mini 应匹配到 gpt-5.4-mini");

    const addChecker = await runCliJson(
      ["add", "checker", "--role", "verifier", "--brief", "verify smoke", "--swarm", persistedInit.swarmId],
      { env, cwd: tempRepo },
    );
    const checkerMember = addChecker.members?.[0];
    assert.equal(checkerMember?.runner, "codex", "checker 应继承 verifier 角色偏好 runner=codex");
    assert.equal(checkerMember?.model, "gpt-5.4-mini", "checker 应继承 verifier 角色偏好 model=gpt-5.4-mini");
    await runCliJson(["kill", "checker", "--swarm", persistedInit.swarmId], { env, cwd: tempRepo });

    logStep("1b-6. 验证 model-pref reset 后恢复自动便宜模型行为");
    await runCliJson(["model-pref", "reset"], { env, cwd: tempRepo });
    const resetInit = await runCliJson(["init", "Reset Cheap Test", "--cwd", tempRepo], {
      env,
      cwd: tempRepo,
    });
    assert.equal(resetInit.modelNotice?.isDefaultCheap, true, "reset 后应恢复自动便宜模型");

    // 2. init 懒加载启动 Daemon 并创建 Swarm
    logStep('2. 验证 dist/cli.js init "Smoke Test" --runner mock --json');
    const initRes = await runCliJson(["init", "Smoke Test", "--runner", "mock", "--cwd", tempRepo], {
      env,
      cwd: tempRepo,
    });
    const swarmId = initRes.swarmId;
    const boardUrl = initRes.board_url || initRes.boardUrl;
    assert.ok(swarmId, "init 应返回 swarmId");
    assert.ok(boardUrl, "init 应返回 board_url");

    logStep("2b. 验证 init 默认 speedMode === fast 与自动生成非空 repoSnapshot");
    const initSnap = await runCliJson(["status", "--swarm", swarmId], { env, cwd: tempRepo });
    const initSwarm = initSnap.swarm || initSnap;
    assert.equal(initSwarm.speedMode, "fast", "默认 speedMode 应为 fast");
    assert.ok(
      typeof initSwarm.repoSnapshot === "string" && initSwarm.repoSnapshot.includes("README.md"),
      "应自动生成包含目录结构的非空 repoSnapshot",
    );

    const parsedBoardUrl = new URL(boardUrl);
    const token = parsedBoardUrl.searchParams.get("token");
    assert.ok(token, "board_url 应携带 token");
    const baseUrl = parsedBoardUrl.origin;

    // 3. 验证 GET <board_url> 返回完整单文件 HTML 看板
    logStep(`3. 验证 GET ${boardUrl} 返回单文件 HTML 看板`);
    const htmlRes = await fetch(boardUrl);
    assert.equal(htmlRes.status, 200, `看板页面 HTTP 应为 200，实际 ${htmlRes.status}`);
    const htmlBody = await htmlRes.text();
    assert.ok(htmlBody.toLowerCase().includes("<!doctype html>") || htmlBody.includes("<html"), "应返回 HTML");
    assert.ok(htmlBody.includes("SwarmDeck"), "看板 HTML 应包含 SwarmDeck");
    assert.ok(!htmlBody.includes("未找到前端构建产物"), "应托管真实 dist/index.html 而非兜底提示页");

    // 4. 建立 SSE 监听 /api/events
    logStep("4. 连接 SSE /api/events 验证实时事件流");
    const sseUrl = `${baseUrl}/api/events?swarm=${encodeURIComponent(swarmId)}&token=${encodeURIComponent(token)}`;
    sse = startSseCollector(sseUrl);
    await waitFor(
      () => sse.events.some((e) => e.payload?.type === "snapshot"),
      { label: "SSE snapshot event" },
    );

    // 5. add 两个 mock 成员（share worktree），各自写文件且共同写 shared.txt，并互聊唤醒 + [done]
    logStep("5. 添加 mock 成员 alpha 与 beta（--workspace share）并触发冲突与互聊");
    const alphaBrief = [
      "WRITE_FILE:alpha.txt:hello from alpha",
      "WRITE_FILE:shared.txt:alpha version",
      "POST:@beta 请接力确认 shared.txt 的改动",
    ].join("\n");
    const betaBrief = [
      "WRITE_FILE:beta.txt:hello from beta",
      "WRITE_FILE:shared.txt:beta version",
      "POST:@coordinator [done] alpha 与 beta 已完成模拟开发与互聊",
    ].join("\n");

    const alphaAdd = await runCliJson(
      ["add", "alpha", "--runner", "mock", "--workspace", "share", "--brief", alphaBrief, "--swarm", swarmId],
      { env, cwd: tempRepo },
    );
    const betaAdd = await runCliJson(
      ["add", "beta", "--runner", "mock", "--workspace", "share", "--brief", betaBrief, "--swarm", swarmId],
      { env, cwd: tempRepo },
    );
    const alphaWorktree = alphaAdd.members?.[0]?.workspacePath;
    const betaWorktree = betaAdd.members?.[0]?.workspacePath;
    assert.ok(alphaWorktree && fs.existsSync(alphaWorktree), "alpha 应创建独立 worktree 目录");
    assert.ok(betaWorktree && fs.existsSync(betaWorktree), "beta 应创建独立 worktree 目录");
    assert.equal(alphaAdd.members?.[0]?.effort, "low", "fast 模式下 Author 默认 effort 应为 low");

    logStep("5b. 验证 --role verifier 默认 effort === medium 与 model --effort high 原地切换");
    const verifierAdd = await runCliJson(
      ["add", "review-bot", "--runner", "mock", "--role", "verifier", "--brief", "POST:@coordinator [done] ok", "--swarm", swarmId],
      { env, cwd: tempRepo },
    );
    assert.equal(verifierAdd.members?.[0]?.effort, "medium", "fast 模式下 verifier 默认 effort 应为 medium");

    const modelEffortRes = await runCliJson(
      ["model", "alpha", "mock-v2", "--effort", "high", "--swarm", swarmId],
      { env, cwd: tempRepo },
    );
    assert.equal(modelEffortRes.member?.effort, "high", "model --effort high 应原地更新 effort 为 high");

    // 等待 alpha & beta 回合全部完成且 beta 标记 done
    const finalStatus = await waitFor(
      async () => {
        const snap = await runCliJson(["status", "--swarm", swarmId], { env, cwd: tempRepo });
        const swarm = snap.swarm || snap;
        const a = swarm.members?.alpha;
        const b = swarm.members?.beta;
        if (!a || !b) return null;
        if (a.status === "waiting" && b.status === "waiting" && a.turns >= 1 && b.turns >= 1 && b.done) {
          return swarm;
        }
        return null;
      },
      { timeoutMs: 20000, label: "alpha & beta mock turns completion" },
    );

    assert.ok(fs.existsSync(path.join(alphaWorktree, "alpha.txt")), "alpha.txt 应已写入 alpha worktree");
    assert.ok(fs.existsSync(path.join(betaWorktree, "beta.txt")), "beta.txt 应已写入 beta worktree");
    assert.ok(
      finalStatus.messages.some((m) => m.sender === "alpha" && m.text.includes("@beta")),
      "消息板应包含 alpha @beta 的消息",
    );
    assert.ok(
      finalStatus.messages.some((m) => m.sender === "beta" && m.text.includes("[done]")),
      "消息板应包含 beta [done] 的消息",
    );

    // 6. 验证 diff --refresh --json 检测跨成员文件冲突
    logStep("6. 验证 diff --refresh --json 检测 shared.txt 跨成员冲突");
    const diffRes = await runCliJson(["diff", "--refresh", "--swarm", swarmId], { env, cwd: tempRepo });
    const conflict = (diffRes.conflicts || []).find((c) => c.file === "shared.txt");
    assert.ok(conflict, "应检测到 shared.txt 冲突");
    assert.ok(
      conflict.members.includes("alpha") && conflict.members.includes("beta"),
      `shared.txt 冲突成员应同时包含 alpha 和 beta，实际: ${JSON.stringify(conflict.members)}`,
    );

    // 7. 生成 1x1 PNG 并 attach，验证 GET /api/swarms/:id/attachments/:attId
    logStep("7. 验证 attach 1x1 PNG 与 GET /api/swarms/:id/attachments/:attId 字节一致");
    const pngPath = path.join(tempRepo, "smoke-1x1.png");
    const pngBytes = Buffer.from(PNG_1X1_BASE64, "base64");
    fs.writeFileSync(pngPath, pngBytes);

    const attachRes = await runCliJson(
      ["attach", pngPath, "--caption", "smoke-png", "--swarm", swarmId],
      { env, cwd: tempRepo },
    );
    const att = attachRes.attachment || attachRes;
    assert.ok(att.id, "attach 应返回 attachment.id");

    const attHttpUrl = `${baseUrl}/api/swarms/${encodeURIComponent(swarmId)}/attachments/${encodeURIComponent(att.id)}?token=${encodeURIComponent(token)}`;
    const attFetch = await fetch(attHttpUrl);
    assert.equal(attFetch.status, 200, `获取附件 HTTP 应为 200，实际 ${attFetch.status}`);
    assert.ok(
      (attFetch.headers.get("content-type") || "").includes("image/png"),
      `附件 content-type 应为 image/png，实际 ${attFetch.headers.get("content-type")}`,
    );
    const fetchedBuf = Buffer.from(await attFetch.arrayBuffer());
    assert.equal(Buffer.compare(fetchedBuf, pngBytes), 0, "下载的 PNG 字节应与原文件完全一致");

    // 8. 验证 SSE 已收到实时 message 事件
    logStep("8. 验证 SSE 实时收到 message 事件");
    await waitFor(
      () => sse.events.some((e) => e.payload?.type === "message"),
      { timeoutMs: 5000, label: "SSE message event" },
    );
    sse.close();
    sse = null;

    // 9. kill 成员并验证 worktree 自动清理
    logStep("9. 验证 kill 成员自动清理 git worktree");
    await runCliJson(["kill", "alpha", "--swarm", swarmId], { env, cwd: tempRepo });
    await runCliJson(["kill", "beta", "--swarm", swarmId], { env, cwd: tempRepo });
    assert.ok(!fs.existsSync(alphaWorktree), "kill alpha 后 worktree 目录应已删除");
    assert.ok(!fs.existsSync(betaWorktree), "kill beta 后 worktree 目录应已删除");

    // 9b. 验证 turnTimeoutSec: 1 单轮超时自动熔断与 [timeout] 告警帖
    logStep("9b. 验证 turnTimeoutSec=1 单轮超时熔断与 [timeout] 告警");
    const timeoutInit = await runCliJson(
      ["init", "Timeout Test", "--runner", "mock", "--turn-timeout", "1", "--cwd", tempRepo],
      { env, cwd: tempRepo },
    );
    const timeoutSwarmId = timeoutInit.swarmId;
    await runCliJson(
      ["add", "slowpoke", "--runner", "mock", "--brief", "SLEEP_MS:3500", "--swarm", timeoutSwarmId],
      { env, cwd: tempRepo },
    );
    const timeoutSwarm = await waitFor(
      async () => {
        const snap = await runCliJson(["status", "--swarm", timeoutSwarmId], { env, cwd: tempRepo });
        const sw = snap.swarm || snap;
        const m = sw.members?.slowpoke;
        const hasTimeoutPost = (sw.messages || []).some(
          (msg) => msg.text.includes("[timeout]"),
        );
        if (m && m.status === "waiting" && hasTimeoutPost) {
          return sw;
        }
        return null;
      },
      { timeoutMs: 8000, intervalMs: 250, label: "turnTimeoutSec=1 auto-abort & [timeout] post" },
    );
    assert.ok(
      timeoutSwarm.members.slowpoke.lastError?.includes("熔断"),
      "熔断后 slowpoke.lastError 应记录熔断信息",
    );

    // 10. daemon stop 验证优雅退出并清理锁文件
    logStep("10. 验证 daemon stop 优雅退出并清理 daemon.json");
    const stopRes = await runCliJson(["daemon", "stop"], { env, cwd: tempRepo });
    assert.equal(stopRes.stopped, true, "daemon stop 应返回 stopped: true");

    const lockFile = path.join(tempHome, "daemon.json");
    await waitFor(() => !fs.existsSync(lockFile), {
      timeoutMs: 5000,
      intervalMs: 100,
      label: "daemon.json lock removal",
    });

    logStep("全部 E2E 冒烟检查 100% 通过！");
  } finally {
    if (sse) {
      try {
        sse.close();
      } catch {
        // ignore
      }
    }
    // 兜底停止可能残留的临时 Daemon
    try {
      await runCli(["daemon", "stop"], { env, cwd: tempRepo });
    } catch {
      // ignore
    }
    await sleep(200);
    try {
      fs.rmSync(tempHome, { recursive: true, force: true });
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tempRepo, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

main().catch((err) => {
  console.error("[e2e-smoke] 失败:", err);
  process.exit(1);
});
