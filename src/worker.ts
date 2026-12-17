import path from "node:path";
import { verifyGitDiffAndPolicy } from "./core/git-ops.js";
import { normalizeFsPath } from "./core/paths.js";
import { getProcessStartTicks } from "./core/process-identity.js";
import { extractAgentReport } from "./core/task-prompt.js";
import { discoverWorkBuddyRuntime } from "./providers/workbuddy/workbuddy-discovery.js";
import { runWorkBuddyTask } from "./providers/workbuddy/workbuddy-runner.js";
import {
  registerDesktopTaskSafe,
  updateDesktopTaskStatusSafe,
  type DesktopIndexSyncEntry,
} from "./providers/zcode/desktop-index.js";
import { discoverZCodeRuntime } from "./providers/zcode/zcode-discovery.js";
import { extractCatalogFromSnapshot, resolveModelTarget, ZCodeRpcClient } from "./providers/zcode/zcode-rpc.js";
import { StateDb } from "./store/state-db.js";
import type { GitCheckpointSnapshot, TaskPackageInput, TaskRecord, UnifiedMode } from "./types.js";

const DEFAULT_TIMEOUT_SEC = 3600;

function logStage(message: string): void {
  const ts = new Date().toISOString();
  process.stderr.write(`[${ts}] [worker] ${message}\n`);
}

function mapUnifiedModeToZCode(mode: UnifiedMode): "yolo" | "build" | "edit" | "plan" | "guarded" {
  switch (mode) {
    case "bypassPermissions":
      return "yolo";
    case "acceptEdits":
      return "edit";
    case "default":
    case "dontAsk":
    case "auto":
      return "guarded";
    case "yolo":
    case "build":
    case "edit":
    case "plan":
    case "guarded":
      return mode;
  }
}

async function runZCodeTask(params: {
  db: StateDb;
  task: TaskRecord;
  execDir: string;
  workspaceRoot: string;
  timeoutMs: number;
}): Promise<{ response: string; usage: Record<string, unknown> | null; desktopEntry: DesktopIndexSyncEntry | null }> {
  const { db, task, execDir, workspaceRoot, timeoutMs } = params;
  const runtime = discoverZCodeRuntime();
  const zcodeMode = mapUnifiedModeToZCode(task.mode as UnifiedMode);

  let client: ZCodeRpcClient | null = null;
  let desktopEntry: DesktopIndexSyncEntry | null = null;
  let settled = false;

  try {
    let resolveTurn!: (payload: { response: string; usage: Record<string, unknown> | null }) => void;
    let rejectTurn!: (err: Error) => void;
    const turnPromise = new Promise<{ response: string; usage: Record<string, unknown> | null }>((res, rej) => {
      resolveTurn = res;
      rejectTurn = rej;
    });

    let activeSessionId = task.session_id;
    let activeTurnId: string | null = null;
    let awaitingTurnStart = false;
    let lastSeq = 0;

    client = await ZCodeRpcClient.spawn(runtime, execDir, {
      onRuntimeIdentity: ({ pid, startTicks }) => {
        db.updateRuntimeIdentity(task.task_id, { appServerPid: pid, appServerStartTicks: startTicks });
      },
      onSessionEvent: (type, payload, raw) => {
        if (settled) return;
        const evSession = typeof raw["sessionId"] === "string" ? raw["sessionId"] : undefined;
        if (evSession && activeSessionId && evSession !== activeSessionId) return;

        const seq = typeof raw["seq"] === "number" ? raw["seq"] : null;
        if (seq !== null) {
          if (seq <= lastSeq) return;
          lastSeq = seq;
        }

        const turnId =
          typeof raw["turnId"] === "string"
            ? raw["turnId"]
            : typeof payload["turnId"] === "string"
              ? payload["turnId"]
              : null;

        if (awaitingTurnStart && type !== "turn.started") return;
        if (activeTurnId && turnId && turnId !== activeTurnId) return;

        if (type === "turn.started") {
          if (turnId) activeTurnId = turnId;
          awaitingTurnStart = false;
          logStage(`event=turn.started session=${activeSessionId ?? "-"} turn=${activeTurnId ?? "-"}`);
        } else if (type === "turn.completed") {
          logStage(`event=turn.completed session=${activeSessionId ?? "-"} turn=${activeTurnId ?? "-"}`);
          const response = typeof payload["response"] === "string" ? payload["response"] : "";
          const usage =
            payload["usage"] && typeof payload["usage"] === "object" && !Array.isArray(payload["usage"])
              ? (payload["usage"] as Record<string, unknown>)
              : null;
          resolveTurn({ response, usage });
        } else if (type === "turn.failed") {
          const errObj = (payload["error"] && typeof payload["error"] === "object" ? payload["error"] : {}) as Record<string, unknown>;
          const msg = typeof errObj["message"] === "string" ? errObj["message"] : "ZCode turn failed";
          const code = typeof errObj["code"] === "string" ? errObj["code"] : "zcode_turn_failed";
          logStage(`event=turn.failed code=${code} error=${msg}`);
          rejectTurn(Object.assign(new Error(msg), { code }));
        }
      },
      onInteractionRequest: async (requestId, method, reqParams) => {
        logStage(`interaction requested method=${method} requestId=${requestId}`);
        db.createInteraction(requestId, task.task_id, method, reqParams);
        try {
          const reply = await waitForInteractionReply(db, task.task_id, requestId, timeoutMs);
          logStage(`interaction replied requestId=${requestId}`);
          db.setStatus(task.task_id, "running");
          return reply;
        } catch (err) {
          logStage(`interaction failed requestId=${requestId} error=${err instanceof Error ? err.message : String(err)}`);
          db.setStatus(task.task_id, "running");
          throw err;
        }
      },
    });

    const snapshot = activeSessionId
      ? await client.request("session/resume", {
          sessionId: activeSessionId,
          workspace: { workspacePath: execDir, workspaceKey: workspaceRoot },
        })
      : await client.request("session/create", {
          workspace: { workspacePath: execDir, workspaceKey: workspaceRoot },
          mode: zcodeMode,
          persistence: "immediate",
        });

    const snapObj = (snapshot && typeof snapshot === "object" ? snapshot : {}) as Record<string, unknown>;
    const sessObj = (snapObj["session"] && typeof snapObj["session"] === "object" ? snapObj["session"] : {}) as Record<string, unknown>;
    const sessionId = typeof sessObj["sessionId"] === "string" ? sessObj["sessionId"] : activeSessionId;
    if (!sessionId) throw new Error("ZCode app-server did not return session.sessionId");
    activeSessionId = sessionId;
    db.updateRuntimeIdentity(task.task_id, { sessionId });
    logStage(`session ready (${task.session_id ? "resumed" : "created"}) session=${sessionId}`);

    if (task.session_id) {
      await client.request("session/setMode", { sessionId, mode: zcodeMode });
    }

    const catalog = extractCatalogFromSnapshot(snapshot);
    let selectedProvider = catalog.current?.provider_id ?? null;
    let selectedModel = catalog.current?.model_id ?? null;
    let selectedReasoning = catalog.current?.reasoning_level ?? null;

    if (task.model_id) {
      const target = resolveModelTarget(catalog.models, {
        ...(task.provider_id ? { provider_id: task.provider_id } : {}),
        model_id: task.model_id,
        ...(task.reasoning_level ? { reasoning_level: task.reasoning_level } : {}),
      });
      const needsSwitch =
        catalog.current?.provider_id !== target.providerId ||
        catalog.current?.model_id !== target.modelId ||
        (target.reasoningLevel !== undefined && catalog.current?.reasoning_level !== target.reasoningLevel);

      if (needsSwitch) {
        logStage(
          `setting session model -> ${target.providerId}/${target.modelId}${target.reasoningLevel ? ` (reasoning=${target.reasoningLevel})` : ""}`,
        );
        await client.request("session/setModel", {
          sessionId,
          model: {
            providerId: target.providerId,
            modelId: target.modelId,
            ...(target.reasoningLevel ? { options: { reasoningLevel: target.reasoningLevel } } : {}),
          },
          persistAsWorkspaceLastUsed: false,
        });
      }
      selectedProvider = target.providerId;
      selectedModel = target.modelId;
      selectedReasoning = target.reasoningLevel ?? catalog.current?.reasoning_level ?? null;
    } else {
      logStage(
        `using default model -> ${selectedProvider ?? "-"}/${selectedModel ?? "-"}${selectedReasoning ? ` (reasoning=${selectedReasoning})` : ""}`,
      );
    }

    db.updateRuntimeIdentity(task.task_id, {
      sessionId,
      providerId: selectedProvider,
      modelId: selectedModel,
      reasoningLevel: selectedReasoning,
    });

    const isWorktree = normalizeFsPath(execDir) !== normalizeFsPath(workspaceRoot);
    desktopEntry = {
      databasePath: runtime.tasksIndexPath,
      workspaceKey: workspaceRoot,
      workspacePath: workspaceRoot,
      rootPath: execDir,
      worktreeRoot: isWorktree ? execDir : null,
      projectId: task.project_id,
      sessionId,
      taskId: task.task_id,
      title: task.task_id,
      model: selectedProvider && selectedModel ? `${selectedProvider}/${selectedModel}` : selectedModel,
      provider: "glm",
      mode: zcodeMode,
    };
    registerDesktopTaskSafe(desktopEntry);

    const runtimeObj = (snapObj["runtime"] && typeof snapObj["runtime"] === "object" ? snapObj["runtime"] : {}) as Record<string, unknown>;
    lastSeq = typeof runtimeObj["eventSeq"] === "number" ? runtimeObj["eventSeq"] : 0;
    awaitingTurnStart = lastSeq > 0;

    await client.request("session/subscribe", {
      sessionId,
      deliveryKind: "desktop-continuous",
      includeSnapshot: false,
      afterSeq: lastSeq,
    });

    await client.request("session/send", { sessionId, content: task.prompt_text });
    logStage(`prompt dispatched timeout=${Math.round(timeoutMs / 1000)}s`);

    const timeoutTimer = setTimeout(() => {
      logStage(`timeout reached (${timeoutMs}ms)`);
      rejectTurn(Object.assign(new Error(`Task exceeded timeout (${timeoutMs} ms)`), { code: "task_timeout" }));
    }, timeoutMs);
    timeoutTimer.unref();

    const turnResult = await turnPromise.finally(() => clearTimeout(timeoutTimer));
    settled = true;
    return { ...turnResult, desktopEntry };
  } catch (err) {
    settled = true;
    if (desktopEntry) updateDesktopTaskStatusSafe(desktopEntry, "error");
    throw err;
  } finally {
    if (client) await client.close().catch(() => void 0);
  }
}

async function main(): Promise<void> {
  const [, , dataRootArg, taskIdArg] = process.argv;
  if (!dataRootArg || !taskIdArg) {
    console.error("Usage: worker.js <dataRoot> <taskId>");
    process.exit(1);
  }

  const db = new StateDb(dataRootArg);
  const task = db.getTask(taskIdArg);
  if (!task) {
    console.error(`Unknown task: ${taskIdArg}`);
    db.close();
    process.exit(1);
    return;
  }

  const myTicks = await getProcessStartTicks(process.pid);
  db.markWorkerStarted(task.task_id, process.pid, myTicks);

  const taskInput = JSON.parse(task.task_json) as TaskPackageInput;
  const checkpoint = task.checkpoint_json ? (JSON.parse(task.checkpoint_json) as GitCheckpointSnapshot) : null;
  const timeoutMs = Math.max(60, Math.min(14_400, taskInput.timeout_sec ?? DEFAULT_TIMEOUT_SEC)) * 1000;
  const execDir = path.resolve(task.execution_dir);
  const workspaceRoot = path.resolve(task.workspace);

  logStage(
    `started provider=${task.provider} task=${task.task_id} attempt=${task.attempt} mode=${task.mode} pid=${process.pid} execDir="${execDir}"`,
  );

  let desktopEntry: DesktopIndexSyncEntry | null = null;
  try {
    let response: string;
    let usage: Record<string, unknown> | null;

    if (task.provider === "workbuddy") {
      const runtime = discoverWorkBuddyRuntime();
      logStage(`workbuddy runtime source=${runtime.source} configDir="${runtime.configDir}"`);
      const wbRes = await runWorkBuddyTask({
        runtime,
        task,
        execDir,
        timeoutMs,
        db,
        onLog: logStage,
      });
      response = wbRes.response;
      usage = wbRes.usage;
    } else {
      const zRes = await runZCodeTask({ db, task, execDir, workspaceRoot, timeoutMs });
      response = zRes.response;
      usage = zRes.usage;
      desktopEntry = zRes.desktopEntry;
    }

    const diffSummary = await verifyGitDiffAndPolicy(
      execDir,
      checkpoint,
      taskInput.allowed_paths,
      taskInput.forbidden_paths,
    );
    const report = extractAgentReport(response);
    db.finishCompleted(task.task_id, {
      resultText: response,
      report,
      usage,
      diffSummary,
    });
    logStage(
      `finished completed provider=${task.provider} files_changed=${diffSummary.files_changed.length} policy_ok=${diffSummary.passed_path_policy}`,
    );
    if (desktopEntry) updateDesktopTaskStatusSafe(desktopEntry, "completed");
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
        ? (err as { code: string }).code
        : "worker_failed";
    const msg = err instanceof Error ? err.message : String(err);
    const diffSummary = await verifyGitDiffAndPolicy(
      execDir,
      checkpoint,
      taskInput.allowed_paths,
      taskInput.forbidden_paths,
    ).catch(() => null);
    logStage(`finished failed provider=${task.provider} code=${code} error=${msg}`);
    db.finishFailed(task.task_id, code, msg, "failed", diffSummary);
  } finally {
    db.close();
  }
}

async function waitForInteractionReply(
  db: StateDb,
  taskId: string,
  requestId: string,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + Math.min(timeoutMs, 1_800_000);
  while (Date.now() < deadline) {
    const task = db.getTask(taskId);
    if (!task || task.status === "cancelled" || task.status === "failed") {
      throw new Error("Task was cancelled or terminated while waiting for reply");
    }
    const rec = db.getInteraction(requestId);
    if (rec?.status === "replied" && rec.reply_json) {
      return JSON.parse(rec.reply_json) as Record<string, unknown>;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for interaction reply on ${requestId}`);
}

void main();
