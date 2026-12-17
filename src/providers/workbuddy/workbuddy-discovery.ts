import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { resolveUserHome } from "../../core/paths.js";
import type { ModelCatalogEntry, WorkBuddyRuntimePaths } from "../../types.js";

const WORKBUDDY_DEFAULT_MODELS: ModelCatalogEntry[] = [
  {
    provider_id: "workbuddy",
    model_id: "default-model",
    label: "Default Model (CodeBuddy/WorkBuddy)",
    reasoning_levels: [
      { value: "minimal", label: "Minimal" },
      { value: "low", label: "Low" },
      { value: "medium", label: "Medium" },
      { value: "high", label: "High" },
      { value: "xhigh", label: "XHigh" },
      { value: "max", label: "Max" },
    ],
    reasoning_default_level: "medium",
  },
  {
    provider_id: "workbuddy",
    model_id: "fast-model",
    label: "Fast Model",
  },
  {
    provider_id: "workbuddy",
    model_id: "balanced-model",
    label: "Balanced Model",
  },
  {
    provider_id: "workbuddy",
    model_id: "primary-model",
    label: "Primary Model",
  },
  {
    provider_id: "workbuddy",
    model_id: "deep-model",
    label: "Deep Reasoning Model",
  },
];

export function resolveWorkBuddyDataPaths(env: NodeJS.ProcessEnv = process.env): {
  userHome: string;
  configDir: string;
  desktopDataDir: string;
} {
  const userHome = resolveUserHome(env);
  const explicitConfig = env["WORKBUDDY_WORKER_CONFIG_DIR"]?.trim() || env["CODEBUDDY_CONFIG_DIR"]?.trim();
  const isolatedDefault = path.join(userHome, ".workbuddy-worker");
  const legacyDefault = path.join(userHome, ".codebuddy");
  const configDir = explicitConfig
    ? path.resolve(explicitConfig)
    : existsSync(isolatedDefault)
      ? isolatedDefault
      : legacyDefault;

  return {
    userHome,
    configDir,
    desktopDataDir: path.join(userHome, ".workbuddy-ai"),
  };
}

function findNpxCachedCodeBuddy(env: NodeJS.ProcessEnv): string | null {
  const localAppData = env["LOCALAPPDATA"]?.trim();
  if (!localAppData) return null;
  const npxRoot = path.join(localAppData, "npm-cache", "_npx");
  if (!existsSync(npxRoot)) return null;
  try {
    const entries = readdirSync(npxRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(
        npxRoot,
        entry.name,
        "node_modules",
        "@tencent-ai",
        "codebuddy-code",
        "bin",
        "codebuddy",
      );
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // ignore cache scan errors
  }
  return null;
}

function findGlobalCodeBuddyBin(env: NodeJS.ProcessEnv): string | null {
  const explicit = env["CODEBUDDY_CLI_PATH"]?.trim();
  if (explicit && existsSync(explicit)) return path.resolve(explicit);

  if (process.platform === "win32") {
    const appData = env["APPDATA"]?.trim();
    if (appData) {
      const globalJs = path.join(appData, "npm", "node_modules", "@tencent-ai", "codebuddy-code", "bin", "codebuddy");
      if (existsSync(globalJs)) return globalJs;
    }
  } else {
    for (const candidate of [
      "/usr/local/lib/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy",
      "/usr/lib/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy",
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function discoverWorkBuddyRuntime(env: NodeJS.ProcessEnv = process.env): WorkBuddyRuntimePaths {
  const { configDir, desktopDataDir } = resolveWorkBuddyDataPaths(env);

  const globalEntry = findGlobalCodeBuddyBin(env);
  if (globalEntry) {
    return {
      command: process.execPath,
      baseArgs: [globalEntry],
      configDir,
      desktopDataDir,
      source: "global_cli",
    };
  }

  const npxCached = findNpxCachedCodeBuddy(env);
  if (npxCached) {
    return {
      command: process.execPath,
      baseArgs: [npxCached],
      configDir,
      desktopDataDir,
      source: "npx_cache",
    };
  }

  const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";
  return {
    command: npxCmd,
    baseArgs: ["-y", "@tencent-ai/codebuddy-code"],
    configDir,
    desktopDataDir,
    source: "npx_fallback",
  };
}

export function getWorkBuddyModelCatalog(): {
  current_model: { provider_id: string; model_id: string; reasoning_level: string | null };
  models: ModelCatalogEntry[];
} {
  return {
    current_model: {
      provider_id: "workbuddy",
      model_id: "default-model",
      reasoning_level: "medium",
    },
    models: WORKBUDDY_DEFAULT_MODELS,
  };
}

export function mapUnifiedModeToWorkBuddy(mode: string): string {
  switch (mode) {
    case "yolo":
    case "bypassPermissions":
      return "bypassPermissions";
    case "build":
    case "edit":
    case "acceptEdits":
      return "acceptEdits";
    case "plan":
      return "plan";
    case "dontAsk":
      return "dontAsk";
    case "auto":
      return "auto";
    case "guarded":
    case "default":
    default:
      return "default";
  }
}
