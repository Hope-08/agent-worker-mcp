# agent-worker-mcp

English | [简体中文](./README.zh-CN.md)

A unified, lightweight MCP control plane to orchestrate local **ZCode** and **WorkBuddy / CodeBuddy** coding agents with **detached worker survival**, **`auto_worktree` lifecycle management**, **Git checkpoint diff & path policy gates**, **automatic ZCode Project creation**, and **zero-polling `wait` wakeups**.

## Key Capabilities

| Capability | Design |
| --- | --- |
| **Unified Multi-Provider Control** | Single MCP entrypoint (`agent_start` with `provider: "zcode" \| "workbuddy"`) backed by a shared SQLite state machine, PID reuse protection, and provider adapters. |
| **Managed `auto_worktree` Isolation** | Pass `auto_worktree: true` on `agent_start` to auto-create an isolated git worktree + branch (`awm/<task>-<id>`), and clean up safely via `agent_cleanup_worktree` (blocks removal if dirty or unmerged unless `force: true`). |
| **Git Checkpoint & Diff Policy Gates** | Captures a non-intrusive pre-task tree snapshot (`GIT_INDEX_FILE` + `git write-tree`, preserving pre-existing dirty edits) and verifies `files_changed`, `diff_stat`, and `allowed_paths` / `forbidden_paths` violations upon completion. |
| **Automatic ZCode Project Binding** | `agent_start` defaults to `ensure_project: true` for ZCode, automatically reusing or creating the local ZCode Desktop Project in `tasks-index.sqlite` and adopting unassigned tasks under that root. |
| **Unified Cross-Client Observability** | `agent_list_sessions` and `agent_inspect_session` join `state.sqlite`, `~/.zcode/cli/db/db.sqlite`, `~/.zcode/v2/tasks-index.sqlite`, and WorkBuddy `~/.workbuddy-worker` / `~/.workbuddy-ai` JSONL transcripts. |
| **Zero-Polling `wait` Wakeup** | Background `agent-worker-mcp wait <task_id>` streams progress + 60s heartbeats to `stderr` and exits with pure JSON on `stdout` + OS desktop notification. |

## Requirements

- **Node.js `>= 22.18.0`** (uses built-in `node:sqlite`, zero native C++ addons)
- **ZCode** (`zcode` / ZCode Desktop) and/or **CodeBuddy CLI** (`@tencent-ai/codebuddy-code`) signed in locally:
  - For WorkBuddy/CodeBuddy isolated login:
    ```powershell
    $env:CODEBUDDY_CONFIG_DIR="$env:USERPROFILE\.workbuddy-worker"
    npx -y @tencent-ai/codebuddy-code
    # run /login then /exit
    ```

## Quick Start

```bash
npm install
npm run build
npm link
```

Configure in your MCP client:

```json
{
  "mcpServers": {
    "agent-worker": {
      "command": "agent-worker-mcp"
    }
  }
}
```

Optional environment variables:

- `AGENT_WORKER_MCP_DATA_DIR`: Override state DB, logs, and auto-worktree directory (defaults to `~/.agent-worker-mcp`).
- `WORKBUDDY_WORKER_CONFIG_DIR` / `CODEBUDDY_CONFIG_DIR`: Override isolated CodeBuddy/WorkBuddy auth & session config directory (defaults to `~/.workbuddy-worker` if present, else `~/.codebuddy`).
- `CODEBUDDY_CLI_PATH`: Explicit path to `@tencent-ai/codebuddy-code/bin/codebuddy`.
- `ZCODE_HOME` / `ZCODE_INSTALL_DIR`: Override ZCode data/install paths when customized.

## MCP Tools (12 Total)

- **Environment & Models**: `agent_doctor`, `agent_models`
- **ZCode Project Management**: `agent_list_projects`, `agent_create_project`
- **Task Execution & Lifecycle**: `agent_start`, `agent_continue`, `agent_reply`, `agent_cancel`, `agent_cleanup_worktree`
- **Unified Observability**: `agent_list_sessions`, `agent_inspect_session`, `agent_watch_session`

## Development

```bash
npm run typecheck
npm run build
npm test
```

## License

MIT — see [LICENSE](./LICENSE).
