import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.join(__dirname, "index.js");

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "awm-smoke-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function seedTempZCodeHome(zcodeHome: string): void {
  const v2Dir = path.join(zcodeHome, "v2");
  mkdirSync(v2Dir, { recursive: true });
  writeFileSync(path.join(v2Dir, "provider_config.json"), "{}\n", "utf8");
  const db = new DatabaseSync(path.join(v2Dir, "tasks-index.sqlite"));
  try {
    db.exec(`
      CREATE TABLE hosts (
        host_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        target_json TEXT,
        membership_id TEXT,
        position INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE projects (
        project_id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL REFERENCES hosts(host_id),
        name TEXT NOT NULL,
        name_overridden INTEGER NOT NULL DEFAULT 0,
        position INTEGER NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        pinned_at INTEGER,
        deleted INTEGER NOT NULL DEFAULT 0,
        deleted_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX idx_projects_host_name ON projects(host_id, name) WHERE deleted = 0;
      CREATE TABLE project_roots (
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        root_path TEXT NOT NULL,
        position INTEGER NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(project_id, root_path)
      );
      CREATE TABLE tasks (
        workspace_key TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        workspace_identity TEXT,
        task_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        task_status TEXT,
        provider TEXT,
        mode TEXT NOT NULL DEFAULT 'build',
        model TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        unread_at INTEGER,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0,
        title_overridden INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT NOT NULL DEFAULT '{}',
        searchable_text TEXT NOT NULL DEFAULT '',
        host_id TEXT,
        root_path TEXT,
        project_id TEXT,
        cli_deleted INTEGER DEFAULT 0,
        worktree_root TEXT,
        PRIMARY KEY (workspace_key, task_id)
      );
    `);
  } finally {
    db.close();
  }
}

class StdioRpcHarness {
  readonly #child: ReturnType<typeof spawn>;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  #nextId = 1;

  constructor(dataRoot: string, zcodeHome: string, wbConfigDir: string) {
    this.#child = spawn(process.execPath, [SERVER_ENTRY], {
      env: {
        ...process.env,
        AGENT_WORKER_MCP_DATA_DIR: dataRoot,
        ZCODE_HOME: zcodeHome,
        WORKBUDDY_WORKER_CONFIG_DIR: wbConfigDir,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const rl = readline.createInterface({ input: this.#child.stdout!, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
      if (msg.id !== undefined && this.#pending.has(msg.id)) {
        const call = this.#pending.get(msg.id)!;
        clearTimeout(call.timer);
        this.#pending.delete(msg.id);
        if (msg.error) call.reject(new Error(JSON.stringify(msg.error)));
        else call.resolve(msg.result);
      }
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 10_000);
      this.#pending.set(id, { resolve, reject, timer });
      this.#child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.#child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async close(): Promise<number | null> {
    this.#child.stdin!.end();
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 2000);
      this.#child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }
}

describe("Unified agent-worker-mcp stdio smoke check", () => {
  it("initializes, lists 12 tools, probes both providers, manages projects, and validates schemas", async () => {
    const dataRoot = makeTempDir();
    const zcodeHome = makeTempDir();
    const wbConfigDir = makeTempDir();
    seedTempZCodeHome(zcodeHome);

    const rpc = new StdioRpcHarness(dataRoot, zcodeHome, wbConfigDir);
    try {
      const init = (await rpc.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "awm-smoke", version: "1.0.0" },
      })) as { instructions?: string };
      assert.ok(init.instructions && init.instructions.includes("agent-worker-mcp wait"));
      assert.ok(init.instructions && init.instructions.includes("workbuddy"));
      rpc.notify("notifications/initialized");

      const listRes = (await rpc.request("tools/list")) as { tools: Array<{ name: string }> };
      assert.deepEqual(
        listRes.tools.map((t) => t.name).sort(),
        [
          "agent_cancel",
          "agent_cleanup_worktree",
          "agent_continue",
          "agent_create_project",
          "agent_doctor",
          "agent_inspect_session",
          "agent_list_projects",
          "agent_list_sessions",
          "agent_models",
          "agent_reply",
          "agent_start",
          "agent_watch_session",
        ],
      );

      const doctor = (await rpc.request("tools/call", { name: "agent_doctor", arguments: {} })) as {
        isError?: boolean;
        structuredContent?: { ok?: boolean; providers?: { zcode?: unknown; workbuddy?: unknown } };
      };
      assert.ok(!doctor.isError);
      assert.equal(doctor.structuredContent?.ok, true);
      assert.ok(doctor.structuredContent?.providers?.zcode);
      assert.ok(doctor.structuredContent?.providers?.workbuddy);

      const wbModels = (await rpc.request("tools/call", {
        name: "agent_models",
        arguments: { provider: "workbuddy" },
      })) as {
        isError?: boolean;
        structuredContent?: { ok?: boolean; provider?: string; models?: unknown[] };
      };
      assert.ok(!wbModels.isError);
      assert.equal(wbModels.structuredContent?.provider, "workbuddy");
      assert.ok((wbModels.structuredContent?.models?.length ?? 0) > 0);

      const newProjDir = path.join(dataRoot, "UnifiedDemo");
      const created = (await rpc.request("tools/call", {
        name: "agent_create_project",
        arguments: { workspace: newProjDir, create_directory: true },
      })) as { isError?: boolean; structuredContent?: { created?: boolean; project?: { project_id?: string } } };
      assert.ok(!created.isError);
      assert.equal(created.structuredContent?.created, true);
      assert.equal(existsSync(newProjDir), true);

      const listed = (await rpc.request("tools/call", {
        name: "agent_list_projects",
        arguments: { workspace: newProjDir },
      })) as { isError?: boolean; structuredContent?: { count?: number } };
      assert.ok(!listed.isError);
      assert.equal(listed.structuredContent?.count, 1);

      // WorkBuddy project creation works independently (directory + git init, no ZCode DB required)
      const wbProjDir = path.join(dataRoot, "WorkBuddyApp");
      const wbCreated = (await rpc.request("tools/call", {
        name: "agent_create_project",
        arguments: { provider: "workbuddy", workspace: wbProjDir, create_directory: true, init_git: true },
      })) as {
        isError?: boolean;
        structuredContent?: { created?: boolean; git_initialized?: boolean; directory_created?: boolean };
      };
      assert.ok(!wbCreated.isError);
      assert.equal(wbCreated.structuredContent?.created, true);
      assert.equal(wbCreated.structuredContent?.directory_created, true);
      assert.equal(wbCreated.structuredContent?.git_initialized, true);
      assert.equal(existsSync(path.join(wbProjDir, ".git")), true);

      // Seed a WorkBuddy JSONL transcript and verify agent_list_projects(provider="workbuddy") discovers it
      const wbProjTranscriptDir = path.join(wbConfigDir, "projects", "WorkBuddyApp");
      mkdirSync(wbProjTranscriptDir, { recursive: true });
      writeFileSync(
        path.join(wbProjTranscriptDir, "sess-wb-1.jsonl"),
        `${JSON.stringify({ type: "system", subtype: "init", cwd: wbProjDir, model: "deepseek-v4.1-flash" })}\n`,
        "utf8",
      );
      const wbListed = (await rpc.request("tools/call", {
        name: "agent_list_projects",
        arguments: { provider: "workbuddy", workspace: wbProjDir },
      })) as { isError?: boolean; structuredContent?: { count?: number; projects?: Array<{ name?: string }> } };
      assert.ok(!wbListed.isError);
      assert.equal(wbListed.structuredContent?.count, 1);
      assert.equal(wbListed.structuredContent?.projects?.[0]?.name, "WorkBuddyApp");

      const sessions = (await rpc.request("tools/call", {
        name: "agent_list_sessions",
        arguments: { provider: "workbuddy", limit: 5, offset: 0 },
      })) as { isError?: boolean; structuredContent?: { total?: number } };
      assert.ok(!sessions.isError);
      assert.equal(typeof sessions.structuredContent?.total, "number");

      const badStart = (await rpc.request("tools/call", {
        name: "agent_start",
        arguments: {
          task_id: "bad-both-wt",
          provider: "workbuddy",
          workspace: dataRoot,
          auto_worktree: true,
          worktree_path: dataRoot,
          objective: "Test",
        },
      })) as { isError?: boolean; structuredContent?: { error?: { code?: string } } };
      assert.equal(badStart.isError, true);
      assert.equal(badStart.structuredContent?.error?.code, "INVALID_WORKTREE");
    } finally {
      const code = await rpc.close();
      assert.equal(code, 0);
    }
  });
});
