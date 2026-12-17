import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  captureGitCheckpoint,
  cleanupManagedWorktree,
  createManagedWorktree,
  verifyGitDiffAndPolicy,
} from "./git-ops.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "awm-git-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function initGitRepo(repoDir: string): void {
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore" });
  mkdirSync(path.join(repoDir, "src"), { recursive: true });
  writeFileSync(path.join(repoDir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  writeFileSync(path.join(repoDir, "README.md"), "# Demo\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
}

describe("git-ops checkpoint, diff policy, and auto_worktree", () => {
  it("isolates pre-existing dirty edits and enforces allowed_paths / forbidden_paths", async () => {
    const repo = makeTempDir();
    initGitRepo(repo);

    // Pre-existing dirty edit before task starts should NOT be flagged as worker change
    writeFileSync(path.join(repo, "README.md"), "# Dirty Before Task\n", "utf8");

    const checkpoint = await captureGitCheckpoint(repo);
    assert.equal(checkpoint.is_git_repo, true);
    assert.ok(checkpoint.baseline_tree);

    // Worker modifies allowed file and a forbidden file
    writeFileSync(path.join(repo, "src", "app.ts"), "export const v = 2;\n", "utf8");
    writeFileSync(path.join(repo, ".env"), "SECRET=123\n", "utf8");

    const diff = await verifyGitDiffAndPolicy(repo, checkpoint, ["src/"], [".env"]);
    assert.equal(diff.available, true);
    assert.equal(diff.files_changed.includes("README.md"), false);
    assert.equal(diff.files_changed.includes("src/app.ts"), true);
    assert.equal(diff.files_changed.includes(".env"), true);
    assert.equal(diff.passed_path_policy, false);
    assert.equal(diff.policy_violations.length, 1);
    assert.equal(diff.policy_violations[0]?.rule, "forbidden_paths");
    assert.equal(diff.policy_violations[0]?.path, ".env");
  });

  it("creates managed worktrees and blocks cleanup when dirty unless force=true", async () => {
    const repo = makeTempDir();
    const dataRoot = makeTempDir();
    initGitRepo(repo);

    const wt = await createManagedWorktree(repo, "task-wt-1", dataRoot);
    assert.equal(existsSync(wt.worktreePath), true);
    assert.ok(wt.branch.startsWith("awm/task-wt-1-"));

    // Dirty edit blocks non-forced cleanup
    writeFileSync(path.join(wt.worktreePath, "src", "app.ts"), "export const v = 99;\n", "utf8");
    const blocked = await cleanupManagedWorktree(repo, wt.worktreePath, wt.branch, false);
    assert.equal(blocked.removed, false);
    assert.match(blocked.reason ?? "", /WORKTREE_DIRTY/);
    assert.equal(existsSync(wt.worktreePath), true);

    // Forced cleanup removes worktree and branch cleanly
    const forced = await cleanupManagedWorktree(repo, wt.worktreePath, wt.branch, true);
    assert.equal(forced.removed, true);
    assert.equal(existsSync(wt.worktreePath), false);
  });
});
