# agent-worker-mcp

[English](./README.md) | 简体中文

一个统一的轻量级本地 Agent 编码编排控制面 MCP Server，支持从单一入口同时调度 **ZCode** 与 **WorkBuddy / CodeBuddy**，原生集成**独立 Worker 断连存活、`auto_worktree` 自动隔离与安全回收、Git Checkpoint 基线快照与路径门禁、ZCode 默认自动建项目、跨端联合观测以及零轮询 `wait` 完成唤醒**。

## 核心能力对比

| 能力维度 | 常见独立桥接做法 | `agent-worker-mcp` 的实现 |
| --- | --- | --- |
| **统一多端控制面** | ZCode、WorkBuddy 各配一套 MCP，状态互不相通 | 单一 MCP 入口（`agent_start` 指定 `provider: "zcode" \| "workbuddy"`），底层共用 SQLite 状态机、进程锁与唤醒机制 |
| **`auto_worktree` 自动隔离** | 需要调用方手动创建/清理 Git worktree，容易遗留孤儿分支 | `agent_start` 支持 `auto_worktree: true` 自动创建独立工作区与分支（`awm/<task>-<id>`），验收后由 `agent_cleanup_worktree` 安全回收（脏目录或未合入提交默认拦截） |
| **Git Checkpoint 与路径硬门禁** | `allowed_paths` / `forbidden_paths` 仅写进 Prompt 靠模型自觉 | 启动前用独立临时索引（`GIT_INDEX_FILE` + `git write-tree`）捕获零污染基线（不把已有脏改动算作 Worker 修改），结束后自动核验真实 `files_changed` 与违规路径 |
| **ZCode 默认自动建项目** | 派发任务后在 ZCode 桌面端里游离（`project_id = null`） | ZCode 任务默认开启 `ensure_project: true`，在 `tasks-index.sqlite` 自动复用或创建 ZCode Project、认领同目录未归属历史任务并绑定 `project_id` |
| **跨端联合实时观测** | 只能查自己发起的任务，桌面端/CLI 会话黑盒不可见 | 联合观测 `state.sqlite`、ZCode `db.sqlite` / `tasks-index.sqlite` 与 WorkBuddy `~/.workbuddy-worker` / `~/.workbuddy-ai` JSONL 会话日志 |
| **MCP 重启存活与防误杀** | 重载 MCP 时子进程被杀，Windows PID 复用导致 `cancel` 死锁 | Worker 以 `detached` 进程独立运行，结合 OS 进程创建时间戳（Windows `StartTime` Ticks / POSIX `ps lstart`）精确防误杀 |
| **零轮询 `wait` 唤醒** | 靠 Agent 反复轮询消耗大量 Token | 后台执行 `agent-worker-mcp wait <task_id>`，`stderr` 输出实时进度与 60s 心跳，完成或等待交互时向 `stdout` 输出纯净 JSON 并弹出系统通知 |

---

## 环境要求

- **Node.js `>= 22.18.0`**（使用内置 `node:sqlite`，零 C++ 原生编译依赖）
- **Git**（用于 `auto_worktree` 与 Git Checkpoint Diff 校验）
- 按你要使用的 Provider 准备对应的本地运行环境：
  - **ZCode**：本机已安装并登录 **ZCode Desktop** 或 ZCode CLI
  - **WorkBuddy / CodeBuddy**：需要完成下方的**独立 CLI 登录与默认模型配置**（非常关键）

---

## WorkBuddy / CodeBuddy 独立配置指南（必读）

### 为什么不能直接免配置复用 WorkBuddy 桌面端登录态？

WorkBuddy Desktop 客户端（`~/.workbuddy-ai`）对本地账号凭据启用了加密保护（`SidecarCredentialProtectionState`），只有桌面端主进程自己拉起的受控子进程才能解密使用；外部独立拉起的无头进程无法直接读取桌面端加密 Token。同时，WorkBuddy 安装包内自带的精简运行体（`codebuddy-lite-wb.mjs`）剔除了交互式终端 TUI，无法在终端里直接做 `/login`。

因此，需要给无头 Worker 配置一个**独立、合法的官方 CLI 认证目录**（推荐 `C:\Users\<你的用户名>\.workbuddy-worker`）：

### 第 1 步：完成独立目录官方 CLI 登录（只需一次）

在 PowerShell（或终端）中指定 `CODEBUDDY_CONFIG_DIR` 并启动官方 `@tencent-ai/codebuddy-code` CLI：

```powershell
$env:CODEBUDDY_CONFIG_DIR="$env:USERPROFILE\.workbuddy-worker"
npx -y @tencent-ai/codebuddy-code
```

进入交互界面后依次执行：
1. 输入 `/login`，按提示在弹出的浏览器中使用你的 WorkBuddy / CodeBuddy 账号完成授权登录。
2. 看到登录成功后，输入 `/exit` 退出。

> **建议（加快冷启动）**：也可以直接全局安装一次 `npm install -g @tencent-ai/codebuddy-code`；未全局安装时，`agent-worker-mcp` 会自动优先复用本机 `npx` 缓存中的 `@tencent-ai/codebuddy-code`（毫秒级启动），找不到时再回退 `npx.cmd`。

### 第 2 步：修改默认模型（避免默认扣积分）

官方 CLI 首次登录后的 `settings.json` 默认没有指定 `"model"`，会走到后端 `default-model`（例如 `glm-5.2`，**每次请求都会消耗积分**）。如果你希望默认使用 **0 积分模型**（如 `deepseek-v4.1-flash`），请执行以下命令或在配置文件中显式指定：

**方式一：命令行设置**

```powershell
$env:CODEBUDDY_CONFIG_DIR="$env:USERPROFILE\.workbuddy-worker"
npx -y @tencent-ai/codebuddy-code config set -g model deepseek-v4.1-flash
```

**方式二：直接编辑 `C:\Users\<你的用户名>\.workbuddy-worker\settings.json`**

```json
{
  "model": "deepseek-v4.1-flash",
  "trustedDirectories": [
    "C:/Users/<你的用户名>/.workbuddy-worker/**"
  ]
}
```

> 也可以在调用 `agent_start` 时通过 `model: { model_id: "..." }` 为单次任务临时覆盖模型，不影响全局默认设置。

---

## 快速安装与 MCP 接入

### 方式一：本地源码编译并全局链接（推荐）

```bash
git clone https://github.com/Hope-08/agent-worker-mcp.git
cd agent-worker-mcp
npm install
npm run build
npm link
```

或者直接从 GitHub 全局安装：

```bash
npm install -g github:Hope-08/agent-worker-mcp
```

在你的 MCP 客户端配置文件（例如 Antigravity `~/.gemini/config/mcp_config.json`、Claude Code、Codex、Cursor）中添加：

```json
{
  "mcpServers": {
    "agent-worker": {
      "command": "agent-worker-mcp",
      "env": {
        "ZCODE_WINDOWS_APP_INSTALL_DIR": "D:\\Program Files\\ZCode",
        "WORKBUDDY_WORKER_CONFIG_DIR": "C:\\Users\\<你的用户名>\\.workbuddy-worker"
      }
    }
  }
}
```

> **提示**：如果你只用 ZCode，可以省略 `WORKBUDDY_WORKER_CONFIG_DIR`；如果你只用 WorkBuddy，可以省略 `ZCODE_WINDOWS_APP_INSTALL_DIR`；若 `~/.workbuddy-worker` 目录存在，`agent-worker-mcp` 默认也会自动优先选用它。

### 方式二：直接用 `node` 启动（冷启动最快）

```json
{
  "mcpServers": {
    "agent-worker": {
      "command": "node",
      "args": ["F:\\idea-lab\\agent-worker-mcp\\dist\\index.js"],
      "env": {
        "WORKBUDDY_WORKER_CONFIG_DIR": "C:\\Users\\<你的用户名>\\.workbuddy-worker"
      }
    }
  }
}
```

### 环境变量一览

| 环境变量 | 作用与默认值 |
| --- | --- |
| `AGENT_WORKER_MCP_DATA_DIR` | 覆盖状态数据库 `state.sqlite`、Worker 日志与 `auto_worktree` 目录（默认 `~/.agent-worker-mcp`） |
| `WORKBUDDY_WORKER_CONFIG_DIR` / `CODEBUDDY_CONFIG_DIR` | 指定 WorkBuddy/CodeBuddy 无头 Worker 的独立认证与会话目录（默认存在 `~/.workbuddy-worker` 时用它，否则回退 `~/.codebuddy`） |
| `CODEBUDDY_CLI_PATH` | 显式指定 `@tencent-ai/codebuddy-code/bin/codebuddy` 入口文件路径 |
| `ZCODE_HOME` / `ZCODE_DATA_BASE_DIR` | 覆盖 ZCode `cli/db/db.sqlite` 与 `v2/tasks-index.sqlite` 所在基目录 |
| `ZCODE_INSTALL_DIR` / `ZCODE_WINDOWS_APP_INSTALL_DIR` | 显式指定 ZCode 安装根目录（非默认路径时使用） |

---

## MCP 工具清单（共 12 个）

全部工具入参均通过 Zod v4 `strictObject` 严格校验，并同时返回可读文本与 `structuredContent`。

### 1. 环境诊断与模型探测

| 工具名 | 说明 |
| --- | --- |
| `agent_doctor` | 联合检查本机 ZCode 与 WorkBuddy 运行时、配置目录、ZCode Project 索引状态、桌面客户端运行状态及活跃 Worker（绝不泄露任何 API Key / Token）。 |
| `agent_models` | 传 `provider: "zcode" \| "workbuddy"` 查询可用模型与推理/Effort 等级（ZCode 实时探测 `app-server`；WorkBuddy 返回内置模型别名与支持级别）。 |

### 2. 双端项目管理（ZCode & WorkBuddy）

| 工具名 | 说明 |
| --- | --- |
| `agent_list_projects` | 支持按 `provider: "zcode" \| "workbuddy" \| "all"`（默认 `"all"`）读取本地项目：ZCode 读取 `tasks-index.sqlite` 中的 `projects`，WorkBuddy 聚合扫描会话目录中的活跃工作区路径、会话数与最近活跃时间。 |
| `agent_create_project` | 支持 `provider: "zcode" \| "workbuddy" \| "both"`：`workbuddy` 模式下不依赖 ZCode，直接校验/创建本地目录（`create_directory: true`）并支持 `init_git: true` 初始化 Git 仓库；`zcode` / `both` 模式同时幂等注册进 ZCode `tasks-index.sqlite`。 |

### 3. 任务派发与生命周期控制

| 工具名 | 说明 |
| --- | --- |
| `agent_start` | 在独立分离 Worker 中启动结构化任务。核心参数：<br>• `provider`：`"zcode"`（默认）或 `"workbuddy"`<br>• `mode`：`"yolo"` / `"build"` / `"edit"` / `"plan"` / `"guarded"`（自动映射到对应端权限模式）<br>• `auto_worktree`：设为 `true` 时自动创建隔离 Git worktree 与分支（可配 `worktree_base_ref`），不可与 `worktree_path` 同时传入<br>• `ensure_project`：ZCode 默认 `true`，自动复用或创建 ZCode Project 并绑定 `project_id`（可选 `project_name`）<br>• `model`、`resume_session_id`、`allowed_paths`、`forbidden_paths`、`acceptance_criteria`、`test_commands` |
| `agent_continue` | 沿着已有任务绑定的 `session_id` 发送后续反馈、补充需求或切换 `model` / `mode` 继续执行（续跑前同样重新捕获当前 Git Checkpoint），支持 `operation_id` 幂等防重放。 |
| `agent_reply` | 响应处于 `waiting_input` 状态任务的权限确认（`decision: "allow" \| "deny"`）、方案审批（`approve_plan`）或用户输入表单（`answers`）。 |
| `agent_cancel` | 基于 OS 进程创建时间戳核验安全终止 Worker 与运行时进程树（防范 Windows PID 复用误杀），释放工作区互斥锁。 |
| `agent_cleanup_worktree` | 安全回收 `auto_worktree: true` 创建的临时 Git worktree 与分支。若工作区存在未提交改动或分支存在未合入 `HEAD` 的提交，默认拦截并返回提示（确认丢弃时传 `force: true`）。 |

### 4. 跨端联合实时观测

| 工具名 | 说明 |
| --- | --- |
| `agent_list_sessions` | 联合分页查询（`limit` / `offset`，支持按 `provider`、`workspace`、`project_id`、`active_only` 过滤）`agent-worker-mcp`、ZCode（Desktop/CLI）与 WorkBuddy（Desktop/CLI）的会话。 |
| `agent_inspect_session` | 通过 **`task_id` 或 `session_id` 任意之一** 获取完整实时状态：`provider`、`project_id`、`project_name`、`effective_state`、实时 PID 存活、Todo、最近工具调用、助手消息、待答复交互、**真实 Git `diff_summary` 与路径策略校验结果**，以及解析后的报告 JSON（25,000 字符响应预算保护）。 |
| `agent_watch_session` | 轻量短轮询（`<= 25s`，支持 `AbortSignal` 取消），适合无法运行后台命令的宿主环境。 |

---

## 交互边界与工作流设计

1. **ZCode 默认自动建项目 + 目录防误建边界**
   - 目录已存在时，`agent_start` 默认 `ensure_project: true`，零打扰自动复用或创建 ZCode Project 并认领同目录历史任务。
   - 目录尚不存在时，`agent_start` 拦截报错以防路径拼写错误静默生目录；`agent_create_project` 默认 `create_directory: false`，需先与用户确认路径后显式传 `create_directory: true`。
   - 新建项目且 ZCode Desktop 正在运行时，返回值会自动带上 `desktop_restart_recommended: true` 提示重启客户端以刷新侧边栏。
2. **默认 `wait` CLI 零轮询完成唤醒**
   - 调用 `agent_start` 或 `agent_continue` 后，推荐在后台执行：
     ```bash
     agent-worker-mcp wait <task_id_or_session_id> [--timeout 14400] [--idle-timeout 900] [--heartbeat 60] [--quiet] [--no-notify]
     ```
   - 默认 4 小时总上限（`--timeout 0` 不限墙钟时长）+ 900 秒空闲卡死看门狗；`stderr` 实时打印进度与 60s 心跳；到达终态或 `waiting_input` 时，向 `stdout` 输出纯净 JSON 快照并弹出系统桌面提醒（退出码 `0`；总超时或空闲卡死退出码 `124` 且附带 `next_action` 重挂提示，不会杀死后台任务；未找到退出码 `2`）。
3. **Git Checkpoint 与路径硬门禁**
   - 任务启动前捕获独立树快照，不污染用户 `.git/index`，也不会把任务前已存在的脏改动归咎于 Worker。
   - 任务结束后直接对比前后快照生成 `diff_summary`（`files_changed`、`diff_stat`、`policy_violations`、`passed_path_policy`），主控 Agent 可据此决定验收、继续修复或清理 worktree。

---

## 架构概览

```
MCP 客户端（Antigravity / Claude Code / Codex / Cursor）
   ├── stdio JSON-RPC ──► agent-worker-mcp（McpServer v2 + 内置 instructions）
   │     ├── Git Ops ──────────────► GIT_INDEX_FILE 临时快照、路径门禁、auto_worktree 托管
   │     ├── ZCode 项目管理 ───────► ~/.zcode/v2/tasks-index.sqlite（hosts / projects / project_roots / tasks）
   │     ├── 跨端联合观测 ─────────► state.sqlite + ZCode db.sqlite + WorkBuddy projects/*.jsonl
   │     └── 派发 / 取消 ──────────► 分离进程 node dist/worker.js <dataRoot> <taskId>
   │                                    ├── ZCode Adapter ─────► zcode.cjs app-server (--surface desktop)
   │                                    └── WorkBuddy Adapter ─► @tencent-ai/codebuddy-code (-p stream-json)
   └── 后台唤醒等待 ────► agent-worker-mcp wait <task_id>（stderr 实时进度 + 心跳，完结输出 stdout JSON）
```

## 本地开发与测试

```bash
npm run typecheck   # TypeScript 严格类型检查
npm run build       # 编译 src/ -> dist/
npm test            # 构建并运行单元测试与 MCP stdio 协议冒烟测试
```

## 开源协议

MIT — 详见 [LICENSE](./LICENSE)。
