# agent-worker-mcp

English | [简体中文](./README.zh-CN.md)

A unified, lightweight MCP control plane to orchestrate local **ZCode** and **WorkBuddy / CodeBuddy** coding agents from a single entrypoint—featuring **detached worker survival**, **`auto_worktree` lifecycle management**, **Git checkpoint diff & path policy gates**, **automatic ZCode Project creation**, **cross-client observability**, and **zero-polling `wait` wakeups**.

## Why `agent-worker-mcp`?

| Capability | Typical Standalone Bridges | `agent-worker-mcp` |
| --- | --- | --- |
| **Unified Multi-Provider Control** | Separate MCP servers and siloed state per agent | Single MCP entrypoint (`agent_start` with `provider: "zcode" \| "workbuddy"`) backed by a shared SQLite state machine, execution locks, and provider adapters |
| **Managed `auto_worktree` Isolation** | Callers must manually create and clean up git worktrees | `agent_start` supports `auto_worktree: true` to provision an isolated worktree + branch (`awm/<task>-<id>`), and `agent_cleanup_worktree` cleans up safely (blocks if dirty or unmerged unless `force: true`) |
| **Git Checkpoint & Path Policy Gates** | `allowed_paths` / `forbidden_paths` are prompt-only hints | Captures a non-intrusive pre-task tree snapshot (`GIT_INDEX_FILE` + `git write-tree`, preserving pre-existing dirty edits) and verifies real `files_changed` & policy violations on completion |
| **Automatic ZCode Project Binding** | Delegated tasks sit detached (`project_id = null`) in ZCode Desktop | `agent_start` defaults to `ensure_project: true` for ZCode, automatically reusing or creating the ZCode Desktop Project in `tasks-index.sqlite` and adopting unassigned tasks under that root |
| **Unified Cross-Client Observability** | Isolated bridge DB hides Desktop/CLI sessions | Joins `state.sqlite`, `~/.zcode/cli/db/db.sqlite`, `~/.zcode/v2/tasks-index.sqlite`, and WorkBuddy `~/.workbuddy-worker` / `~/.workbuddy-ai` JSONL transcripts |
| **MCP Restart Survival & PID Safety** | Reloading MCP kills workers; recycled Windows PIDs deadlock cancel | Detached workers survive MCP reload; OS process start-time ticks (`StartTime` / `ps lstart`) guard against PID reuse |
| **Zero-Polling `wait` Wakeup** | Polling loops burn LLM tokens | Background `agent-worker-mcp wait <task_id>` streams progress + 60s heartbeats to `stderr` and exits with pure JSON on `stdout` + OS desktop toast |

---

## Requirements

- **Node.js `>= 22.18.0`** (uses built-in `node:sqlite`, zero native C++ addons)
- **Git** (required for `auto_worktree` and Git checkpoint diff verification)
- Local provider setup depending on which runtime(s) you use:
  - **ZCode**: Local **ZCode Desktop** or ZCode CLI installed and signed in
  - **WorkBuddy / CodeBuddy**: Complete the **isolated CLI login & default model setup** below

---

## WorkBuddy / CodeBuddy Setup Guide (Required)

### Why an isolated CLI login directory is needed

WorkBuddy Desktop (`~/.workbuddy-ai`) encrypts its local credentials with `SidecarCredentialProtectionState`, so only controlled sidecars spawned by the Desktop host can decrypt them. In addition, the bundled `codebuddy-lite-wb.mjs` inside the Desktop installer strips out the interactive terminal TUI needed for `/login`.

Therefore, headless workers should use an **isolated, official CLI config directory** (recommended: `C:\Users\<username>\.workbuddy-worker`):

### Step 1: One-time official CLI login

In PowerShell (or your terminal), set `CODEBUDDY_CONFIG_DIR` and launch `@tencent-ai/codebuddy-code`:

```powershell
$env:CODEBUDDY_CONFIG_DIR="$env:USERPROFILE\.workbuddy-worker"
npx -y @tencent-ai/codebuddy-code
```

Inside the interactive CLI:
1. Run `/login` and authorize with your WorkBuddy / CodeBuddy account in the browser.
2. Once signed in, run `/exit`.

> **Tip (faster cold starts):** Optionally install `npm install -g @tencent-ai/codebuddy-code`. Even without a global install, `agent-worker-mcp` automatically prefers the local `npx` cache before falling back to `npx.cmd`.

### Step 2: Set the default model (avoid unintended credit usage)

A fresh CLI config has no `"model"` set in `settings.json`, causing requests without `--model` to use `default-model` (e.g. `glm-5.2`, which consumes credits). To default to a **0-credit model** such as `deepseek-v4.1-flash`:

**Option A: CLI command**

```powershell
$env:CODEBUDDY_CONFIG_DIR="$env:USERPROFILE\.workbuddy-worker"
npx -y @tencent-ai/codebuddy-code config set -g model deepseek-v4.1-flash
```

**Option B: Edit `C:\Users\<username>\.workbuddy-worker\settings.json` directly**

```json
{
  "model": "deepseek-v4.1-flash",
  "trustedDirectories": [
    "C:/Users/<username>/.workbuddy-worker/**"
  ]
}
```

> You can also override the model per task via `agent_start(..., model: { model_id: "..." })` without changing the global default.

---

## Quick Start & MCP Configuration

### Option 1: Build from source & global link (recommended)

```bash
git clone https://github.com/Hope-08/agent-worker-mcp.git
cd agent-worker-mcp
npm install
npm run build
npm link
```

Or install directly from GitHub:

```bash
npm install -g github:Hope-08/agent-worker-mcp
```

Add to your MCP client configuration (e.g. Antigravity `~/.gemini/config/mcp_config.json`, Claude Code, Codex, Cursor):

```json
{
  "mcpServers": {
    "agent-worker": {
      "command": "agent-worker-mcp",
      "env": {
        "ZCODE_WINDOWS_APP_INSTALL_DIR": "D:\\Program Files\\ZCode",
        "WORKBUDDY_WORKER_CONFIG_DIR": "C:\\Users\\<username>\\.workbuddy-worker"
      }
    }
  }
}
```

> **Note:** Omit `WORKBUDDY_WORKER_CONFIG_DIR` if you only use ZCode, or omit `ZCODE_WINDOWS_APP_INSTALL_DIR` if you only use WorkBuddy. If `~/.workbuddy-worker` exists, `agent-worker-mcp` also auto-selects it by default.

### Option 2: Direct `node` invocation (fastest startup)

```json
{
  "mcpServers": {
    "agent-worker": {
      "command": "node",
      "args": ["F:\\idea-lab\\agent-worker-mcp\\dist\\index.js"],
      "env": {
        "WORKBUDDY_WORKER_CONFIG_DIR": "C:\\Users\\<username>\\.workbuddy-worker"
      }
    }
  }
}
```

### Environment Variables

| Variable | Purpose & Default |
| --- | --- |
| `AGENT_WORKER_MCP_DATA_DIR` | Override directory for `state.sqlite`, worker logs, and `auto_worktree` checkouts (default: `~/.agent-worker-mcp`) |
| `WORKBUDDY_WORKER_CONFIG_DIR` / `CODEBUDDY_CONFIG_DIR` | Override isolated WorkBuddy/CodeBuddy auth & session directory (defaults to `~/.workbuddy-worker` if present, else `~/.codebuddy`) |
| `CODEBUDDY_CLI_PATH` | Explicit path to `@tencent-ai/codebuddy-code/bin/codebuddy` |
| `ZCODE_HOME` / `ZCODE_DATA_BASE_DIR` | Override base directory for ZCode's `cli/db/db.sqlite` and `v2/tasks-index.sqlite` |
| `ZCODE_INSTALL_DIR` / `ZCODE_WINDOWS_APP_INSTALL_DIR` | Override ZCode Desktop installation root |

---

## MCP Tools (12 Total)

All tool inputs are validated strictly via Zod v4 `strictObject` and return both human-readable text and `structuredContent`.

### 1. Environment & Models

| Tool | Description |
| --- | --- |
| `agent_doctor` | Inspect ZCode and WorkBuddy runtimes, config paths, ZCode Project index health, Desktop running state, and active workers (never exposes API keys/tokens). |
| `agent_models` | Query available models and reasoning/effort levels for `provider: "zcode" \| "workbuddy"`. |

### 2. Unified Project Management (ZCode & WorkBuddy)

| Tool | Description |
| --- | --- |
| `agent_list_projects` | Supports `provider: "zcode" \| "workbuddy" \| "all"` (default `"all"`): lists ZCode Projects from `tasks-index.sqlite` and WorkBuddy active workspace directories aggregated from session transcripts. |
| `agent_create_project` | Supports `provider: "zcode" \| "workbuddy" \| "both"`: prepares local directories (`create_directory: true`, confirmed with user) and optionally runs `git init` (`init_git: true`, enabling `auto_worktree` & diff gates); registers in ZCode `tasks-index.sqlite` when `provider` is `"zcode"` or `"both"`. |

### 3. Task Execution & Lifecycle

| Tool | Description |
| --- | --- |
| `agent_start` | Start a detached worker task. Key options: `provider` (`"zcode"` default or `"workbuddy"`), `mode` (`"yolo"` / `"build"` / `"edit"` / `"plan"` / `"guarded"`), `auto_worktree` (+ `worktree_base_ref`), `worktree_path`, `ensure_project` (default `true` for ZCode) + `project_name`, `model`, `resume_session_id`, `allowed_paths`, `forbidden_paths`, `acceptance_criteria`, `test_commands`. |
| `agent_continue` | Continue an existing task on its bound `session_id` with follow-up feedback, updated `model` / `mode`, a fresh Git checkpoint, and `operation_id` idempotency. |
| `agent_reply` | Reply to a `waiting_input` permission prompt (`decision: "allow" \| "deny"`), plan approval (`approve_plan`), or user-input form (`answers`). |
| `agent_cancel` | Safely terminate verified worker and runtime process trees (guarding against OS PID reuse) and release the workspace lock. |
| `agent_cleanup_worktree` | Safely remove an `auto_worktree` checkout and branch after review. Blocks removal if uncommitted edits or unmerged commits exist unless `force: true`. |

### 4. Unified Observability

| Tool | Description |
| --- | --- |
| `agent_list_sessions` | Paginated list across `agent-worker-mcp`, ZCode (Desktop/CLI), and WorkBuddy (Desktop/CLI), filterable by `provider`, `workspace`, `project_id`, and `active_only`. |
| `agent_inspect_session` | Inspect full live state by **`task_id` or `session_id`**: `provider`, `project_id`, `project_name`, `effective_state`, live PID checks, todos, recent tools, messages, pending interactions, **real Git `diff_summary` & path policy verification**, and JSON report (25,000-char budget). |
| `agent_watch_session` | Short-poll (`<= 25s`, AbortSignal-aware) for hosts without background command wakeup. |

---

## Interaction & Workflow Design

1. **ZCode Project Auto-Binding vs. Folder Safety**
   - When `workspace` exists on disk, `agent_start` defaults to `ensure_project: true`, automatically reusing or creating the ZCode Project without interrupting the user.
   - When `workspace` does not exist on disk, `agent_start` fails fast so typos never create stray folders; `agent_create_project` defaults `create_directory: false` and requires explicit confirmation (`create_directory: true`).
   - If a new ZCode Project is created while ZCode Desktop is running, responses include `desktop_restart_recommended: true` so the user knows to restart ZCode Desktop to refresh its sidebar.
2. **Default `wait` CLI Wakeup**
   - Run `agent-worker-mcp wait <task_id_or_session_id> [--timeout 14400] [--idle-timeout 900] [--heartbeat 60] [--quiet] [--no-notify]` in the background and end your turn until notified (`0` on completion/`waiting_input`, `124` on `timeout`/`idle_timeout` with a `next_action` reminder and without killing the worker, `2` if not found; pass `--timeout 0` for unlimited wall-clock time).
3. **Git Checkpoint & Diff Policy Gates**
   - Pre-task snapshots use an isolated temporary `GIT_INDEX_FILE` so pre-existing dirty edits are never attributed to the worker. Post-task diffs verify `allowed_paths` and `forbidden_paths` automatically.

---

## Architecture Overview

```
MCP Client (Antigravity / Claude Code / Codex / Cursor)
   ├── stdio JSON-RPC ──► agent-worker-mcp (McpServer v2 + built-in instructions)
   │     ├── Git Ops ────────────────► Isolated GIT_INDEX_FILE snapshots, path gates, auto_worktree
   │     ├── ZCode Project Mgmt ─────► ~/.zcode/v2/tasks-index.sqlite (hosts / projects / project_roots / tasks)
   │     ├── Unified Observability ──► state.sqlite + ZCode db.sqlite + WorkBuddy projects/*.jsonl
   │     └── Dispatch / Cancel ──────► detached node dist/worker.js <dataRoot> <taskId>
   │                                      ├── ZCode Adapter ─────► zcode.cjs app-server (--surface desktop)
   │                                      └── WorkBuddy Adapter ─► @tencent-ai/codebuddy-code (-p stream-json)
   └── background wait ─► agent-worker-mcp wait <task_id> (live progress on stderr + stdout JSON)
```

## Development

```bash
npm run typecheck   # TypeScript strict check
npm run build       # Compile src/ -> dist/
npm test            # Build + run unit & stdio smoke tests
```

## License

MIT — see [LICENSE](./LICENSE).
