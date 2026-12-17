import assert from "node:assert/strict";
import test from "node:test";
import type { InspectSessionResult } from "../observer/agent-observer.js";
import { parseWaitArgs, waitForCompletion } from "./wait.js";

function makeSnapshot(overrides: Partial<InspectSessionResult> = {}): InspectSessionResult {
  return {
    found: true,
    provider: "zcode",
    session_id: "sess-1",
    task_id: "task-1",
    project_id: null,
    project_name: null,
    effective_state: "running_active",
    diagnosis: "running",
    task: null,
    session: {
      id: "sess-1",
      parent_id: null,
      directory: "F:/demo",
      title: "Demo",
      last_outcome: null,
      trace_id: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      idle_seconds: 0,
      deleted: false,
    },
    desktop_task: null,
    runtime_presence: { active: true, owner_id: null, process_id: 123, pid_alive: true },
    model_info: { provider_id: null, model_id: null, mode: null, reasoning_level: null, last_error: null },
    todos: [],
    todo_summary: { total: 0, completed: 0, in_progress: 0, pending: 0 },
    pending_interactions: [],
    recent_tools: [],
    recent_messages: [],
    diff_summary: null,
    result_text: null,
    report: null,
    usage: null,
    ...overrides,
  };
}

test("parseWaitArgs defaults to 4h timeout and 900s idle-timeout, and accepts --timeout 0", () => {
  const defaults = parseWaitArgs(["task-1"]);
  assert.equal(defaults.timeoutSec, 14400);
  assert.equal(defaults.idleTimeoutSec, 900);

  const custom = parseWaitArgs(["task-1", "--timeout", "0", "--idle-timeout", "120"]);
  assert.equal(custom.timeoutSec, 0);
  assert.equal(custom.idleTimeoutSec, 120);
});

test("waitForCompletion resets idle watchdog on new activity and completes cleanly", async () => {
  let step = 0;
  const observer = {
    async inspectSession(): Promise<InspectSessionResult> {
      step += 1;
      if (step <= 3) {
        return makeSnapshot({
          recent_messages: [{ message_id: `msg-${step}`, text: `step ${step}`, updated_at: new Date().toISOString() }],
        });
      }
      return makeSnapshot({ effective_state: "completed", diagnosis: "done" });
    },
  };

  const outcome = await waitForCompletion(observer, {
    help: false,
    target: "task-1",
    timeoutSec: 0,
    idleTimeoutSec: 0.12,
    intervalMs: 25,
    heartbeatSec: 0,
    quiet: true,
    notify: false,
  });

  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.reason, "completed");
  assert.equal(outcome.next_action, undefined);
});

test("waitForCompletion returns idle_timeout and next_action when active task stalls", async () => {
  const frozenAt = new Date(Date.now() - 60_000).toISOString();
  const observer = {
    async inspectSession(): Promise<InspectSessionResult> {
      return makeSnapshot({
        session: {
          id: "sess-1",
          parent_id: null,
          directory: "F:/demo",
          title: "Demo",
          last_outcome: null,
          trace_id: null,
          created_at: frozenAt,
          updated_at: frozenAt,
          idle_seconds: 60,
          deleted: false,
        },
      });
    },
  };

  const outcome = await waitForCompletion(observer, {
    help: false,
    target: "task-1",
    timeoutSec: 0,
    idleTimeoutSec: 0.06,
    intervalMs: 20,
    heartbeatSec: 0,
    quiet: true,
    notify: false,
  });

  assert.equal(outcome.exitCode, 124);
  assert.equal(outcome.reason, "idle_timeout");
  assert.match(outcome.next_action ?? "", /agent-worker-mcp wait task-1/);
});
