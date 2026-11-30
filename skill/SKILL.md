---
name: swarm
description: Universal multi-agent swarm orchestration via SwarmDeck CLI. Coordinate parallel AI coding agents (ZCode, Claude Code, Codex, DeepSeek Harness) with isolated git worktrees, a shared message board, adversarial verification, and a live mission-control board.
---

# SwarmDeck `/swarm` 通用蜂群调度协议

本技能适用于 **ZCode / Claude Code / Codex / DeepSeek Harness**。当用户触发 `/swarm` 启动多智能体协作时，你作为 **Coordinator（总协调者）**，通过 `swarmdeck`（别名 `swd`）命令行驱动本地蜂群引擎。

---

## 1. 30 秒极速冷启动（严格按顺序，绝不绕弯！）

**重要防呆红线（先看这 3 条，避免白等几分钟）：**
- **不要**先跑一堆 `doctor` / `model-pref` / `daemon status` 浪费轮次，直接执行第 1 步 `swarmdeck init`（它会自动静默拉起 Daemon、自动识别本机已安装的 ZCode 桌面端内置 `zcode.cjs` / Claude / Codex / DSH、并自动选择便宜模型）。
- **不要**因为当前目录是空目录或不是 Git 仓库而纠结：引擎会在创建 `--workspace share` 时**自动初始化 Git 与空提交**。
- **严禁全盘递归搜索可执行文件**：如果真的发生所有 Runner 均不可用，直接把报错告诉用户并结束本轮，绝不扫描磁盘。

### 第 1 步：初始化蜂群（1 条命令，自动弹出实时看板）
```bash
swarmdeck init "<简短任务标题>" --goal "<一句话验收目标>" --json
```
- 命令会自动写入 `.swarmdeck/active.json` 并**默认自动弹出本机实时看板**（无需用户开口要，也绝对不要把“打开看板”当成一个任务去分配！仅在无头服务器/静默脚本下才传 `--no-open`）。
- 从返回 JSON 中提取 `board_url` 与 `modelNotice`。

### 第 2 步：立即派发全部初始成员
- **多行 Brief 跨平台安全传参（极重要！Windows PowerShell 不支持 `<<'EOF'`）**：
  - 短任务：直接用单行 `--brief "..."`；
  - 长任务：**先用你的写文件工具把 Brief 写到 `.swarmdeck/brief-<name>.txt`**，然后传 `--brief-file .swarmdeck/brief-<name>.txt`（Windows / macOS / Linux 100% 无转义报错！）。
- 示例：
  ```bash
  swarmdeck add ui --workspace worktree --role author --brief-file .swarmdeck/brief-ui.txt --json
  swarmdeck add logic --workspace worktree --role author --brief-file .swarmdeck/brief-logic.txt --json
  # Verifier 强烈推荐加 --standby：0 Token 静默待命，等 Author 发 @verifier [done] 后自动唤醒验收
  swarmdeck add verifier --workspace inherit --role verifier --standby --brief-file .swarmdeck/brief-verifier.txt --json
  ```
- **工作区语义说明（切勿混淆）**：
  - `--workspace worktree`（等同 `--workspace share`）：为每个 Author **单独创建独立的 Git Worktree 目录和分支**（`.swarmdeck/worktrees/<swarmId>/<name>`），不是共享主目录，防止并行写代码冲突；完成后由 Coordinator 依次 `swarmdeck merge <name>` 合回主目录。
  - `--workspace inherit`：共用主工作区，适合 Verifier/只读调研员。若需在合并前验收 Author 的改动，Verifier 可直接执行 `swarmdeck diff <member> --patch` 或读取 `swarmdeck status --json` 中各 Author 的 `workspacePath` 目录。

### 第 3 步：先向用户亮出看板链接，再等待进度
- 拿到 `board_url` 并加完首批成员后，**立刻回复用户**以下 3 点：
  1. 展示可点击的 `board_url`，并提示 **ZCode 用户**可直接在右侧 **Live Browser Preview** 打开该链接实时围观；
  2. 若 `modelNotice.isDefaultCheap === true` 且用户未指定模型，**顺嘴用一句话提醒**：当前蜂群默认使用便宜模型 `modelNotice.label`（`modelNotice.runner`），以后想换或永久记住只需直接说一句（如“以后默认用 sonnet”）；
  3. 简短列出成员分工（谁负责哪些文件、谁做 Verifier）。

---

## 2. 自然语言模型偏好与持久化（零配置体验）

- **严禁让用户手动编辑配置文件或手背英文模型 ID**，用户只需用自然语言说话。
- **永久记住偏好**（当用户说“以后用某某模型 / 以后默认用某某 / 以后验收用某某”时）：
  ```bash
  swarmdeck model-pref set "<用户原话关键词>" [--role default|author|verifier] [--scope global|project] --json
  ```
  执行后用一句简洁中文向用户确认已匹配并记住的模型。
- **仅本次临时指定**（当用户说“这次先用某某模型”时）：
  不改持久化偏好，直接在本次 `init` 或 `add` 时加 `--model-query "<用户描述>"`。
- **恢复默认便宜模型**：执行 `swarmdeck model-pref reset`。

---

## 3. 极速高效协作铁律（Fast Swarm Mode）

1. **默认极速启动**：`swarmdeck init` 默认即为 `--speed fast`；Author 自动配低思考（`--effort low`）快速编码，Verifier 自动配中等深度（`--effort medium`）精准验货。
2. **契约一次写进公开 Brief**：把共享文件名、函数签名、DOM ID 或接口路径一次性写进 Brief，让多个 Author 零沟通直接并行开写，杜绝 Worker 间问答乒乓。
3. **严禁无信息增量的礼貌废话帖**：**绝对禁止**发“收到 / 好的 / 明白 / 马上开始”等空消息！每一次 `@mention` 都会唤醒对方消耗一轮推理，只发交付成果、阻塞问题或 `[done]`。
4. **超时与慢思考果断降档**：在 `swarmdeck wait` 输出中看到某成员 `workingDetails` 耗时过久，或收到 `[timeout]` 熔断告警时，立刻用 `swarmdeck model <name> <faster-model> --effort low` 降档提速，或把大任务拆小。

---

## 4. 核心调度纪律

1. **Coordinator 不干重活**：你不亲自大面积写业务代码或跑耗时测试，专注于拆解任务、切分文件所有权、派发成员、更新 `overview`、合并 worktree 与收口汇报。
2. **严格切分文件所有权**：每个 Author 独占自己的文件或目录，严禁两个 Author 修改同一文件。
3. **对抗式验收（Verifier 配比）**：每 **2~4 个 Author** 配 **1 个只读 Verifier**（`--workspace inherit --role verifier`）。Author 完成后直接 `@verifier [done] ...`，Verifier 检查通过后再 `@coordinator [done] ...`。
4. **引用 `#seq` 而非粘贴长文**：通知对方复核时直接写 `@verifier 复核 #2 和 #4`，不复制粘贴报告全文。
5. **`@mention` 是唤醒门铃，不是 CC**：点对点交接（如 `author -> @verifier`）不要顺带 `@coordinator`；仅最终交付或遇阻裁决时 `@coordinator`。
6. **合并顺序**：验收通过后先 `swarmdeck merge <member>` 合回主工作区，再 `swarmdeck kill <member>` 清理 worktree（`kill` 会永久删除独立 worktree 目录）。

---

## 5. 监控、合流与常用命令速查

```bash
# 长轮询等待新消息（软超时 45s 不抛错，同时返回正在工作成员耗时与最新日志）
swarmdeck wait --since <last_seq> --timeout 45 --json

# 查看全局状态与看板链接
swarmdeck status --json

# 0-Token 更新看板 Overview 进度摘要（不唤醒任何 Worker）
swarmdeck overview --summary "阶段 1 完成：页面与逻辑就绪；阶段 2：Verifier 验收中"

# 刷新所有 worktree 的 diff 并检测跨成员文件冲突
swarmdeck diff --refresh --json

# 合并某个 Author 的独立分支回主工作区，然后清理 worktree
swarmdeck merge <member>
swarmdeck kill <member>

# 遇报错/配额耗尽时原地热切模型或降思考深度（保留上下文，不要 kill 重建）
swarmdeck model <member> <new-model> [--runner <kind>] [--effort low|medium|high]

# 排查本机智能体安装状态（仅在启动报错时执行）
swarmdeck doctor --json
```

---

## 6. Worker 成员默认约定

1. 引擎会自动向 Worker 注入 `SWARMDECK_CLI`、`SWARMDECK_SWARM_ID`、`SWARMDECK_MEMBER`、`SWARMDECK_DAEMON_URL`、`SWARMDECK_TOKEN`。
2. 直接修改自己独占的文件并做最小聚焦验证，完成后执行 `$SWARMDECK_CLI post "@verifier [done] <简明结果与改动文件>"`（无 verifier 时发 `@coordinator [done] ...`）。
3. 如需在看板时间线附运行截图，执行 `$SWARMDECK_CLI attach <image-path> --caption "<说明>"`。
