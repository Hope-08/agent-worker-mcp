import { spawn } from "node:child_process";
import readline from "node:readline";
import { getProcessStartTicks, killVerifiedProcessTree } from "../../core/process-identity.js";
import type { StateDb } from "../../store/state-db.js";
import type { TaskRecord, WorkBuddyRuntimePaths } from "../../types.js";
import { mapUnifiedModeToWorkBuddy } from "./workbuddy-discovery.js";

export interface WorkBuddyRunResult {
  response: string;
  usage: Record<string, unknown> | null;
  sessionId: string | null;
}

export async function runWorkBuddyTask(params: {
  runtime: WorkBuddyRuntimePaths;
  task: TaskRecord;
  execDir: string;
  timeoutMs: number;
  db: StateDb;
  onLog: (msg: string) => void;
}): Promise<WorkBuddyRunResult> {
  const { runtime, task, execDir, timeoutMs, db, onLog } = params;
  const permissionMode = mapUnifiedModeToWorkBuddy(task.mode);

  const args: string[] = [
    ...runtime.baseArgs,
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    permissionMode,
  ];
  if (task.model_id) {
    args.push("--model", task.model_id);
  }
  if (task.reasoning_level) {
    args.push("--effort", task.reasoning_level);
  }
  if (task.session_id) {
    args.push("--resume", task.session_id);
  }

  const useShell = process.platform === "win32" && runtime.command.toLowerCase().endsWith(".cmd");
  const child = spawn(runtime.command, args, {
    cwd: execDir,
    env: {
      ...process.env,
      CODEBUDDY_CONFIG_DIR: runtime.configDir,
      CI: "1",
    },
    shell: useShell,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const childPid = child.pid ?? null;
  const childTicks = childPid ? await getProcessStartTicks(childPid) : null;
  if (childPid) {
    db.updateRuntimeIdentity(task.task_id, {
      appServerPid: childPid,
      appServerStartTicks: childTicks,
      providerId: "workbuddy",
    });
  }

  let capturedSessionId = task.session_id;
  let lastAssistantText = "";
  let stderrTail = "";
  let settled = false;
  let resultPayload: WorkBuddyRunResult | null = null;
  let resultError: Error | null = null;

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-4000);
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = typeof msg["type"] === "string" ? msg["type"] : "";
    const subtype = typeof msg["subtype"] === "string" ? msg["subtype"] : "";
    const msgSessionId = typeof msg["session_id"] === "string" ? msg["session_id"] : null;

    if (msgSessionId && msgSessionId !== capturedSessionId) {
      capturedSessionId = msgSessionId;
      db.updateRuntimeIdentity(task.task_id, { sessionId: msgSessionId, providerId: "workbuddy" });
    }

    if (type === "system" && subtype === "init") {
      const model = typeof msg["model"] === "string" ? msg["model"] : null;
      db.updateRuntimeIdentity(task.task_id, {
        ...(msgSessionId ? { sessionId: msgSessionId } : {}),
        providerId: "workbuddy",
        ...(model ? { modelId: model } : {}),
      });
      onLog(`workbuddy init session=${msgSessionId ?? "-"} model=${model ?? "-"} mode=${permissionMode}`);
      return;
    }

    if (type === "assistant") {
      const messageObj = msg["message"] && typeof msg["message"] === "object"
        ? (msg["message"] as Record<string, unknown>)
        : null;
      const content = Array.isArray(messageObj?.["content"]) ? messageObj["content"] : [];
      const texts: string[] = [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b["type"] === "text" && typeof b["text"] === "string") {
          texts.push(b["text"]);
        }
      }
      if (texts.length > 0) {
        lastAssistantText = texts.join("\n");
      }
      return;
    }

    if (type === "result") {
      const isError = msg["is_error"] === true;
      if (isError) {
        const errs = Array.isArray(msg["errors"]) ? msg["errors"].map(String) : [];
        const errMsg = errs.join("; ") || lastAssistantText || `WorkBuddy execution failed (${subtype || "error"})`;
        const code = errMsg.includes("Authentication required") ? "workbuddy_auth_required" : "workbuddy_turn_failed";
        resultError = Object.assign(new Error(errMsg), { code });
        return;
      }

      const response = typeof msg["result"] === "string" && msg["result"].length > 0
        ? msg["result"]
        : lastAssistantText;
      const meta = msg["_meta"] && typeof msg["_meta"] === "object" ? (msg["_meta"] as Record<string, unknown>) : null;
      const usage: Record<string, unknown> = {
        ...(msg["usage"] && typeof msg["usage"] === "object" ? { usage: msg["usage"] } : {}),
        ...(msg["modelUsage"] && typeof msg["modelUsage"] === "object" ? { modelUsage: msg["modelUsage"] } : {}),
        ...(meta?.["codebuddy.ai/sessionCost"] ? { sessionCost: meta["codebuddy.ai/sessionCost"] } : {}),
      };
      resultPayload = {
        response,
        usage: Object.keys(usage).length > 0 ? usage : null,
        sessionId: capturedSessionId,
      };
    }
  });

  // Send prompt over stdin to avoid Windows command-line length limits
  child.stdin.write(task.prompt_text);
  child.stdin.end();

  return new Promise<WorkBuddyRunResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void killVerifiedProcessTree(childPid, childTicks).finally(() => {
        reject(Object.assign(new Error(`Task exceeded timeout (${timeoutMs} ms)`), { code: "task_timeout" }));
      });
    }, timeoutMs);
    timer.unref();

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(Object.assign(new Error(`Failed to spawn WorkBuddy CLI: ${err.message}`), { code: "workbuddy_spawn_failed" }));
    });

    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (resultError) {
        reject(resultError);
        return;
      }
      if (resultPayload) {
        resolve(resultPayload);
        return;
      }
      if (code === 0 && lastAssistantText) {
        resolve({ response: lastAssistantText, usage: null, sessionId: capturedSessionId });
        return;
      }
      const tail = stderrTail.trim().slice(-300);
      reject(
        Object.assign(
          new Error(
            `WorkBuddy CLI exited unexpectedly (code=${String(code)}, signal=${String(signal)})${tail ? `: ${tail}` : ""}`,
          ),
          { code: "workbuddy_exited_unexpectedly" },
        ),
      );
    });
  });
}
