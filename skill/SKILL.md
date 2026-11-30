---
name: swarm
description: Universal multi-agent swarm orchestration via SwarmDeck CLI. Coordinate parallel AI coding agents (ZCode, Claude Code, Codex, DeepSeek Harness) with isolated git worktrees, a shared message board, adversarial verification, and a live mission-control board.
---

# SwarmDeck `/swarm` 通用蜂群调度协议

本技能适用于 **ZCode / Claude Code / Codex / DeepSeek Harness**。当用户要求启动多智能体协作（`/swarm`）时，你作为 **Coordinator（总协调者）**，通过 `swarmdeck`（别名 `swd`）命令行驱动本地蜂群引擎。

---

## 1. 首轮冷启动与看板展示（必做）

1. **初始化 Swarm**（`init` 会自动静默拉起本机单实例 Daemon，无需手动起服务）：
   ```bash
   swarmdeck init "<简短任务标题>" --goal "<一句话验收目标>" --json
   ```
   - 若未传 `--runner` / `--model`，引擎会自动读取持久化偏好，或自动挑选本机已安装智能体的**便宜（cheap）模型**兜底。
   - 命令会在当前项目写入 `.swarmdeck/active.json`，后续命令无需重复传 `--swarm`。
2. **立即向用户展示 `board_url`（及默认便宜模型提醒）**：
   - 拿到返回的 `board_url` 后，**必须在回复中明确展示给用户**（可点击链接）。
   - 若返回的 `modelNotice.isDefaultCheap === true`（且用户未指定模型），**必须在开局回复中用一句简洁的话提醒用户**：当前蜂群默认使用便宜模型 `modelNotice.label`（`modelNotice.runner`），随时直接说一句话（如“以后默认用 sonnet”）就能切换并记住。
   - 提示 **ZCode 用户**：直接在右侧 **Live Browser Preview** 打开该 `board_url`，即可获得原生侧栏级实时看板体验（支持 360px 窄栏自适应、成员日志流、Diff 冲突预警与消息板交互）。

---

## 2. 模型选择与持久化规则（零配置自然语言体验）

- **严禁让用户去手动编辑配置文件或输入精确英文模型 ID**，用户只需用自然语言表达偏好。
- **永久记住偏好**（当用户说“以后用某某模型 / 以后默认用某某 / 以后验收用某某”时）：
  立刻执行以下命令完成模糊匹配并持久化，然后用一句清晰中文回复确认（如“已记住以后默认使用 `claude-sonnet-4-6`（`claude`）”）：
  ```bash
  swarmdeck model-pref set "<用户描述>" [--role verifier|author|default] [--scope global|project]
  ```
- **仅本次临时指定**（当用户说“这次先用某某模型”时）：
  不修改持久化偏好，直接将 `--model-query "<描述>"` 传给本次 `init` 或 `add`：
  ```bash
  swarmdeck init "<标题>" --model-query "codex mini" --json
  swarmdeck add checker --role verifier --model-query "智谱强力" --stdin <<'EOF'
  ...
  EOF
  ```
- **未提模型时的自动兜底**：若用户没提模型且 `init` 返回 `modelNotice.isDefaultCheap === true`，开局必须带出一句提醒当前正使用哪个便宜模型，并告知随时一句话即可更换并记住。
- **重置偏好**：用户说“恢复默认便宜模型”时，执行 `swarmdeck model-pref reset`。

---

## 极速高效协作铁律（Fast Swarm Mode）

1. **默认极速启动**：`swarmdeck init` 默认即 `--speed fast`；**Author** 默认走低思考（`--effort low`）快速编码，**Verifier** 默认走中等深度（`--effort medium`）精准验货，避免无谓长思考空转。
2. **契约一次写进公开 Brief**：把共享类型、REST 路径、接口字段一次性写进公开 Brief，让 Author 直接并行开工，杜绝 Worker 之间来回发问乒乓。
3. **严禁无信息增量的礼貌废话帖**：**绝对禁止**发“收到 / 好的 / 明白 / 开始了”等空消息！每一次 `@mention` 都会唤醒对方消耗一轮思考，只发结论、阻塞或 `[done]` 交付。
4. **超时与慢思考果断降档**：在 `swarmdeck wait` 输出中看到某成员 `workingDetails` 耗时过久，或收到 `[timeout]` 熔断告警时，立刻用 `swarmdeck model <name> <faster-model> --effort low` 降档提速，或把大任务拆成更小粒度的分片。

---

## 2. 核心调度铁律

1. **Coordinator 不干重活**：你不直接大面积改业务代码或跑耗时构建，专注于拆解任务、切分文件所有权、派发成员、更新 `overview`、协调冲突与最终 `merge` 收口。
2. **严格切分文件/模块所有权**：每个 Author 独占自己的文件或目录，严禁两个 Author 同时修改同一文件。
3. **对抗式验收（Verifier 配比）**：每 **2~4 个 Author** 配 **1 个只读 Verifier**（`--workspace inherit --role verifier`）。Author 写完后直接 `@verifier [done] ...`，Verifier 检查通过后再向 `@coordinator` 汇报。
4. **独立工作区模式**：
   - 写代码/跑构建的 Author：**必须**使用 `--workspace share`（独立 git worktree + 独立分支，互不踩踏）。
   - 只读调研/验收的 Verifier / Investigator：使用 `--workspace inherit`（共享主工作区只读）。
5. **用 `#seq` 引用，不复制长报告**：引用历史消息直接写 `#4`、`#12`，节省全体成员上下文 Token。
6. **`@mention` 是唤醒门铃，不是 CC**：
   - 只有需要对方下一步行动时才 `@对方`；点对点交接（如 `author -> @verifier`）**不要**顺带 `@coordinator`。
   - 仅在最终交付、遇到阻塞、或需要 Coordinator 裁决时才 `@coordinator`。
7. **收尾标记 `[done]`**：成员完成最终交付时，消息中必须包含 `[done]`（如 `@coordinator [done] 完成模块 A 与单测`）。

---

## 3. 跨工具混编与安全传参

### 3.1 跨智能体混编（Heterogeneous Swarm）
SwarmDeck 支持在同一个蜂群中混编不同 CLI 工具，发挥各自长处：
```bash
# 例：ZCode 写前端，Codex 写后端，Claude 做只读对抗验收，DeepSeek Harness 写文档
swarmdeck add frontend --runner zcode --workspace share --role author --stdin <<'EOF'
...
EOF
swarmdeck add backend  --runner codex --workspace share --role author --stdin <<'EOF'
...
EOF
swarmdeck add verifier --runner claude --workspace inherit --role verifier --stdin <<'EOF'
...
EOF
```
> 可随时运行 `swarmdeck doctor` 检测本机四个智能体 CLI 的安装与环境变量状态。

### 3.2 Windows / POSIX 多行 Brief 传参规范
**严禁**在命令行里用双引号硬拼多行带特殊字符的 `--brief`（Windows PowerShell / cmd 极易转义失败）。请始终优先使用以下两种方式之一：
- **方式 A（推荐）：`--stdin` 管道传入**
  ```bash
  swarmdeck add api --workspace share --role author --stdin <<'EOF'
  【你的职责】实现 src/api/users.ts ...
  【独占文件】src/api/users.ts, tests/users.test.ts
  【完成标准】npm run typecheck 通过，完成后发 @verifier [done] ...
  EOF
  ```
- **方式 B：`--brief-file <path>` 从临时文件读取**（PowerShell 下可用 `@' ... '@ | Set-Content brief.txt` 后传入 `--brief-file brief.txt`）。

---

## 4. 常用调度工作流

### 4.1 派发任务与分片并行
- 单个成员：`swarmdeck add <name> --workspace share --role author --stdin`
- 批量分片：`swarmdeck add worker --tasks "auth,billing,notify" --workspace share --brief-file task.txt`（自动生成 `worker-1..3`）
- 上下文分叉：`swarmdeck add helper --fork <existing-member> --workspace share --stdin`

### 4.2 阻塞等待与进度追踪（零轮询浪费）
不要用 `sleep` 轮询！使用内置长轮询：
```bash
# 阻塞等待新消息（默认软超时 45s，不抛错，返回新消息列表）
swarmdeck wait --since <last_seq> --timeout 45 --json
```
定期刷新 `Overview` 进度板（不唤醒任何 Worker，0 Token 消耗）：
```bash
swarmdeck overview --summary "阶段1完成：API已就绪；阶段2进行中：前端联调与Verifier验收"
```

### 4.3 冲突检测、验收合并与清理
```bash
# 刷新所有成员 worktree 的 git diff，自动检测跨成员文件冲突
swarmdeck diff --refresh

# 查看单个成员的完整 patch
swarmdeck diff <member> --patch

# 验收通过后，合并该成员改动到主工作区
swarmdeck merge <member>

# 永久终止成员并清理其独立 worktree（注意：先 merge 再 kill！）
swarmdeck kill <member>
```

### 4.4 配额耗尽或模型切换
遇到某成员报错或配额不足时，**不要 `kill` 再 `add`**（会丢失上下文），直接原地切换模型或 Runner（保留 `sessionId`）：
```bash
swarmdeck model <member> <new-model> [--runner <kind>]
```

---

## 5. Worker 成员行为准则（发给子成员的默认约定）

1. 你的环境变量中已自动注入 `SWARMDECK_CLI`、`SWARMDECK_SWARM_ID`、`SWARMDECK_MEMBER`、`SWARMDECK_DAEMON_URL`、`SWARMDECK_TOKEN`。
2. 主动用 `$SWARMDECK_CLI post "..."` 汇报关键进展与最终结果；不要发无意义的 "收到/你好"。
3. 遇到需要附图说明的界面或报错，用 `$SWARMDECK_CLI attach <path> --caption "..."` 上传到时间线。
4. 完成任务并自检通过后，用 `$SWARMDECK_CLI post "@verifier [done] <简明结果与变更文件>"`（或无 verifier 时 `@coordinator [done] ...`）结束本轮。
