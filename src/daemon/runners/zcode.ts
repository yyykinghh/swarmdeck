import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildWorkerEnv, detectCommand, spawnCliProcess, tryParseJsonLine } from "./common.js";
import type { RunnerAdapter, RunnerExecutionContext, RunnerHandle } from "./types.js";

const execFileAsync = promisify(execFile);

interface ResolvedZcodeLaunch {
  /** 实际启动的二进制（若目标为 .cjs/.js 则是 process.execPath） */
  command: string;
  /** 启动前固定参数（如 [zcodeCjsPath]） */
  prefixArgs: string[];
  /** 展示给 doctor / 日志的解析路径 */
  resolvedPath: string;
  /** 是否可以直接 shell: false 避免 Windows 引号转义 */
  useNodeDirect: boolean;
}

let cachedZcodeLaunch: ResolvedZcodeLaunch | null = null;

function asZcodeLaunch(targetPath: string): ResolvedZcodeLaunch {
  const lower = targetPath.toLowerCase();
  if (lower.endsWith(".cjs") || lower.endsWith(".mjs") || lower.endsWith(".js")) {
    return {
      command: process.execPath,
      prefixArgs: [targetPath],
      resolvedPath: targetPath,
      useNodeDirect: true,
    };
  }
  return {
    command: targetPath,
    prefixArgs: [],
    resolvedPath: targetPath,
    useNodeDirect: lower.endsWith(".exe"),
  };
}

/**
 * 常见的 ZCode 桌面端内嵌 zcode.cjs 路径候选（支持 Windows / macOS / Linux）
 */
function getZcodeDesktopCandidates(): string[] {
  const home = os.homedir();
  const userName = path.basename(home);
  const candidates: string[] = [];

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    candidates.push(
      path.join(localAppData, "Programs", "ZCode", "resources", "glm", "zcode.cjs"),
      path.join(localAppData, "ZCode", "resources", "glm", "zcode.cjs"),
      path.join("C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs"),
      path.join(home, "Downloads", "ZCode", "resources", "glm", "zcode.cjs"),
      path.join("D:\\Users", userName, "Downloads", "ZCode", "resources", "glm", "zcode.cjs"),
      path.join("D:\\ZCode\\resources\\glm\\zcode.cjs"),
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
      path.join(home, "Applications", "ZCode.app", "Contents", "Resources", "glm", "zcode.cjs"),
    );
  } else {
    candidates.push(
      "/opt/ZCode/resources/glm/zcode.cjs",
      path.join(home, ".local", "share", "ZCode", "resources", "glm", "zcode.cjs"),
    );
  }
  return candidates;
}

/**
 * Windows 下通过正在运行的 ZCode 桌面进程秒级定位其安装目录下的 resources/glm/zcode.cjs
 */
function probeRunningZcodeProcessSync(): string | null {
  if (process.platform !== "win32") return null;
  try {
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-Process -Name ZCode -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path)",
      ],
      { windowsHide: true, timeout: 2000, encoding: "utf8" },
    ).trim();
    if (!out) return null;
    const cjs = path.join(path.dirname(out), "resources", "glm", "zcode.cjs");
    return fs.existsSync(cjs) ? cjs : null;
  } catch {
    return null;
  }
}

async function probeRunningZcodeProcessAsync(): Promise<string | null> {
  if (process.platform !== "win32") return null;
  try {
    const { stdout } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-Process -Name ZCode -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path)",
      ],
      { windowsHide: true, timeout: 2500 },
    );
    const exePath = stdout.trim();
    if (!exePath) return null;
    const cjs = path.join(path.dirname(exePath), "resources", "glm", "zcode.cjs");
    return fs.existsSync(cjs) ? cjs : null;
  } catch {
    return null;
  }
}

async function resolveZcodeLaunchAsync(): Promise<ResolvedZcodeLaunch | null> {
  const explicit = process.env.SWARMDECK_ZCODE_BIN;
  if (explicit) {
    const found = await detectCommand(explicit);
    if (found.available && found.resolvedPath) {
      cachedZcodeLaunch = asZcodeLaunch(found.resolvedPath);
      return cachedZcodeLaunch;
    }
  }

  // 1. 系统 PATH 或用户 npm bin 中的 zcode
  const inPath = await detectCommand("zcode");
  if (inPath.available && inPath.resolvedPath) {
    cachedZcodeLaunch = asZcodeLaunch(inPath.resolvedPath);
    return cachedZcodeLaunch;
  }

  // 2. 正在运行的 ZCode 桌面端内嵌 CLI（resources/glm/zcode.cjs）
  const fromProc = await probeRunningZcodeProcessAsync();
  if (fromProc) {
    cachedZcodeLaunch = asZcodeLaunch(fromProc);
    return cachedZcodeLaunch;
  }

  // 3. 常见桌面端安装目录兜底
  for (const candidate of getZcodeDesktopCandidates()) {
    if (fs.existsSync(candidate)) {
      cachedZcodeLaunch = asZcodeLaunch(candidate);
      return cachedZcodeLaunch;
    }
  }

  return null;
}

function resolveZcodeLaunchSync(): ResolvedZcodeLaunch {
  if (cachedZcodeLaunch && fs.existsSync(cachedZcodeLaunch.resolvedPath)) {
    return cachedZcodeLaunch;
  }

  const explicit = process.env.SWARMDECK_ZCODE_BIN;
  if (explicit && fs.existsSync(explicit)) {
    cachedZcodeLaunch = asZcodeLaunch(explicit);
    return cachedZcodeLaunch;
  }

  const fromProc = probeRunningZcodeProcessSync();
  if (fromProc) {
    cachedZcodeLaunch = asZcodeLaunch(fromProc);
    return cachedZcodeLaunch;
  }

  for (const candidate of getZcodeDesktopCandidates()) {
    if (fs.existsSync(candidate)) {
      cachedZcodeLaunch = asZcodeLaunch(candidate);
      return cachedZcodeLaunch;
    }
  }

  return {
    command: explicit || "zcode",
    prefixArgs: [],
    resolvedPath: explicit || "zcode",
    useNodeDirect: false,
  };
}

/**
 * ZCode CLI 适配器 (zai-org/ZCode)
 * - 自动兼容全局 `zcode` 命令与 ZCode 桌面端内置 `resources/glm/zcode.cjs`（无需配置 PATH！）
 * - 无头执行：`zcode --cwd <dir> --mode yolo --json --no-color -p "<prompt>"`
 * - 超长 prompt 自动落盘并通过 `--attach <file>` 传入，规避 Windows 命令行长度限制
 * - 续聊模式：`--resume <session_id>`
 */
export const zcodeAdapter: RunnerAdapter = {
  kind: "zcode",
  displayName: "ZCode CLI",
  defaultBinary: process.env.SWARMDECK_ZCODE_BIN || "zcode",
  supportsNativeResume: true,
  supportsModelFlag: Boolean(process.env.SWARMDECK_ZCODE_MODEL_FLAG),
  notes:
    "自动探测全局 `zcode` 或 ZCode 桌面端内置 `resources/glm/zcode.cjs`（无需配置 PATH），使用 `-p --cwd --mode yolo --json` 无头运行并支持 `--resume <session_id>`。",

  async detectBinary() {
    const launch = await resolveZcodeLaunchAsync();
    if (launch) {
      return {
        available: true,
        command: launch.useNodeDirect ? `node ${launch.resolvedPath}` : launch.command,
        resolvedPath: launch.resolvedPath,
      };
    }
    return { available: false, command: this.defaultBinary };
  },

  runTurn(ctx: RunnerExecutionContext): RunnerHandle {
    const launch = resolveZcodeLaunchSync();
    const args: string[] = [...launch.prefixArgs, "--cwd", ctx.cwd, "--mode", "yolo", "--json", "--no-color"];

    if (ctx.member.sessionId) {
      args.push("--resume", ctx.member.sessionId);
    }

    const modelFlag = process.env.SWARMDECK_ZCODE_MODEL_FLAG;
    if (ctx.member.model && modelFlag) {
      args.push(modelFlag, ctx.member.model);
    }

    // 超长或非直连 node 启动时，把完整 prompt 写入临时文件并用 --attach 传入，确保 Windows 下 0 转义问题
    let promptTempFile: string | null = null;
    if (!launch.useNodeDirect || ctx.prompt.length > 3500) {
      const tmpName = `swarmdeck-zcode-${ctx.member.name}-${crypto.randomBytes(4).toString("hex")}.md`;
      promptTempFile = path.join(os.tmpdir(), tmpName);
      fs.writeFileSync(promptTempFile, ctx.prompt, "utf8");
      args.push(
        "--attach",
        promptTempFile,
        "-p",
        "请完整阅读附件中的 SwarmDeck 本轮任务指令并直接按要求执行、提交结果。",
      );
    } else {
      args.push("-p", ctx.prompt);
    }

    let capturedSessionId = ctx.member.sessionId;
    const textChunks: string[] = [];

    const displayCmd = launch.useNodeDirect
      ? `node "${launch.resolvedPath}" --cwd "${ctx.cwd}" --mode yolo --json ...`
      : `${launch.command} --cwd "${ctx.cwd}" --mode yolo --json ...`;
    ctx.onLog("system", `[zcode] spawn: ${displayCmd}`);

    const env = buildWorkerEnv(ctx);
    env.SWARMDECK_EFFORT = ctx.member.effort || "low";

    const handle = spawnCliProcess({
      command: launch.command,
      args,
      cwd: ctx.cwd,
      env,
      shell: launch.useNodeDirect ? false : undefined,
      onStdoutLine: (line) => {
        const obj = tryParseJsonLine(line);
        if (obj) {
          const sid =
            (typeof obj.session_id === "string" && obj.session_id) ||
            (typeof obj.sessionId === "string" && obj.sessionId);
          if (sid && sid !== capturedSessionId) {
            capturedSessionId = sid;
            ctx.onSessionId(sid);
          }
          const content =
            (typeof obj.result === "string" && obj.result) ||
            (typeof obj.text === "string" && obj.text) ||
            (typeof obj.content === "string" && obj.content) ||
            (typeof obj.message === "string" && obj.message);
          if (content) {
            textChunks.push(content);
            ctx.onLog("stdout", content);
            return;
          }
        }
        // 纯文本行也检查是否包含 sess_... 或 session_id
        const sidMatch =
          line.match(/\b(sess_[a-zA-Z0-9_-]{6,})\b/) ||
          line.match(/session[_\s-]?id[:=\s]+([a-zA-Z0-9_-]{8,})/i);
        if (sidMatch && sidMatch[1] !== capturedSessionId) {
          capturedSessionId = sidMatch[1];
          ctx.onSessionId(sidMatch[1]);
        }
        textChunks.push(line);
        ctx.onLog("stdout", line);
      },
      onStderrLine: (line) => {
        ctx.onLog("stderr", line);
      },
    });

    const cleanupTmp = () => {
      if (promptTempFile) {
        try {
          fs.unlinkSync(promptTempFile);
        } catch {
          // ignore
        }
        promptTempFile = null;
      }
    };

    return {
      pid: handle.pid,
      kill: () => {
        handle.kill();
        cleanupTmp();
      },
      done: handle.done.then((res) => {
        cleanupTmp();
        let finalOutput = textChunks.join("\n").trim() || res.outputText;
        // zcode 0.18+ `--json` 会输出多行美化 JSON（含 sessionId / response / usage），整体解析提取干净正文
        const raw = (res.outputText || finalOutput).trim();
        const firstBrace = raw.indexOf("{");
        const lastBrace = raw.lastIndexOf("}");
        if (firstBrace !== -1 && lastBrace > firstBrace) {
          try {
            const parsed = JSON.parse(raw.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
            const sid =
              (typeof parsed.sessionId === "string" && parsed.sessionId) ||
              (typeof parsed.session_id === "string" && parsed.session_id);
            if (sid && sid !== capturedSessionId) {
              capturedSessionId = sid;
              ctx.onSessionId(sid);
            }
            const cleanText =
              (typeof parsed.response === "string" && parsed.response) ||
              (typeof parsed.result === "string" && parsed.result) ||
              (typeof parsed.text === "string" && parsed.text) ||
              (typeof parsed.content === "string" && parsed.content);
            if (cleanText && cleanText.trim()) {
              finalOutput = cleanText.trim();
            }
          } catch {
            // 非完整 JSON 则保留原始输出
          }
        }
        return {
          ...res,
          outputText: finalOutput,
          sessionId: capturedSessionId,
        };
      }),
    };
  },
};
