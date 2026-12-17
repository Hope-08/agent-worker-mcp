# agent-worker-mcp

[English](./README.md) | 简体中文

一个统一的轻量级本地 Agent 编码编排控制面 MCP Server，支持同时调度 **ZCode** 与 **WorkBuddy / CodeBuddy**，集成**独立 Worker 进程断连存活、`auto_worktree` 自动隔离与安全回收、Git Checkpoint 基线快照与路径门禁、ZCode 自动建项目、跨端联合观测以及零轮询 `wait` 唤醒**。

## 核心能力

| 能力维度 | 实现方式 |
| --- | --- |
| **统一多端控制面** | 单 MCP 入口（`agent_start` 指定 `provider: "zcode" \| "workbuddy"`），底层共享 SQLite 状态机、Windows PID 防复用校验与 `wait` CLI，上层挂载轻量 Provider Adapter。 |
| **`auto_worktree` 生命周期托管** | `agent_start` 支持 `auto_worktree: true` 自动创建独立 Git worktree 与临时分支（`awm/<task>-<id>`），验收后通过 `agent_cleanup_worktree` 安全清理（存在未提交或未合入改动时自动拦截，除非显式 `force: true`）。 |
| **Git Checkpoint 与路径硬门禁** | 任务启动前使用独立临时索引（`GIT_INDEX_FILE` + `git write-tree`）捕获零污染工作区基线（不把已有脏改动算作 Worker 修改），结束后自动计算真实 `files_changed`、`diff_stat` 与 `allowed_paths` / `forbidden_paths` 违规校验。 |
| **ZCode 默认自动建项目** | ZCode 任务默认开启 `ensure_project: true`，自动在 `tasks-index.sqlite` 复用或创建对应 ZCode Project、认领同目录未归属历史任务并绑定 `project_id`。 |
| **全端联合实时观测** | `agent_list_sessions` 与 `agent_inspect_session` 联合查询 `state.sqlite`、ZCode `db.sqlite`/`tasks-index.sqlite` 以及 WorkBuddy `~/.workbuddy-worker` / `~/.workbuddy-ai` JSONL 会话日志。 |
| **零轮询 `wait` 完成唤醒** | 后台运行 `agent-worker-mcp wait <task_id>`，`stderr` 输出实时进度与 60s 心跳，完成或等待决策（`waiting_input`）时输出纯净 JSON 并触发系统桌面提醒。 |

## 环境要求

- **Node.js `>= 22.18.0`**（使用内置 `node:sqlite`，零 C++ 原生依赖）
- 本机已安装并登录 **ZCode**，以及（如使用 WorkBuddy）在独立目录完成官方 CLI `/login`：
  ```powershell
  $env:CODEBUDDY_CONFIG_DIR="$env:USERPROFILE\.workbuddy-worker"
  npx -y @tencent-ai/codebuddy-code
  # 输入 /login 完成浏览器授权后输入 /exit
  ```

## 快速开始

```bash
npm install
npm run build
npm link
```

在 MCP 客户端中配置：

```json
{
  "mcpServers": {
    "agent-worker": {
      "command": "agent-worker-mcp"
    }
  }
}
```

可选环境变量：

- `AGENT_WORKER_MCP_DATA_DIR`：覆盖状态库、日志与自动 worktree 存放目录（默认 `~/.agent-worker-mcp`）。
- `WORKBUDDY_WORKER_CONFIG_DIR` / `CODEBUDDY_CONFIG_DIR`：覆盖 WorkBuddy/CodeBuddy 独立登录配置目录（优先 `~/.workbuddy-worker`，否则回退 `~/.codebuddy`）。
- `CODEBUDDY_CLI_PATH`：显式指定 `@tencent-ai/codebuddy-code/bin/codebuddy` 路径。
- `ZCODE_HOME` / `ZCODE_INSTALL_DIR`：覆盖 ZCode 数据目录或安装路径。

## MCP 工具清单（共 12 个）

- **环境与模型**：`agent_doctor`、`agent_models`
- **ZCode 项目管理**：`agent_list_projects`、`agent_create_project`
- **任务派发与生命周期**：`agent_start`、`agent_continue`、`agent_reply`、`agent_cancel`、`agent_cleanup_worktree`
- **跨端实时观测**：`agent_list_sessions`、`agent_inspect_session`、`agent_watch_session`

## 本地开发与测试

```bash
npm run typecheck
npm run build
npm test
```

## 开源协议

MIT — 详见 [LICENSE](./LICENSE)。
