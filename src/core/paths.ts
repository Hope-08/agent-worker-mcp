import { homedir } from "node:os";
import path from "node:path";

export function normalizeFsPath(targetPath: string): string {
  const cleaned = path.resolve(targetPath.trim()).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

export function resolveUserHome(env: NodeJS.ProcessEnv = process.env): string {
  const homeRaw = env["HOME"]?.trim();
  if (process.platform !== "win32") {
    return path.resolve(homeRaw || env["USERPROFILE"]?.trim() || homedir());
  }
  const userProfile = env["USERPROFILE"]?.trim();
  if (homeRaw && userProfile && normalizeFsPath(homeRaw) === normalizeFsPath(userProfile)) {
    return path.resolve(homeRaw);
  }
  return path.resolve(userProfile || homeRaw || homedir());
}

export function resolveDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env["AGENT_WORKER_MCP_DATA_DIR"]?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(resolveUserHome(env), ".agent-worker-mcp");
}
