#!/usr/bin/env node
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { runWaitCli, WAIT_HELP_TEXT } from "./cli/wait.js";
import {
  captureGitCheckpoint,
  cleanupManagedWorktree,
  createManagedWorktree,
  ensureGitRepository,
} from "./core/git-ops.js";
import { normalizeFsPath, resolveDataRoot } from "./core/paths.js";
import {
  isVerifiedProcessAlive,
  isWorkBuddyDesktopRunning,
  isZCodeDesktopRunning,
  killVerifiedProcessTree,
} from "./core/process-identity.js";
import { buildContinuePrompt, buildTaskPrompt } from "./core/task-prompt.js";
import { AgentObserver, listWorkBuddyProjects } from "./observer/agent-observer.js";
import {
  discoverWorkBuddyRuntime,
  getWorkBuddyModelCatalog,
} from "./providers/workbuddy/workbuddy-discovery.js";
import {
  ensureDesktopProject,
  ensureDesktopProjectSafe,
  listDesktopProjects,
  updateDesktopTaskStatusSafe,
} from "./providers/zcode/desktop-index.js";
import { discoverZCodeRuntime, resolveZCodeDataPaths } from "./providers/zcode/zcode-discovery.js";
import { probeZCodeModels, resolveModelTarget } from "./providers/zcode/zcode-rpc.js";
import { StateDb } from "./store/state-db.js";
import type { ModelSelection, TaskPackageInput, ZCodeRuntimePaths } from "./types.js";

const SERVER_NAME = "agent-worker-mcp";
const SERVER_VERSION = "0.1.0";

const SERVER_INSTRUCTIONS = [
  "agent-worker-mcp orchestrates local ZCode and WorkBuddy/CodeBuddy coding agents from one unified control plane with detached workers, auto_worktree isolation, Git checkpoint diff verification, and zero-polling wait wakeups.",
  "Built-in orchestration rules:",
  "1. Provider selection: Pass `provider: 'zcode' | 'workbuddy'` on `agent_start` (default 'zcode'). Call `agent_models` when unsure of available models or reasoning/effort levels for a provider.",
  "2. Project lookup & creation: Use `agent_list_projects` (supports 'zcode', 'workbuddy', or 'all') to inspect existing projects. `agent_start` defaults to `ensure_project: true` for ZCode; WorkBuddy maps workspaces by directory automatically.",
  "3. Directory boundary: `agent_start` requires `workspace` to exist on disk so typos never create stray folders. If a project folder does not exist yet, confirm the path with the user first, then call `agent_create_project(workspace, create_directory: true, init_git: true)` (specify `provider: 'workbuddy'` when ZCode is not used).",
  "4. Desktop UI refresh notice: Whenever `agent_create_project` or `agent_start` returns `project.status === 'created'` with `desktop_restart_recommended: true`, inform the user of the created project and mention restarting ZCode Desktop if it is open.",
  "5. Parallel isolation (`auto_worktree`): Only one active task may run per execution directory. For parallel tasks on one repo, pass `auto_worktree: true` (managed isolation) or distinct `worktree_path` values. Clean up managed worktrees after review via `agent_cleanup_worktree`.",
  "6. Default waiting (`wait` notification, zero polling tokens): After `agent_start` or `agent_continue`, launch the returned `wait_command` (`agent-worker-mcp wait <task_id>`, which defaults to a 4h total cap + 900s idle watchdog) in background and end your turn until notified, instead of looping `agent_watch_session`. Do NOT pass a short `--timeout` when using host periodic notifications; if `wait` ever exits with `timeout`/`idle_timeout` while the task is still active, you MUST re-launch `wait_command` before ending your turn.",
  "7. Verification & safety: `agent_inspect_session` reports real Git `diff_summary` (`files_changed`, `policy_violations`, `passed_path_policy`). Always verify `diff_summary`, tests, and diffs independently before accepting work. For `waiting_input`, check `pending_interactions` and call `agent_reply` only within user authorization.",
].join("\n");

const ProviderSchema = z.enum(["zcode", "workbuddy"]);

const ModelSchema = z.strictObject({
  provider_id: z.string().min(1).optional().describe("Optional provider ID from agent_models."),
  model_id: z.string().min(1).describe("Target model_id returned by agent_models."),
  reasoning_level: z.string().min(1).optional().describe("Optional reasoning/effort level supported by the model."),
});

const ModeSchema = z.enum([
  "yolo",
  "build",
  "edit",
  "plan",
  "guarded",
  "acceptEdits",
  "bypassPermissions",
  "default",
  "dontAsk",
  "auto",
]);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_SCRIPT_PATH = path.join(__dirname, "worker.js");

function okResult(payload: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

function errResult(code: string, message: string, details?: Record<string, unknown>) {
  const payload = { ok: false, error: { code, message, ...(details ? { details } : {}) } };
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

function assertExistingDirectory(dirPath: string, label: string): string {
  const resolved = path.resolve(dirPath);
  if (!existsSync(resolved)) {
    const hint =
      label === "workspace"
        ? " Verify the path or confirm with the user and call agent_create_project with create_directory=true first."
        : "";
    throw new Error(`INVALID_${label.toUpperCase()}: path does not exist: "${resolved}".${hint}`);
  }
  const st = statSync(resolved);
  if (!st.isDirectory()) {
    throw new Error(`INVALID_${label.toUpperCase()}: path is not a directory: "${resolved}".`);
  }
  return resolved;
}

function buildProjectRefreshNote(
  status: "created" | "existing",
  name: string,
  rootPath: string,
  desktopRunning: boolean,
): string {
  if (status === "existing") {
    return `Bound to existing ZCode project "${name}" (${rootPath}).`;
  }
  if (desktopRunning) {
    return `Created ZCode project "${name}" (${rootPath}) in tasks-index.sqlite. ZCode Desktop is currently running; restart ZCode Desktop to refresh its project sidebar.`;
  }
  return `Created ZCode project "${name}" (${rootPath}) in tasks-index.sqlite.`;
}

function spawnDetachedWorker(dataRoot: string, taskId: string): number {
  const logsDir = path.join(dataRoot, "logs");
  mkdirSync(logsDir, { recursive: true });
  const logFile = path.join(logsDir, `${taskId}.log`);
  const logFd = openSync(logFile, "a");
  try {
    const child = spawn(process.execPath, [WORKER_SCRIPT_PATH, dataRoot, taskId], {
      cwd: dataRoot,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
      env: process.env,
    });
    child.unref();
    if (!child.pid) {
      throw new Error("Failed to acquire detached worker PID.");
    }
    return child.pid;
  } finally {
    closeSync(logFd);
  }
}

async function resolveRequestedZCodeModel(
  runtime: ZCodeRuntimePaths,
  execDir: string,
  requested: ModelSelection,
  signal?: AbortSignal,
): Promise<{ providerId: string; modelId: string; reasoningLevel?: string }> {
  const catalog = await probeZCodeModels(runtime, execDir, signal);
  return resolveModelTarget(catalog.models, requested);
}

function buildInteractionAnswer(
  method: string,
  paramsRaw: string,
  args: {
    decision?: "allow" | "deny";
    reason?: string;
    answers?: Record<string, string>;
    approve_plan?: boolean;
  },
): Record<string, unknown> {
  const params = JSON.parse(paramsRaw) as Record<string, unknown>;

  if (method === "interaction/requestPermission") {
    if (!args.decision) {
      throw new Error("INVALID_REPLY: decision ('allow' or 'deny') is required for permission requests.");
    }
    if (args.decision === "allow") {
      return { decision: "allow" };
    }
    return {
      decision: "deny",
      reason: args.reason?.trim() || "Denied by MCP host.",
    };
  }

  if (args.decision === "deny") {
    return { action: "decline", ...(args.reason?.trim() ? { reason: args.reason.trim() } : {}) };
  }

  const schemaObj = params["schema"] && typeof params["schema"] === "object" ? (params["schema"] as Record<string, unknown>) : null;
  if (schemaObj?.["interaction"] === "plan_approval") {
    if (args.approve_plan === false) {
      return { action: "decline", ...(args.reason?.trim() ? { reason: args.reason.trim() } : {}) };
    }
    return { action: "accept", content: { answer_0: "approve" } };
  }

  if (!args.answers || Object.keys(args.answers).length === 0) {
    throw new Error("INVALID_REPLY: answers map is required for user input requests (or pass decision='deny').");
  }
  return {
    action: "accept",
    content: { answers: args.answers },
  };
}

function createServer(): McpServer {
  const dataRoot = resolveDataRoot();
  const stateDb = new StateDb(dataRoot);
  const observer = new AgentObserver(stateDb);

  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    },
  );
  const prevOnClose = server.server.onclose;
  server.server.onclose = () => {
    try {
      stateDb.close();
    } finally {
      prevOnClose?.();
    }
  };

  server.registerTool(
    "agent_doctor",
    {
      title: "Unified Agent Environment & Worker Health Check",
      description:
        "Inspect local ZCode and WorkBuddy/CodeBuddy installations, SQLite stores, desktop project index, and active worker processes without leaking credentials.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const zPaths = resolveZCodeDataPaths();
        let zcodeRuntime: Record<string, unknown>;
        try {
          const rt = discoverZCodeRuntime();
          const projList = listDesktopProjects(rt.tasksIndexPath);
          zcodeRuntime = {
            available: true,
            install_dir: rt.installDir,
            app_version: rt.appVersion,
            cli_db_exists: existsSync(rt.cliDbPath),
            tasks_index_exists: existsSync(rt.tasksIndexPath),
            personal_config_exists: existsSync(rt.personalConfigFile),
            projects_schema_ready: projList.schema_ready,
            projects_count: projList.projects.length,
          };
        } catch (err) {
          zcodeRuntime = {
            available: false,
            tasks_index_exists: existsSync(zPaths.tasksIndexPath),
            error: err instanceof Error ? err.message : String(err),
          };
        }

        const wbRt = discoverWorkBuddyRuntime();
        const [active, zcodeDesktopRunning, wbDesktopRunning] = await Promise.all([
          observer.listSessions({ active_only: true, limit: 20 }),
          isZCodeDesktopRunning(),
          isWorkBuddyDesktopRunning(),
        ]);

        return okResult({
          ok: true,
          server: { name: SERVER_NAME, version: SERVER_VERSION, node_version: process.version },
          data_root: dataRoot,
          state_db_path: stateDb.dbPath,
          providers: {
            zcode: {
              ...zcodeRuntime,
              desktop_running: zcodeDesktopRunning,
            },
            workbuddy: {
              available: true,
              cli_source: wbRt.source,
              command: wbRt.command,
              config_dir: wbRt.configDir,
              config_dir_exists: existsSync(wbRt.configDir),
              desktop_data_dir_exists: existsSync(wbRt.desktopDataDir),
              desktop_running: wbDesktopRunning,
            },
          },
          active_sessions_count: active.length,
          active_sessions: active,
        });
      } catch (err) {
        return errResult("DOCTOR_FAILED", err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "agent_models",
    {
      title: "List Available Models for ZCode or WorkBuddy",
      description:
        "Return available models and reasoning/effort levels for the target provider ('zcode' probes live app-server; 'workbuddy' returns CodeBuddy model aliases and effort levels).",
      inputSchema: z.strictObject({
        provider: ProviderSchema.default("zcode").describe("Target provider: 'zcode' or 'workbuddy'."),
        workspace: z.string().min(1).optional().describe("Workspace path context for ZCode probing (defaults to cwd)."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ provider, workspace }, ctx) => {
      try {
        if (provider === "workbuddy") {
          const wbCatalog = getWorkBuddyModelCatalog();
          return okResult({
            ok: true,
            provider: "workbuddy",
            ...wbCatalog,
          });
        }
        const targetDir = assertExistingDirectory(workspace ?? process.cwd(), "workspace");
        const runtime = discoverZCodeRuntime();
        const catalog = await probeZCodeModels(runtime, targetDir, ctx.mcpReq.signal);
        return okResult({
          ok: true,
          provider: "zcode",
          workspace: targetDir,
          current_model: catalog.current_model,
          models: catalog.models,
        });
      } catch (err) {
        return errResult("MODELS_PROBE_FAILED", err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "agent_list_projects",
    {
      title: "List ZCode and WorkBuddy Projects",
      description:
        "List local projects across ZCode Desktop (tasks-index.sqlite) and WorkBuddy/CodeBuddy (active workspace directories from session transcripts).",
      inputSchema: z.strictObject({
        provider: z
          .enum(["zcode", "workbuddy", "all"])
          .default("all")
          .describe("Target provider filter: 'zcode', 'workbuddy', or 'all' (default 'all')."),
        workspace: z.string().min(1).optional().describe("Optional workspace path filter."),
        include_deleted: z.boolean().default(false).describe("Include projects marked deleted in ZCode Desktop."),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const paths = resolveZCodeDataPaths();
        const includeZCode = args.provider === "zcode" || args.provider === "all";
        const includeWorkBuddy = args.provider === "workbuddy" || args.provider === "all";

        const zcodeResult = includeZCode
          ? listDesktopProjects(paths.tasksIndexPath, {
              ...(args.workspace ? { workspace: args.workspace } : {}),
              include_deleted: args.include_deleted,
            })
          : { schema_ready: false, projects: [] };
        const wbProjects = includeWorkBuddy
          ? listWorkBuddyProjects({ ...(args.workspace ? { workspace: args.workspace } : {}) })
          : [];
        const desktopRunning = includeZCode ? await isZCodeDesktopRunning() : false;

        const combined = [
          ...zcodeResult.projects.map((p) => ({ provider: "zcode" as const, ...p })),
          ...wbProjects,
        ];

        return okResult({
          ok: true,
          provider: args.provider,
          tasks_index_exists: existsSync(paths.tasksIndexPath),
          schema_ready: zcodeResult.schema_ready,
          desktop_running: desktopRunning,
          count: combined.length,
          projects: combined,
        });
      } catch (err) {
        return errResult("LIST_PROJECTS_FAILED", err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "agent_create_project",
    {
      title: "Create or Reuse a Local Project Workspace",
      description:
        "Ensure a project workspace is ready for ZCode and/or WorkBuddy (optionally creating missing disk folders with create_directory=true and initializing Git with init_git=true). Registers in ZCode tasks-index.sqlite when provider is 'zcode' or 'both'.",
      inputSchema: z.strictObject({
        provider: z
          .enum(["zcode", "workbuddy", "both"])
          .default("zcode")
          .describe("Target provider: 'zcode' (default), 'workbuddy' (local folder + optional git init without requiring ZCode), or 'both'."),
        workspace: z.string().min(1).describe("Absolute path to the project root directory."),
        name: z.string().min(1).optional().describe("Optional display name for a newly created project."),
        create_directory: z
          .boolean()
          .default(false)
          .describe("When true, create the local workspace directory on disk if missing (confirm path with user first)."),
        init_git: z
          .boolean()
          .default(false)
          .describe("When true, run `git init` if the workspace is not yet a Git repository (enables auto_worktree & diff gates)."),
        adopt_orphan_tasks: z
          .boolean()
          .default(true)
          .describe("For ZCode: attach unassigned (project_id IS NULL) local tasks in the same workspace to this project."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const resolvedRoot = path.resolve(args.workspace);
        let directoryCreated = false;
        if (!existsSync(resolvedRoot)) {
          if (!args.create_directory) {
            return errResult(
              "DIRECTORY_NOT_FOUND",
              `Workspace directory does not exist: "${resolvedRoot}". Confirm the path with the user, then pass create_directory=true or create the folder first.`,
            );
          }
          mkdirSync(resolvedRoot, { recursive: true });
          directoryCreated = true;
        } else if (!statSync(resolvedRoot).isDirectory()) {
          return errResult("INVALID_WORKSPACE", `Path exists but is not a directory: "${resolvedRoot}".`);
        }

        let gitInitialized = false;
        if (args.init_git) {
          gitInitialized = (await ensureGitRepository(resolvedRoot)).initialized;
        }

        if (args.provider === "workbuddy") {
          const projName = args.name?.trim() || path.basename(resolvedRoot) || resolvedRoot;
          const status = directoryCreated ? "created" : "existing";
          return okResult({
            ok: true,
            provider: "workbuddy",
            created: directoryCreated,
            status,
            directory_created: directoryCreated,
            git_initialized: gitInitialized,
            project: {
              provider: "workbuddy",
              name: projName,
              root_path: resolvedRoot,
            },
            note: `WorkBuddy uses directory-based workspaces; "${resolvedRoot}" is ready${gitInitialized ? " (git initialized)" : ""}.`,
          });
        }

        const paths = resolveZCodeDataPaths();
        const ensured = ensureDesktopProject(paths.tasksIndexPath, {
          workspaceRoot: resolvedRoot,
          ...(args.name ? { name: args.name } : {}),
          adoptOrphanTasks: args.adopt_orphan_tasks,
        });
        const desktopRunning = await isZCodeDesktopRunning();
        const restartRecommended = ensured.status === "created" && desktopRunning;

        return okResult({
          ok: true,
          provider: args.provider,
          created: ensured.status === "created",
          status: ensured.status,
          directory_created: directoryCreated,
          git_initialized: gitInitialized,
          project: { provider: "zcode", ...ensured },
          desktop_running: desktopRunning,
          desktop_restart_recommended: restartRecommended,
          note: buildProjectRefreshNote(ensured.status, ensured.name, ensured.root_path, desktopRunning),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const colonIdx = msg.indexOf(":");
        const code = colonIdx > 0 && /^[A-Z0-9_]+$/.test(msg.slice(0, colonIdx)) ? msg.slice(0, colonIdx) : "CREATE_PROJECT_FAILED";
        return errResult(code, msg);
      }
    },
  );

  server.registerTool(
    "agent_start",
    {
      title: "Start a Detached ZCode or WorkBuddy Coding Task",
      description:
        "Dispatch a coding or analysis task to a detached ZCode or WorkBuddy worker with automatic ZCode project binding (ensure_project=true), optional auto_worktree isolation, and Git checkpoint diff tracking.",
      inputSchema: z.strictObject({
        task_id: z
          .string()
          .min(1)
          .max(128)
          .regex(/^[A-Za-z0-9._-]+$/, "task_id may only contain letters, numbers, '.', '_' and '-'.")
          .describe("Unique managed task identifier."),
        provider: ProviderSchema.default("zcode").describe("Target worker runtime: 'zcode' or 'workbuddy'."),
        workspace: z.string().min(1).describe("Absolute path to the project repository root (must exist on disk)."),
        worktree_path: z.string().min(1).optional().describe("Optional pre-created git worktree path."),
        auto_worktree: z
          .boolean()
          .default(false)
          .describe("Automatically create an isolated git worktree + branch for this task (cannot be combined with worktree_path)."),
        worktree_base_ref: z.string().min(1).optional().describe("Optional base Git ref for auto_worktree (defaults to HEAD)."),
        ensure_project: z
          .boolean()
          .default(true)
          .describe("For ZCode tasks: automatically reuse or create a ZCode Desktop Project for workspace (default true)."),
        project_name: z.string().min(1).optional().describe("Optional project name when auto-creating a ZCode project."),
        mode: ModeSchema.default("yolo").describe("Execution permission mode (mapped automatically per provider)."),
        model: ModelSchema.optional().describe("Optional per-session model override."),
        resume_session_id: z.string().min(1).optional().describe("Optional existing session_id to resume."),
        objective: z.string().min(1).describe("Clear goal statement describing what the worker should accomplish."),
        requirements: z.array(z.string().min(1)).default([]).describe("Concrete implementation requirements."),
        allowed_paths: z.array(z.string().min(1)).default([]).describe("Workspace-relative paths permitted to modify (verified via Git diff)."),
        forbidden_paths: z.array(z.string().min(1)).default([]).describe("Paths never allowed to be created, modified, or deleted (verified via Git diff)."),
        acceptance_criteria: z.array(z.string().min(1)).default([]).describe("Verifiable completion criteria."),
        test_commands: z.array(z.string().min(1)).default([]).describe("Build, lint, or test commands to run."),
        context: z.string().optional().describe("Optional additional context or constraints."),
        context_files: z.array(z.string().min(1)).default([]).describe("Key reference file paths to read first."),
        timeout_sec: z.number().int().min(60).max(14400).optional().describe("Worker execution timeout in seconds (60..14400, default 3600)."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args, ctx) => {
      let createdWorktree: { worktreePath: string; branch: string; baseRef: string } | null = null;
      let workspaceDir = "";
      try {
        workspaceDir = assertExistingDirectory(args.workspace, "workspace");
        if (args.auto_worktree && args.worktree_path) {
          return errResult("INVALID_WORKTREE", "Pass either auto_worktree=true or worktree_path, not both.");
        }

        let execDir: string;
        if (args.auto_worktree) {
          createdWorktree = await createManagedWorktree(
            workspaceDir,
            args.task_id,
            dataRoot,
            args.worktree_base_ref ?? "HEAD",
          );
          execDir = createdWorktree.worktreePath;
        } else {
          execDir = assertExistingDirectory(args.worktree_path ?? workspaceDir, "worktree_path");
        }

        let resolvedModel: { providerId: string; modelId: string; reasoningLevel?: string } | null = null;
        if (args.provider === "zcode" && args.model) {
          const runtime = discoverZCodeRuntime();
          resolvedModel = await resolveRequestedZCodeModel(runtime, execDir, args.model, ctx.mcpReq.signal);
        }

        const checkpoint = await captureGitCheckpoint(execDir);
        const taskInput: TaskPackageInput = {
          task_id: args.task_id,
          provider: args.provider,
          workspace: workspaceDir,
          ...(args.worktree_path || createdWorktree ? { worktree_path: execDir } : {}),
          auto_worktree: args.auto_worktree,
          ...(args.worktree_base_ref ? { worktree_base_ref: args.worktree_base_ref } : {}),
          ensure_project: args.ensure_project,
          ...(args.project_name ? { project_name: args.project_name } : {}),
          mode: args.mode,
          ...(resolvedModel
            ? {
                model: {
                  provider_id: resolvedModel.providerId,
                  model_id: resolvedModel.modelId,
                  ...(resolvedModel.reasoningLevel ? { reasoning_level: resolvedModel.reasoningLevel } : {}),
                },
              }
            : args.model
              ? { model: args.model }
              : {}),
          ...(args.resume_session_id ? { resume_session_id: args.resume_session_id } : {}),
          objective: args.objective,
          requirements: args.requirements,
          allowed_paths: args.allowed_paths,
          forbidden_paths: args.forbidden_paths,
          acceptance_criteria: args.acceptance_criteria,
          test_commands: args.test_commands,
          ...(args.context ? { context: args.context } : {}),
          context_files: args.context_files,
          ...(args.timeout_sec !== undefined ? { timeout_sec: args.timeout_sec } : {}),
        };

        const promptText = buildTaskPrompt(taskInput, execDir);
        const task = await stateDb.createTask({
          input: taskInput,
          promptText,
          executionDir: execDir,
          worktreeAuto: Boolean(createdWorktree),
          worktreeBranch: createdWorktree?.branch ?? null,
          checkpoint,
        });

        let projectSummary: Record<string, unknown> | null = null;
        if (args.provider === "zcode") {
          if (!args.ensure_project) {
            projectSummary = {
              status: "skipped",
              project_id: null,
              name: null,
              root_path: workspaceDir,
              desktop_restart_recommended: false,
              note: "Project auto-binding skipped because ensure_project=false.",
            };
          } else {
            const zPaths = resolveZCodeDataPaths();
            const ensured = ensureDesktopProjectSafe(zPaths.tasksIndexPath, {
              workspaceRoot: workspaceDir,
              ...(args.project_name ? { name: args.project_name } : {}),
            });
            if (ensured.ok) {
              stateDb.setProjectId(task.task_id, ensured.result.project_id);
              const desktopRunning = ensured.result.status === "created" ? await isZCodeDesktopRunning() : false;
              const restartRecommended = ensured.result.status === "created" && desktopRunning;
              projectSummary = {
                status: ensured.result.status,
                project_id: ensured.result.project_id,
                name: ensured.result.name,
                root_path: ensured.result.root_path,
                adopted_orphan_tasks: ensured.result.adopted_orphan_tasks,
                ...(ensured.result.status === "created" ? { desktop_running: desktopRunning } : {}),
                desktop_restart_recommended: restartRecommended,
                note: buildProjectRefreshNote(
                  ensured.result.status,
                  ensured.result.name,
                  ensured.result.root_path,
                  desktopRunning,
                ),
              };
            } else {
              projectSummary = {
                status: "unavailable",
                project_id: null,
                name: null,
                root_path: workspaceDir,
                code: ensured.code,
                reason: ensured.reason,
                desktop_restart_recommended: false,
                note: "Task will still execute, but automatic ZCode Desktop project registration was skipped.",
              };
            }
          }
        }

        let workerPid: number;
        try {
          workerPid = spawnDetachedWorker(dataRoot, task.task_id);
        } catch (spawnErr) {
          stateDb.finishFailed(
            task.task_id,
            "WORKER_SPAWN_FAILED",
            spawnErr instanceof Error ? spawnErr.message : String(spawnErr),
          );
          throw spawnErr;
        }

        return okResult({
          ok: true,
          task_id: task.task_id,
          provider: task.provider,
          status: task.status,
          execution_dir: task.execution_dir,
          worktree: {
            auto_created: Boolean(createdWorktree),
            branch: createdWorktree?.branch ?? null,
            base_ref: createdWorktree?.baseRef ?? null,
          },
          mode: task.mode,
          model: {
            provider_id: task.provider_id,
            model_id: task.model_id,
            reasoning_level: task.reasoning_level,
          },
          ...(projectSummary ? { project: projectSummary } : {}),
          checkpoint: {
            is_git_repo: checkpoint.is_git_repo,
            head_commit: checkpoint.head_commit,
            has_baseline_tree: Boolean(checkpoint.baseline_tree),
          },
          session_id: task.session_id,
          worker_pid: workerPid,
          log_path: path.join(dataRoot, "logs", `${task.task_id}.log`),
          wait_command: `agent-worker-mcp wait ${task.task_id}`,
        });
      } catch (err) {
        if (createdWorktree && workspaceDir) {
          await cleanupManagedWorktree(workspaceDir, createdWorktree.worktreePath, createdWorktree.branch, true).catch(
            () => void 0,
          );
        }
        return errResult("START_FAILED", err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "agent_continue",
    {
      title: "Continue an Existing Managed Task",
      description:
        "Continue an existing ZCode or WorkBuddy task on its bound session_id with follow-up feedback, extra requirements, or updated model/mode.",
      inputSchema: z.strictObject({
        task_id: z.string().min(1).describe("Existing managed task_id from agent_start or agent_list_sessions."),
        feedback: z.string().min(1).describe("Follow-up guidance, fixes, or verification gaps to address."),
        additional_requirements: z.array(z.string().min(1)).default([]).describe("Optional extra requirements."),
        mode: ModeSchema.optional().describe("Optional execution mode override."),
        model: ModelSchema.optional().describe("Optional per-session model override."),
        operation_id: z.string().min(1).optional().describe("Optional idempotency key."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args, ctx) => {
      try {
        const existing = stateDb.getTask(args.task_id);
        if (!existing) {
          return errResult("TASK_NOT_FOUND", `Unknown task "${args.task_id}". Call agent_list_sessions to check existing tasks.`);
        }

        let resolvedModel: { providerId: string; modelId: string; reasoningLevel?: string } | null = null;
        if (args.model) {
          if (existing.provider === "zcode") {
            const runtime = discoverZCodeRuntime();
            resolvedModel = await resolveRequestedZCodeModel(runtime, existing.execution_dir, args.model, ctx.mcpReq.signal);
          } else {
            resolvedModel = {
              providerId: args.model.provider_id ?? "workbuddy",
              modelId: args.model.model_id,
              ...(args.model.reasoning_level ? { reasoningLevel: args.model.reasoning_level } : {}),
            };
          }
        }

        const checkpoint = await captureGitCheckpoint(existing.execution_dir);
        const promptText = buildContinuePrompt(existing, args.feedback, args.additional_requirements);
        const { task, deduplicated } = await stateDb.prepareContinue({
          taskId: args.task_id,
          promptText,
          checkpoint,
          ...(args.mode ? { mode: args.mode } : {}),
          ...(resolvedModel
            ? {
                providerId: resolvedModel.providerId,
                modelId: resolvedModel.modelId,
                reasoningLevel: resolvedModel.reasoningLevel ?? null,
              }
            : {}),
          ...(args.operation_id ? { operationId: args.operation_id } : {}),
        });

        let workerPid = task.worker_pid;
        if (!deduplicated) {
          try {
            workerPid = spawnDetachedWorker(dataRoot, task.task_id);
          } catch (spawnErr) {
            stateDb.finishFailed(
              task.task_id,
              "WORKER_SPAWN_FAILED",
              spawnErr instanceof Error ? spawnErr.message : String(spawnErr),
            );
            throw spawnErr;
          }
        }

        return okResult({
          ok: true,
          deduplicated,
          provider: task.provider,
          task_id: task.task_id,
          attempt: task.attempt,
          status: task.status,
          session_id: task.session_id,
          mode: task.mode,
          model: {
            provider_id: task.provider_id,
            model_id: task.model_id,
            reasoning_level: task.reasoning_level,
          },
          worker_pid: workerPid,
          wait_command: `agent-worker-mcp wait ${task.task_id}`,
        });
      } catch (err) {
        return errResult("CONTINUE_FAILED", err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "agent_cleanup_worktree",
    {
      title: "Safely Clean Up a Managed Auto-Worktree",
      description:
        "Remove an auto-created git worktree and its temporary branch after verification. Refuses removal if uncommitted edits or unmerged commits exist unless force=true.",
      inputSchema: z.strictObject({
        task_id: z.string().min(1).describe("Managed task_id created with auto_worktree=true."),
        force: z.boolean().default(false).describe("Force discard uncommitted edits / unmerged commits when true."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ task_id, force }) => {
      try {
        const existing = stateDb.getTask(task_id);
        if (!existing) {
          return errResult("TASK_NOT_FOUND", `Unknown task "${task_id}".`);
        }
        const reconciled = await stateDb.reconcileActiveIfDead(existing);
        if (reconciled.status === "queued" || reconciled.status === "running" || reconciled.status === "waiting_input") {
          return errResult("TASK_ACTIVE", `Cannot remove worktree while task "${task_id}" is ${reconciled.status}. Cancel it first.`);
        }
        if (reconciled.worktree_auto !== 1 || normalizeFsPath(reconciled.execution_dir) === normalizeFsPath(reconciled.workspace)) {
          return errResult("NOT_MANAGED_WORKTREE", `Task "${task_id}" does not have an auto-created managed worktree.`);
        }

        const res = await cleanupManagedWorktree(
          reconciled.workspace,
          reconciled.execution_dir,
          reconciled.worktree_branch,
          force,
        );
        if (res.removed) {
          stateDb.markWorktreeCleaned(task_id);
        }
        return okResult({
          ok: res.removed,
          task_id,
          worktree_path: reconciled.execution_dir,
          branch: reconciled.worktree_branch,
          ...res,
        });
      } catch (err) {
        return errResult("CLEANUP_WORKTREE_FAILED", err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "agent_list_sessions",
    {
      title: "List Unified Sessions Across ZCode and WorkBuddy",
      description:
        "List paginated sessions across agent-worker-mcp, ZCode (Desktop/CLI), and WorkBuddy (Desktop/CLI) with live PID checks, project metadata, model info, and assistant previews.",
      inputSchema: z.strictObject({
        provider: ProviderSchema.optional().describe("Optional filter: 'zcode' or 'workbuddy'."),
        limit: z.number().int().min(1).max(100).default(20).describe("Maximum sessions per page (1..100)."),
        offset: z.number().int().min(0).default(0).describe("Offset for pagination."),
        workspace: z.string().min(1).optional().describe("Optional workspace directory filter."),
        project_id: z.string().min(1).optional().describe("Optional ZCode Desktop project_id filter."),
        active_only: z.boolean().default(false).describe("Return only queued, running, or waiting_input sessions."),
        include_deleted: z.boolean().default(false).describe("Include sessions marked deleted in ZCode SQLite."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const page = await observer.listSessionsPage(args);
        return okResult({ ok: true, ...page });
      } catch (err) {
        return errResult("LIST_SESSIONS_FAILED", err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "agent_inspect_session",
    {
      title: "Inspect Live Progress & Diff Verification of Any Task or Session",
      description:
        "Get real-time progress by task_id or session_id across ZCode and WorkBuddy: effective state, live PID check, todos, recent tool calls, messages, pending interactions, Git diff_summary & path policy verification, and report.",
      inputSchema: z
        .strictObject({
          task_id: z.string().min(1).optional().describe("Managed task_id (optional if session_id is provided)."),
          session_id: z.string().min(1).optional().describe("Session ID (works for ZCode and WorkBuddy)."),
          message_limit: z.number().int().min(1).max(30).default(6).describe("Max recent assistant messages (1..30)."),
          tool_limit: z.number().int().min(1).max(50).default(12).describe("Max recent tool calls (1..50)."),
        })
        .refine((v) => Boolean(v.task_id || v.session_id), {
          message: "Either task_id or session_id must be provided.",
        }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const result = await observer.inspectSession(args);
        if (!result.found) {
          return errResult("NOT_FOUND", `${result.diagnosis} Call agent_list_sessions to check available IDs.`, {
            ...(args.task_id ? { task_id: args.task_id } : {}),
            ...(args.session_id ? { session_id: args.session_id } : {}),
          });
        }
        return okResult({ ok: true, ...result });
      } catch (err) {
        return errResult("INSPECT_FAILED", err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "agent_watch_session",
    {
      title: "Watch a Task or Session for Progress or Completion",
      description:
        "Short-poll (<=25s) for periodic progress checks. Prefer running `agent-worker-mcp wait <task_id>` in background for zero-token wakeup.",
      inputSchema: z
        .strictObject({
          task_id: z.string().min(1).optional().describe("Managed task_id (optional if session_id is provided)."),
          session_id: z.string().min(1).optional().describe("Session ID."),
          wait_seconds: z.number().min(0).max(25).default(10).describe("Seconds to wait for state change (0..25)."),
          interval_ms: z.number().int().min(300).max(3000).default(1000).describe("Local polling interval ms (300..3000)."),
          message_limit: z.number().int().min(1).max(20).default(5).describe("Max recent assistant messages."),
          tool_limit: z.number().int().min(1).max(30).default(10).describe("Max recent tool calls."),
        })
        .refine((v) => Boolean(v.task_id || v.session_id), {
          message: "Either task_id or session_id must be provided.",
        }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      try {
        const watched = await observer.watchSession({ ...args, signal: ctx.mcpReq.signal });
        if (!watched.snapshot.found) {
          return errResult("NOT_FOUND", `${watched.snapshot.diagnosis} Call agent_list_sessions to find valid IDs.`);
        }
        return okResult({ ok: true, ...watched });
      } catch (err) {
        return errResult("WATCH_FAILED", err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "agent_reply",
    {
      title: "Reply to a Pending Worker Permission or Input Request",
      description: "Answer a waiting_input task's pending interaction (permission allow/deny, plan approval, or user input answers).",
      inputSchema: z.strictObject({
        task_id: z.string().min(1).describe("Task ID currently in waiting_input state."),
        request_id: z.string().min(1).optional().describe("Optional when only one interaction is pending."),
        decision: z.enum(["allow", "deny"]).optional().describe("Decision for permission prompts ('allow' or 'deny')."),
        reason: z.string().max(2000).optional().describe("Optional explanation when denying."),
        answers: z.record(z.string(), z.string()).optional().describe("Question-to-answer map for user-input prompts."),
        approve_plan: z.boolean().optional().describe("Set true/false for plan approval interactions."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        const pending = stateDb.listPendingInteractions(args.task_id);
        let targetId = args.request_id;
        if (!targetId) {
          if (pending.length === 0) {
            return errResult("NO_PENDING_INTERACTION", `Task "${args.task_id}" has no pending interaction requests.`);
          }
          if (pending.length > 1) {
            return errResult(
              "AMBIGUOUS_INTERACTION",
              `Task "${args.task_id}" has ${pending.length} pending requests; pass request_id explicitly.`,
              { request_ids: pending.map((p) => p.request_id) },
            );
          }
          targetId = pending[0]!.request_id;
        }

        const record = stateDb.getInteraction(targetId);
        if (!record || record.task_id !== args.task_id) {
          return errResult("INTERACTION_NOT_FOUND", `Unknown interaction "${targetId}" for task "${args.task_id}".`);
        }

        const answer = buildInteractionAnswer(record.method, record.params_json, args);
        const updated = stateDb.replyInteraction(targetId, answer);

        return okResult({
          ok: true,
          task_id: args.task_id,
          request_id: updated.request_id,
          status: updated.status,
          replied_at: updated.replied_at,
        });
      } catch (err) {
        return errResult("REPLY_FAILED", err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "agent_cancel",
    {
      title: "Safely Cancel a Managed Worker Task",
      description:
        "Terminate verified worker and runtime process trees (strictly guarding against Windows PID reuse) and release the workspace lock.",
      inputSchema: z.strictObject({
        task_id: z.string().min(1).describe("Managed task_id to cancel."),
        reason: z.string().max(1000).default("Cancelled by caller").describe("Optional cancellation reason."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ task_id, reason }) => {
      try {
        const existing = stateDb.getTask(task_id);
        if (!existing) {
          return errResult("TASK_NOT_FOUND", `Unknown task "${task_id}". Call agent_list_sessions to check existing tasks.`);
        }

        const reconciled = await stateDb.reconcileActiveIfDead(existing);
        if (reconciled.status === "completed" || reconciled.status === "cancelled" || reconciled.status === "failed") {
          return okResult({
            ok: true,
            already_finished: true,
            task_id: reconciled.task_id,
            status: reconciled.status,
            error_code: reconciled.error_code,
            error_message: reconciled.error_message,
          });
        }

        const runtimeIdentity = await isVerifiedProcessAlive(
          reconciled.app_server_pid,
          reconciled.app_server_start_ticks,
        );
        const runtimeKill =
          reconciled.app_server_pid && runtimeIdentity.alive
            ? await killVerifiedProcessTree(reconciled.app_server_pid, reconciled.app_server_start_ticks)
            : { status: runtimeIdentity.pidReused ? ("pid_reused" as const) : ("already_exited" as const) };

        const workerIdentity = await isVerifiedProcessAlive(reconciled.worker_pid, reconciled.worker_start_ticks);
        const workerKill =
          reconciled.worker_pid && workerIdentity.alive
            ? await killVerifiedProcessTree(reconciled.worker_pid, reconciled.worker_start_ticks)
            : { status: workerIdentity.pidReused ? ("pid_reused" as const) : ("already_exited" as const) };

        if (runtimeKill.status === "kill_failed" || workerKill.status === "kill_failed") {
          return errResult("CANCEL_FAILED", "Verified agent process tree could not be terminated cleanly.", {
            runtime: runtimeKill,
            worker: workerKill,
          });
        }

        stateDb.finishFailed(task_id, "cancelled_by_caller", reason, "cancelled");
        if (reconciled.provider === "zcode" && reconciled.session_id) {
          const zPaths = resolveZCodeDataPaths();
          const isWorktree = normalizeFsPath(reconciled.execution_dir) !== normalizeFsPath(reconciled.workspace);
          updateDesktopTaskStatusSafe(
            {
              databasePath: zPaths.tasksIndexPath,
              workspaceKey: reconciled.workspace,
              workspacePath: reconciled.workspace,
              rootPath: reconciled.execution_dir,
              worktreeRoot: isWorktree ? reconciled.execution_dir : null,
              projectId: reconciled.project_id,
              sessionId: reconciled.session_id,
              taskId: reconciled.task_id,
              title: reconciled.task_id,
              model:
                reconciled.provider_id && reconciled.model_id
                  ? `${reconciled.provider_id}/${reconciled.model_id}`
                  : reconciled.model_id,
              provider: "glm",
              mode: reconciled.mode,
            },
            "error",
          );
        }

        return okResult({
          ok: true,
          task_id,
          provider: reconciled.provider,
          status: "cancelled",
          process_cleanup: {
            runtime: runtimeKill.status,
            worker: workerKill.status,
          },
        });
      } catch (err) {
        return errResult("CANCEL_FAILED", err instanceof Error ? err.message : String(err));
      }
    },
  );

  return server;
}

const subcommand = process.argv[2];
if (subcommand === "wait") {
  void runWaitCli(process.argv.slice(3)).then((code) => process.exit(code));
} else if (subcommand === "--help" || subcommand === "-h") {
  process.stdout.write(
    `agent-worker-mcp v${SERVER_VERSION}\n\nCommands:\n  (default)   Run unified MCP server over stdio\n  wait        Block until a ZCode or WorkBuddy task/session completes or waits for input\n\n${WAIT_HELP_TEXT}\n`,
  );
  process.exit(0);
} else {
  const serverHandle = serveStdio(() => createServer());

  process.on("SIGINT", () => {
    void serverHandle.close().finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    void serverHandle.close().finally(() => process.exit(0));
  });
}
