# SwarmDeck

> **Universal Multi-Agent Swarm Engine & Mission-Control Board for ZCode, Claude Code, Codex, and DeepSeek Harness**  
> 面向 ZCode / Claude Code / Codex / DeepSeek Harness 的通用多智能体蜂群引擎与实时指挥看板

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Zero Dependencies](https://img.shields.io/badge/Runtime_Deps-0-success)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**SwarmDeck** 借鉴自 **Google Antigravity（Gemini 反重力）** 的 `/swarm` 多智能体蜂群架构设计，并将其独立开源实现、跨工具解耦与极速可视化，带给 **ZCode / Claude Code / Codex / DeepSeek Harness** 等任意通用编码智能体：
- **零配置纯 Skill + 懒加载 Daemon**：任意 `swarmdeck` 命令自动按需拉起本机单实例后台引擎，无需手动起服务或配置数据库。
- **四大智能体自由混编**：在同一个蜂群中混编 `zcode`、`claude`、`codex`、`deepseekharness`（以及 `custom` / `mock`）。
- **自然语言模型匹配与便宜兜底**：自动只读探测本机模型，未配置时默认选用便宜模型并温和提醒；一句话即可永久记住偏好，无需手背模型 ID。
- **极速防长思考 5 大优化机制**：初始化自动注入精简仓库快照（省去成员盲目扫目录）、默认 `--speed fast` 极速模式、按角色自动分配 `effort`（Author 低思考快写 / Verifier 中等验货）、`sessionId` 增量续聊仅投递未读消息、单轮超时自动熔断发 `[timeout]` 告警。
- **独立 Git Worktree + 冲突预警**：每个 Author 自动获得独立 `git worktree` 与分支，实时统计 Diff 并预警跨成员文件冲突。
- **ZCode 侧栏自适应单文件看板**：内置 SSE 实时指挥看板，针对 360px 窄侧栏深度适配，支持实时秒表计时、慢思考提醒与一键降档 `effort`。

---

## 设计灵感（Inspiration）

SwarmDeck 的核心多智能体协作范式深受 **Google Antigravity（Gemini 反重力）** 原生 `/swarm` 架构启发：
- **Coordinator–Author–Verifier 角色分工**：Coordinator 专注拆解与调度，Author 写代码，只读 Verifier 进行对抗式验收；
- **共享 Append-Only 消息板与 `#seq` 序号引用**：以 `#4`、`#12` 引用历史消息替代长文本复读，大幅降低群体上下文开销；
- **`@mention` 门铃唤醒与零成本休眠**：点对点精确唤醒目标成员，空闲成员零 Token 消耗休眠等待；
- **Git Worktree 隔离与 Swarm 实时看板**：多作者并行修改互不踩踏，全局状态可视化可观测。

在此基础上，SwarmDeck 作为完全独立的开源实现，将这套优雅的蜂群范式从单一闭源宿主中解耦出来，通过标准 CLI + `SKILL.md` + 本机懒加载 Daemon，让任何终端 AI 编程工具都能开箱即用。

---

## 核心架构（Architecture）

```mermaid
flowchart LR
    U["用户 / Coordinator"] -->|"/swarm 协议"| CLI["swarmdeck CLI (swd)"]
    CLI -->|"ensureDaemon() 自动懒加载"| D["Local Daemon (127.0.0.1 + Token)"]
    D --> E["SwarmEngine + Stall Watchdog"]
    E --> S[("~/.swarmdeck/swarms/ JSON Store")]
    E --> W["Git Worktree Manager"]
    E -->|"SSE /api/events + REST"| B["单文件实时看板 (dist/index.html)"]
    E --> R1["zcode -p / --resume"]
    E --> R2["claude -p / --resume"]
    E --> R3["codex exec"]
    E --> R4["dsh --profile headless"]
```

---

## 借鉴自 Antigravity `/swarm` 与开源通用适配

| 能力维度 | Google Antigravity 原生 `/swarm` | **SwarmDeck（开源通用实现）** |
| :--- | :--- | :--- |
| **宿主与部署** | 绑定 Antigravity IDE 宿主环境 | **0 配置懒加载 Daemon**，任意终端 / CLI 工具开箱即用 |
| **多工具混编** | 面向 Antigravity 内置模型体系 | 原生支持 **ZCode / Claude / Codex / DeepSeek Harness** 混编 |
| **模型与成本控制** | 依赖宿主模型配额 | **自然语言模型匹配 + 便宜模型自动兜底**与角色级持久化 |
| **防长思考优化** | 依赖模型自身策略 | **5 大极速机制**（仓库快照、`--speed fast`、`effort` 分层、增量续聊、单轮超时熔断） |
| **全局进度同步** | 共享消息板 + 任务清单 | **0-Token Overview 进度板**，更新不唤醒任何 Worker |
| **卡死检测（Watchdog）** | 需由 `swarm_monitor` 辅助 Agent 巡检 | **代码级 Stall Watchdog**（每 10s 自动巡检，0 Token 成本） |
| **工作区隔离与冲突** | `share` / `branch` / `inherit` 工作区模式 | 自动管理 `git worktree` + **实时 Diff 与跨成员文件冲突预警** |
| **实时可视化看板** | 宿主内置侧栏 UI | 内置 **SSE 单文件看板**，自适应 ZCode 右侧 Live Browser Preview |

---

## 快速开始（Quick Start）

### 1. 安装与构建
```bash
git clone https://github.com/yyykinghh/swarmdeck.git
cd swarmdeck
npm install
npm run build
npm link   # 注册全局命令 swarmdeck 与 swd
```

### 2. 一键安装通用 `/swarm` 技能
将内置的 [`skill/SKILL.md`](./skill/SKILL.md) 安装到你使用的所有 AI 编程工具中：
```bash
# 安装到全部支持的目录（~/.zcode, ~/.claude, ~/.codex, ~/.dsh, ./.agents）
swarmdeck install-skill --target all

# 或按需指定单个工具
swarmdeck install-skill --target zcode
```

### 3. 环境自检（`doctor`）
```bash
swarmdeck doctor
```
自动探测本机 `zcode`、`claude`、`codex`、`dsh` 的可执行路径与配置状态。

### 4. 5 秒体验（使用内置零依赖 `--runner mock`）
无需任何真实 API Key，即可在任意 Git 仓库中体验完整蜂群调度与实时看板：
```bash
# 1. 初始化蜂群并自动在浏览器打开看板
swarmdeck init "Demo Swarm" --goal "演示多成员并行协作" --runner mock --open

# 2. 添加两个隔离 worktree 的成员
swarmdeck add alpha --workspace share --brief "WRITE_FILE:hello.txt:from alpha; POST:@beta hello.txt 已写入"
swarmdeck add beta  --workspace share --brief "POST:@coordinator [done] 已收到 @alpha 的通知"

# 3. 查看状态与实时看板
swarmdeck status
```

---

## 四大智能体适配器（Adapters）

| Runner (`--runner`) | 默认命令 | 无头执行与续聊机制 | 可用环境变量覆盖 |
| :--- | :--- | :--- | :--- |
| **`zcode`** | `zcode` | `zcode -p` 无头执行，原生支持 `--resume <sessionId>` | `SWARMDECK_ZCODE_BIN`、`SWARMDECK_ZCODE_MODEL_FLAG` |
| **`claude`** | `claude` | `claude -p --output-format stream-json` + `--resume`，支持 `MAX_THINKING_TOKENS` | `SWARMDECK_CLAUDE_BIN`、`SWARMDECK_CLAUDE_MAX_TURNS` |
| **`codex`** | `codex` | `codex exec --json` / `codex exec resume <thread_id>` + `-c model_reasoning_effort` | `SWARMDECK_CODEX_BIN` |
| **`deepseekharness`** | `dsh` | `dsh --profile headless` 无头执行 | `SWARMDECK_DSH_BIN`、`SWARMDECK_DSH_PROFILE`、`SWARMDECK_DSH_RESUME_FLAG`、`SWARMDECK_DSH_MODEL_FLAG` |
| **`custom`** | 自定义 | 通过命令行模板或 stdin 驱动任意 CLI | `SWARMDECK_CUSTOM_CMD`（支持 `{prompt}` / `{cwd}` / `{model}` / `{member}`） |
| **`mock`** | 内置 | 零依赖模拟 Worker（用于演示与 E2E 测试） | — |

---

## 自然语言指定与持久化便宜模型（Zero-Config Model Selection）

SwarmDeck 会自动只读扫描本机已安装的四大智能体配置（绝不读取任何 API Key / Token），并内置了「便宜 / 均衡 / 强力」三档模型目录与中英文别名。你**不需要手背英文模型 ID 或编辑任何配置文件**，直接用自然语言与 Coordinator 对话即可：

- **默认省钱兜底**：未配置偏好时，首次 `swarmdeck init` 自动选择本机已安装智能体的 `cheap` 便宜模型（如 `claude-haiku-4-5` / `gpt-5.4-mini` / `glm-4.5-air` / `deepseek-chat`），并在返回与看板中温和提醒。
- **一句话永久记住**：对 Coordinator 说 *“以后默认用 sonnet”* 或 *“以后验收用 codex mini”*，Coordinator 会自动调用 `swarmdeck model-pref set` 模糊匹配并持久化。
- **临时单次覆盖**：说 *“这次让后端用最强推理模型”*，Coordinator 会通过 `--model-query` 仅对当前成员生效，不污染全局偏好。

```bash
# 查看当前模型偏好（未配置时展示自动便宜兜底）
swarmdeck model-pref show

# 列出本机探测到的所有可用模型与档位
swarmdeck model-pref discover

# 自然语言模糊匹配并持久化（支持 global / project 与 default / author / verifier 角色）
swarmdeck model-pref set "sonnet"
swarmdeck model-pref set "codex mini" --role verifier

# 重置偏好，恢复自动便宜模型
swarmdeck model-pref reset
```

---

## 常用 CLI 命令速查

```bash
# 会话与成员管理
swarmdeck init "<title>" [--goal <g>] [--speed fast|balanced|deep] [--turn-timeout <sec>] [--no-open] [--json]  # 默认自动弹出看板
swarmdeck add <name> --workspace share --role author [--effort low|medium|high] --stdin
swarmdeck add <name> --tasks "api,web,docs" --workspace share --brief-file task.txt
swarmdeck status [--json]
swarmdeck model <name> <new-model> [--runner <kind>] [--effort low|medium|high]   # 原地热切模型/思考深度
swarmdeck wake <name> [--note <text>]
swarmdeck kill <name>                                  # 终止成员并清理 worktree

# 消息板与频道
swarmdeck post "<message>" [--channel <ch>] [--as <sender>]
swarmdeck read [--since <seq>] [--channel <ch>] [--limit <N>]
swarmdeck wait --since <seq> [--timeout 45]            # 长轮询等待，软超时不报错
swarmdeck channel <create|subscribe|unsubscribe|archive|list> [args...]
swarmdeck overview [--goal <text>] [--summary <text>]  # 0-Token 进度板更新
swarmdeck attach <filePath> [--caption <text>]         # 上传截图/日志附件

# Worktree Diff 与合并
swarmdeck diff [member] [--refresh] [--patch]
swarmdeck merge <member>

# 看板与 Daemon 管理
swarmdeck board [--open]
swarmdeck daemon <status|stop|logs>
```

> 提示：所有命令均支持 `--json` 结构化输出，方便被 AI Agent 或脚本直接解析；在 Windows PowerShell/cmd 下传递多行 `--brief` 时，建议使用 `--stdin` 或 `--brief-file`。

---

## 开源贡献（Contributing）

欢迎提交 Issue 与 PR！本地开发与验证命令：
```bash
npm run typecheck   # TypeScript 静态类型检查
npm run build       # 构建单文件看板 (dist/index.html) 与 CLI/Daemon (dist/cli.js, dist/daemon.js)
npm run test:smoke  # 运行端到端冒烟测试
```

## 致谢（Acknowledgements）

诚挚致敬 **Google Antigravity（Gemini 反重力）** 团队在 `/swarm` 多智能体蜂群协作协议、消息板 `#seq` 引用、门铃唤醒与工作区隔离上的开创性设计灵感。

本项目基于 [MIT License](./LICENSE) 开源。
