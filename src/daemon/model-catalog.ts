import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureDir, getSwarmHomeDir } from "../shared/paths.js";
import type {
  ModelOption,
  ModelPreferenceEntry,
  ModelResolution,
  ModelTier,
  RunnerKind,
  SwarmDeckConfig,
} from "../shared/types.js";
import { detectAllRunners } from "./runners/index.js";

interface BuiltinModelSeed {
  runner: RunnerKind;
  model: string;
  label: string;
  tier: ModelTier;
  aliases: string[];
}

const BUILTIN_MODELS: BuiltinModelSeed[] = [
  // Claude Code
  {
    runner: "claude",
    model: "claude-haiku-4-5",
    label: "Claude Haiku 4.5",
    tier: "cheap",
    aliases: ["haiku", "海库", "便宜", "快", "轻量", "claude便宜", "claude haiku"],
  },
  {
    runner: "claude",
    model: "claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
    tier: "balanced",
    aliases: ["sonnet", "均衡", "默认", "claude sonnet"],
  },
  {
    runner: "claude",
    model: "claude-opus-4-6",
    label: "Claude Opus 4.6",
    tier: "strong",
    aliases: ["opus", "强", "最强", "claude opus"],
  },
  // Codex
  {
    runner: "codex",
    model: "gpt-5.4-mini",
    label: "GPT-5.4 Mini (Codex)",
    tier: "cheap",
    aliases: ["mini", "codex mini", "便宜", "快", "轻量", "codex便宜"],
  },
  {
    runner: "codex",
    model: "gpt-5.4",
    label: "GPT-5.4 (Codex)",
    tier: "balanced",
    aliases: ["codex", "均衡", "gpt-5.4"],
  },
  {
    runner: "codex",
    model: "o3",
    label: "o3 (Codex)",
    tier: "strong",
    aliases: ["强", "推理", "o3", "codex强"],
  },
  // ZCode
  {
    runner: "zcode",
    model: "glm-4.5-air",
    label: "GLM-4.5 Air (ZCode)",
    tier: "cheap",
    aliases: ["air", "flash", "glm-4.5-flash", "便宜", "快", "智谱便宜", "轻量", "zcode便宜"],
  },
  {
    runner: "zcode",
    model: "glm-5.3",
    label: "GLM-5.3 (ZCode)",
    tier: "balanced",
    aliases: ["zcode", "glm", "智谱", "glm-5.3"],
  },
  {
    runner: "zcode",
    model: "glm-5.4",
    label: "GLM-5.4 (ZCode)",
    tier: "strong",
    aliases: ["强", "旗舰", "glm-5.4", "智谱强"],
  },
  // DeepSeek Harness
  {
    runner: "deepseekharness",
    model: "deepseek-chat",
    label: "DeepSeek Chat (DSH)",
    tier: "cheap",
    aliases: ["deepseek", "dsh", "v3", "chat", "便宜", "快", "深度求索", "deepseek便宜"],
  },
  {
    runner: "deepseekharness",
    model: "deepseek-reasoner",
    label: "DeepSeek Reasoner (DSH)",
    tier: "strong",
    aliases: ["r1", "reasoner", "推理", "强", "deepseek强"],
  },
];

const SENSITIVE_KEY_RE = /(api[_-]?key|token|secret|password|auth|credential)/i;
const MODEL_KEY_RE = /^(default[_-]?)?model([_-]?name|[_-]?id)?$/i;

function extractModelNamesFromJson(obj: unknown, out: Set<string>, depth = 0): void {
  if (depth > 4 || obj === null || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (const item of obj) extractModelNamesFromJson(item, out, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) continue;
    if (typeof v === "string" && MODEL_KEY_RE.test(k)) {
      const trimmed = v.trim();
      if (trimmed && trimmed.length <= 80 && !trimmed.includes(" ")) {
        out.add(trimmed);
      }
    } else if (typeof v === "object" && v !== null) {
      extractModelNamesFromJson(v, out, depth + 1);
    }
  }
}

function tryReadJsonModels(filePath: string): string[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const found = new Set<string>();
    extractModelNamesFromJson(parsed, found);
    return [...found];
  } catch {
    return [];
  }
}

function tryReadTextModels(filePath: string): string[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const found = new Set<string>();
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (SENSITIVE_KEY_RE.test(trimmed.split(/[:=]/)[0] || "")) continue;
      const m = trimmed.match(/^(?:default_)?model\s*[:=]\s*["']?([a-zA-Z0-9._:/-]+)["']?/i);
      if (m?.[1]) found.add(m[1]);
    }
    return [...found];
  } catch {
    return [];
  }
}

function inferTier(model: string): ModelTier {
  const lower = model.toLowerCase();
  if (/(haiku|mini|flash|air|lite|chat|small|nano)/i.test(lower)) return "cheap";
  if (/(opus|o3|o1|reasoner|r1|5\.4|pro|max|ultra|flagship)/i.test(lower)) return "strong";
  return "balanced";
}

function scanLocalConfigModels(): Map<RunnerKind, Set<string>> {
  const home = os.homedir();
  const dshHome = process.env.DSH_HOME || path.join(home, ".dsh");
  const result = new Map<RunnerKind, Set<string>>([
    ["zcode", new Set()],
    ["claude", new Set()],
    ["codex", new Set()],
    ["deepseekharness", new Set()],
  ]);

  const zcodeFiles = [
    path.join(home, ".zcode", "cli", "config.json"),
    path.join(home, ".zcode", "v2", "provider_config.json"),
    path.join(home, ".zcode", "config.json"),
  ];
  for (const f of zcodeFiles) {
    for (const m of tryReadJsonModels(f)) result.get("zcode")!.add(m);
  }

  const claudeFiles = [
    path.join(home, ".claude", "settings.json"),
    path.join(home, ".claude.json"),
  ];
  for (const f of claudeFiles) {
    for (const m of tryReadJsonModels(f)) result.get("claude")!.add(m);
  }

  for (const m of tryReadTextModels(path.join(home, ".codex", "config.toml"))) {
    result.get("codex")!.add(m);
  }
  for (const m of tryReadJsonModels(path.join(home, ".codex", "config.json"))) {
    result.get("codex")!.add(m);
  }

  for (const m of tryReadJsonModels(path.join(dshHome, "config.json"))) {
    result.get("deepseekharness")!.add(m);
  }
  for (const m of tryReadTextModels(path.join(dshHome, "cordis.patch.yml"))) {
    result.get("deepseekharness")!.add(m);
  }

  return result;
}

export async function buildModelCatalog(): Promise<ModelOption[]> {
  const detected = await detectAllRunners();
  const installedMap = new Map<RunnerKind, boolean>();
  for (const r of detected) {
    installedMap.set(r.kind, r.available);
  }

  const localModels = scanLocalConfigModels();
  const options: ModelOption[] = [];
  const seen = new Set<string>();

  for (const seed of BUILTIN_MODELS) {
    const key = `${seed.runner}:${seed.model}`;
    const hasLocal = localModels.get(seed.runner)?.has(seed.model) ?? false;
    seen.add(key);
    options.push({
      runner: seed.runner,
      model: seed.model,
      label: seed.label,
      tier: seed.tier,
      aliases: seed.aliases,
      source: hasLocal ? "local-config" : "builtin",
      installed: installedMap.get(seed.runner) ?? false,
    });
  }

  for (const [runner, modelSet] of localModels.entries()) {
    for (const model of modelSet) {
      const key = `${runner}:${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      options.push({
        runner,
        model,
        label: `${model} (${runner})`,
        tier: inferTier(model),
        aliases: [runner, model.toLowerCase()],
        source: "local-config",
        installed: installedMap.get(runner) ?? false,
      });
    }
  }

  return options;
}

function getGlobalConfigPath(): string {
  return path.join(getSwarmHomeDir(), "config.json");
}

function getProjectConfigPath(repoRoot: string): string {
  return path.join(path.resolve(repoRoot), ".swarmdeck", "config.json");
}

function readConfigFile(filePath: string): SwarmDeckConfig {
  if (!fs.existsSync(filePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as SwarmDeckConfig;
  } catch {
    return {};
  }
}

function writeConfigFile(filePath: string, cfg: SwarmDeckConfig): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function loadConfig(repoRoot?: string): SwarmDeckConfig {
  const globalCfg = readConfigFile(getGlobalConfigPath());
  if (!repoRoot) return globalCfg;
  const projectCfg = readConfigFile(getProjectConfigPath(repoRoot));
  return {
    default: projectCfg.default ?? globalCfg.default,
    roles: {
      ...(globalCfg.roles || {}),
      ...(projectCfg.roles || {}),
    },
    updatedAt: projectCfg.updatedAt ?? globalCfg.updatedAt,
  };
}

export function savePreference(opts: {
  repoRoot?: string;
  scope?: "global" | "project";
  role?: string;
  entry: ModelPreferenceEntry;
}): SwarmDeckConfig {
  const scope = opts.scope === "project" && opts.repoRoot ? "project" : "global";
  const filePath =
    scope === "project" && opts.repoRoot
      ? getProjectConfigPath(opts.repoRoot)
      : getGlobalConfigPath();
  const current = readConfigFile(filePath);
  const role = (opts.role || "default").trim().toLowerCase();
  const now = new Date().toISOString();

  if (role === "default") {
    current.default = { ...opts.entry, updatedAt: now };
  } else {
    current.roles = current.roles || {};
    current.roles[role] = { ...opts.entry, updatedAt: now };
  }
  current.updatedAt = now;
  writeConfigFile(filePath, current);
  return loadConfig(opts.repoRoot);
}

export function resetPreference(opts: {
  repoRoot?: string;
  scope?: "global" | "project";
  role?: string;
}): SwarmDeckConfig {
  const targetPaths: string[] = [];
  if (opts.scope === "project") {
    if (opts.repoRoot) targetPaths.push(getProjectConfigPath(opts.repoRoot));
  } else if (opts.scope === "global") {
    targetPaths.push(getGlobalConfigPath());
  } else {
    targetPaths.push(getGlobalConfigPath());
    if (opts.repoRoot) targetPaths.push(getProjectConfigPath(opts.repoRoot));
  }

  const role = opts.role?.trim().toLowerCase();
  for (const filePath of targetPaths) {
    if (!fs.existsSync(filePath)) continue;
    const cfg = readConfigFile(filePath);
    if (!role) {
      delete cfg.default;
      delete cfg.roles;
    } else if (role === "default") {
      delete cfg.default;
    } else if (cfg.roles) {
      delete cfg.roles[role];
      if (Object.keys(cfg.roles).length === 0) {
        delete cfg.roles;
      }
    }
    cfg.updatedAt = new Date().toISOString();
    writeConfigFile(filePath, cfg);
  }
  return loadConfig(opts.repoRoot);
}

function scoreOption(opt: ModelOption, queryLower: string, preferredRunner?: RunnerKind): number {
  if (preferredRunner && opt.runner !== preferredRunner) return -1;

  let score = 0;
  const modelLower = opt.model.toLowerCase();
  const labelLower = opt.label.toLowerCase();
  const aliasesLower = opt.aliases.map((a) => a.toLowerCase());

  if (modelLower === queryLower) score += 1000;
  else if (aliasesLower.includes(queryLower)) score += 850;
  else if (labelLower === queryLower) score += 800;

  if (modelLower.includes(queryLower) || queryLower.includes(modelLower)) score += 450;
  if (labelLower.includes(queryLower)) score += 380;
  if (aliasesLower.some((a) => a.includes(queryLower) || queryLower.includes(a))) score += 350;

  // 多词元匹配（如 "codex mini"、"智谱 轻量"）
  const tokens = queryLower.split(/[\s,，/+-]+/).filter((t) => t.length >= 2);
  if (tokens.length > 1) {
    let hits = 0;
    const haystack = `${opt.runner} ${modelLower} ${labelLower} ${aliasesLower.join(" ")}`;
    for (const tok of tokens) {
      if (haystack.includes(tok)) hits += 1;
    }
    if (hits === tokens.length) score += 420;
    else if (hits > 0) score += hits * 110;
  }

  // 档位词匹配
  if (/(便宜|省钱|低成本|cheap|轻量|最便宜|经济)/i.test(queryLower) && opt.tier === "cheap") {
    score += 320;
  } else if (/(最强|强模型|旗舰|推理|strong|best|smart)/i.test(queryLower) && opt.tier === "strong") {
    score += 320;
  } else if (/(均衡|平衡|balanced|默认)/i.test(queryLower) && opt.tier === "balanced") {
    score += 320;
  }

  // 若正文提到智能体名
  if (queryLower.includes(opt.runner)) score += 180;
  if (queryLower.includes("智谱") && opt.runner === "zcode") score += 180;
  if (queryLower.includes("深度求索") && opt.runner === "deepseekharness") score += 180;

  if (score > 0) {
    if (opt.installed) score += 120;
    if (opt.source === "local-config") score += 40;
  }
  return score;
}

export async function resolveModel(opts: {
  repoRoot?: string;
  query?: string;
  runner?: RunnerKind;
  model?: string;
  role?: string;
}): Promise<ModelResolution> {
  const catalog = await buildModelCatalog();
  const preferredRunner = opts.runner;

  // mock / custom 若显式指定则直接放行
  if ((preferredRunner === "mock" || preferredRunner === "custom") && !opts.query) {
    const modelName = opts.model || (preferredRunner === "mock" ? "mock-v1" : "custom-default");
    return {
      matched: true,
      runner: preferredRunner,
      model: modelName,
      label: `${modelName} (${preferredRunner})`,
      tier: "cheap",
      isDefaultCheap: false,
      source: "explicit",
      candidates: catalog.slice(0, 5),
    };
  }

  // 1. 显式传了 model
  if (opts.model && opts.model.trim()) {
    const modelStr = opts.model.trim();
    const exact = catalog.find(
      (o) =>
        o.model.toLowerCase() === modelStr.toLowerCase() &&
        (!preferredRunner || o.runner === preferredRunner),
    );
    const chosen: ModelOption = exact ?? {
      runner: preferredRunner || "claude",
      model: modelStr,
      label: `${modelStr} (${preferredRunner || "custom"})`,
      tier: inferTier(modelStr),
      aliases: [],
      source: "builtin",
      installed: true,
    };
    return {
      matched: true,
      runner: chosen.runner,
      model: chosen.model,
      label: chosen.label,
      tier: chosen.tier,
      isDefaultCheap: false,
      source: "explicit",
      candidates: [chosen, ...catalog.filter((c) => c.model !== chosen.model).slice(0, 4)],
    };
  }

  // 2. 传了自然语言 query
  if (opts.query && opts.query.trim()) {
    const q = opts.query.trim().toLowerCase();
    const scored = catalog
      .map((opt) => ({ opt, score: scoreOption(opt, q, preferredRunner) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);

    if (scored.length > 0) {
      const top = scored[0].opt;
      return {
        matched: true,
        runner: top.runner,
        model: top.model,
        label: top.label,
        tier: top.tier,
        isDefaultCheap: false,
        source: "explicit",
        candidates: scored.slice(0, 5).map((s) => s.opt),
      };
    }

    // 未命中任何词时，降级到默认便宜模型并标明 matched: false
    const fallbackPool = catalog.filter(
      (o) => o.tier === "cheap" && (!preferredRunner || o.runner === preferredRunner),
    );
    const fallback =
      fallbackPool.find((o) => o.installed) || fallbackPool[0] || catalog[0];
    return {
      matched: false,
      runner: fallback.runner,
      model: fallback.model,
      label: fallback.label,
      tier: fallback.tier,
      isDefaultCheap: true,
      source: "auto-cheap",
      reminder: `未能精确匹配「${opts.query.trim()}」，已回退到便宜模型 ${fallback.label}（${fallback.runner}）。`,
      candidates: catalog.slice(0, 5),
    };
  }

  // 3. 无显式 model/query：依次查 role 偏好 -> default 偏好 -> auto-cheap
  const config = loadConfig(opts.repoRoot);
  const roleKey = opts.role?.trim().toLowerCase();
  if (roleKey && config.roles?.[roleKey]) {
    const pref = config.roles[roleKey];
    if (!preferredRunner || pref.runner === preferredRunner) {
      const found = catalog.find((o) => o.runner === pref.runner && o.model === pref.model);
      return {
        matched: true,
        runner: pref.runner,
        model: pref.model,
        label: pref.label || found?.label || `${pref.model} (${pref.runner})`,
        tier: pref.tier || found?.tier || inferTier(pref.model),
        isDefaultCheap: false,
        source: "role-pref",
        candidates: catalog.slice(0, 5),
      };
    }
  }

  if (config.default) {
    const pref = config.default;
    if (!preferredRunner || pref.runner === preferredRunner) {
      const found = catalog.find((o) => o.runner === pref.runner && o.model === pref.model);
      return {
        matched: true,
        runner: pref.runner,
        model: pref.model,
        label: pref.label || found?.label || `${pref.model} (${pref.runner})`,
        tier: pref.tier || found?.tier || inferTier(pref.model),
        isDefaultCheap: false,
        source: "default-pref",
        candidates: catalog.slice(0, 5),
      };
    }
  }

  // 4. 自动挑选本机已安装智能体的 cheap 便宜模型
  const cheapPool = catalog.filter(
    (o) => o.tier === "cheap" && (!preferredRunner || o.runner === preferredRunner),
  );
  const chosen =
    cheapPool.find((o) => o.installed && o.source === "local-config") ||
    cheapPool.find((o) => o.installed) ||
    cheapPool.find((o) => o.source === "local-config") ||
    cheapPool[0] ||
    catalog[0];

  return {
    matched: true,
    runner: chosen.runner,
    model: chosen.model,
    label: chosen.label,
    tier: chosen.tier,
    isDefaultCheap: true,
    source: "auto-cheap",
    reminder: `当前蜂群默认使用便宜模型 ${chosen.label}（${chosen.runner}），如需切换或永久记住常用模型，直接对我说「以后蜂群用某某模型」即可。`,
    candidates: cheapPool.slice(0, 5),
  };
}

export async function discoverModels(repoRoot?: string): Promise<{
  options: ModelOption[];
  config: SwarmDeckConfig;
  autoCheap: ModelResolution;
}> {
  const options = await buildModelCatalog();
  const config = loadConfig(repoRoot);
  const autoCheap = await resolveModel({ repoRoot });
  return { options, config, autoCheap };
}
