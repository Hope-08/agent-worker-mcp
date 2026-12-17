import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DiffVerificationSummary, GitCheckpointSnapshot, PathPolicyViolation } from "../types.js";

const execFileAsync = promisify(execFile);

async function runGit(
  cwd: string,
  args: string[],
  extraEnv?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", ["-C", cwd, ...args], {
    timeout: 20_000,
    windowsHide: true,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  });
}

export async function isGitRepository(dir: string): Promise<boolean> {
  if (!existsSync(dir)) return false;
  try {
    const { stdout } = await runGit(dir, ["rev-parse", "--is-inside-work-tree"]);
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

export async function ensureGitRepository(dir: string): Promise<{ initialized: boolean }> {
  if (await isGitRepository(dir)) {
    return { initialized: false };
  }
  await runGit(dir, ["init"]);
  return { initialized: true };
}

async function writeWorkingTreeSnapshot(dir: string): Promise<string | null> {
  const tempIndex = path.join(os.tmpdir(), `awm-idx-${randomUUID()}`);
  try {
    await runGit(dir, ["add", "-A"], { GIT_INDEX_FILE: tempIndex });
    const { stdout } = await runGit(dir, ["write-tree"], { GIT_INDEX_FILE: tempIndex });
    return stdout.trim() || null;
  } catch {
    return null;
  } finally {
    rmSync(tempIndex, { force: true });
  }
}

/**
 * Captures a non-intrusive Git tree snapshot (using a temporary GIT_INDEX_FILE)
 * so dirty pre-task edits are preserved and never attributed to the worker.
 */
export async function captureGitCheckpoint(dir: string): Promise<GitCheckpointSnapshot> {
  const now = new Date().toISOString();
  if (!(await isGitRepository(dir))) {
    return { is_git_repo: false, head_commit: null, baseline_tree: null, captured_at: now };
  }

  let headCommit: string | null = null;
  try {
    const { stdout } = await runGit(dir, ["rev-parse", "HEAD"]);
    headCommit = stdout.trim() || null;
  } catch {
    headCommit = null;
  }

  const baselineTree = await writeWorkingTreeSnapshot(dir);
  return {
    is_git_repo: true,
    head_commit: headCommit,
    baseline_tree: baselineTree,
    captured_at: now,
  };
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  if (normalized === "*" || normalized === "**") return /^.*$/;

  let re = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        i += 1;
        if (normalized[i + 1] === "/") i += 1;
        re += ".*";
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if ("/.+^${}()|[]\\".includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  if (normalized.endsWith("/")) {
    re += ".*";
  } else if (!normalized.includes("*")) {
    re += "(?:/.*)?";
  }
  re += "$";
  return new RegExp(re);
}

export function matchesPathPattern(filePath: string, pattern: string): boolean {
  const normFile = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return globToRegExp(pattern).test(normFile);
}

export function evaluatePathPolicy(
  filesChanged: string[],
  allowedPaths: string[],
  forbiddenPaths: string[],
): PathPolicyViolation[] {
  const violations: PathPolicyViolation[] = [];
  for (const file of filesChanged) {
    const forbiddenHit = forbiddenPaths.find((p) => matchesPathPattern(file, p));
    if (forbiddenHit) {
      violations.push({ path: file, rule: "forbidden_paths", pattern: forbiddenHit });
      continue;
    }
    if (allowedPaths.length > 0 && !allowedPaths.some((p) => matchesPathPattern(file, p))) {
      violations.push({ path: file, rule: "outside_allowed_paths", pattern: allowedPaths.join(", ") });
    }
  }
  return violations;
}

export async function verifyGitDiffAndPolicy(
  dir: string,
  checkpoint: GitCheckpointSnapshot | null,
  allowedPaths: string[],
  forbiddenPaths: string[],
): Promise<DiffVerificationSummary> {
  if (!checkpoint?.is_git_repo || !checkpoint.baseline_tree || !(await isGitRepository(dir))) {
    return {
      available: false,
      is_git_repo: Boolean(checkpoint?.is_git_repo),
      base_ref: checkpoint?.head_commit ?? null,
      files_changed: [],
      diff_stat: "",
      policy_violations: [],
      passed_path_policy: true,
    };
  }

  const afterTree = await writeWorkingTreeSnapshot(dir);
  if (!afterTree) {
    return {
      available: false,
      is_git_repo: true,
      base_ref: checkpoint.head_commit,
      files_changed: [],
      diff_stat: "",
      policy_violations: [],
      passed_path_policy: true,
    };
  }

  const [namesOut, statOut] = await Promise.all([
    runGit(dir, ["diff", "--name-only", checkpoint.baseline_tree, afterTree]),
    runGit(dir, ["diff", "--stat", checkpoint.baseline_tree, afterTree]),
  ]);

  const filesChanged = namesOut.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const violations = evaluatePathPolicy(filesChanged, allowedPaths, forbiddenPaths);

  return {
    available: true,
    is_git_repo: true,
    base_ref: checkpoint.head_commit,
    files_changed: filesChanged,
    diff_stat: statOut.stdout.trim(),
    policy_violations: violations,
    passed_path_policy: violations.length === 0,
  };
}

export async function createManagedWorktree(
  workspaceRoot: string,
  taskId: string,
  dataRoot: string,
  baseRef = "HEAD",
): Promise<{ worktreePath: string; branch: string; baseRef: string }> {
  if (!(await isGitRepository(workspaceRoot))) {
    throw new Error(`NOT_A_GIT_REPO: auto_worktree requires "${workspaceRoot}" to be a Git repository.`);
  }

  const worktreesDir = path.join(dataRoot, "worktrees");
  mkdirSync(worktreesDir, { recursive: true });
  const safeName = taskId.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 64) || "task";
  const suffix = randomUUID().slice(0, 8);
  const worktreePath = path.join(worktreesDir, `${safeName}-${suffix}`);
  const branch = `awm/${safeName}-${suffix}`;

  await runGit(workspaceRoot, ["worktree", "add", "-b", branch, worktreePath, baseRef]);
  return { worktreePath, branch, baseRef };
}

export async function cleanupManagedWorktree(
  workspaceRoot: string,
  worktreePath: string,
  branch: string | null,
  force = false,
): Promise<{
  removed: boolean;
  reason?: string;
  uncommitted_files?: string[];
  unmerged_commits?: string[];
}> {
  if (!existsSync(worktreePath)) {
    if (branch && (await isGitRepository(workspaceRoot))) {
      await runGit(workspaceRoot, ["branch", force ? "-D" : "-d", branch]).catch(() => void 0);
    }
    return { removed: true };
  }

  if (!force) {
    const statusOut = await runGit(worktreePath, ["status", "--porcelain"]).catch(() => ({ stdout: "", stderr: "" }));
    const uncommitted = statusOut.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (uncommitted.length > 0) {
      return {
        removed: false,
        reason: "WORKTREE_DIRTY: worktree has uncommitted changes. Review/commit them or pass force=true to discard.",
        uncommitted_files: uncommitted,
      };
    }

    if (branch) {
      const unmergedOut = await runGit(workspaceRoot, ["log", `HEAD..${branch}`, "--oneline"]).catch(() => ({
        stdout: "",
        stderr: "",
      }));
      const unmerged = unmergedOut.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (unmerged.length > 0) {
        return {
          removed: false,
          reason: "WORKTREE_UNMERGED: branch has commits not merged into HEAD. Merge/cherry-pick them or pass force=true.",
          unmerged_commits: unmerged,
        };
      }
    }
  }

  await runGit(workspaceRoot, ["worktree", "remove", ...(force ? ["--force"] : []), worktreePath]);
  if (branch) {
    await runGit(workspaceRoot, ["branch", force ? "-D" : "-d", branch]).catch(() => void 0);
  }
  return { removed: true };
}
