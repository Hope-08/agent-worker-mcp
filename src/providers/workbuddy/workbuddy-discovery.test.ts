import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  getWorkBuddyModelCatalog,
  mapUnifiedModeToWorkBuddy,
  resolveWorkBuddyDataPaths,
} from "./workbuddy-discovery.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "awm-wb-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("workbuddy discovery and mode mapping", () => {
  it("prefers isolated ~/.workbuddy-worker when present and respects explicit overrides", () => {
    const fakeHome = makeTempDir();
    const isolated = path.join(fakeHome, ".workbuddy-worker");
    mkdirSync(isolated, { recursive: true });

    const resolved = resolveWorkBuddyDataPaths({ USERPROFILE: fakeHome, HOME: fakeHome });
    assert.equal(resolved.configDir, isolated);

    const explicit = path.join(fakeHome, "custom-wb");
    const overridden = resolveWorkBuddyDataPaths({
      USERPROFILE: fakeHome,
      WORKBUDDY_WORKER_CONFIG_DIR: explicit,
    });
    assert.equal(overridden.configDir, explicit);
  });

  it("maps unified modes to CodeBuddy permission modes and returns model catalog", () => {
    assert.equal(mapUnifiedModeToWorkBuddy("yolo"), "bypassPermissions");
    assert.equal(mapUnifiedModeToWorkBuddy("build"), "acceptEdits");
    assert.equal(mapUnifiedModeToWorkBuddy("plan"), "plan");
    assert.equal(mapUnifiedModeToWorkBuddy("guarded"), "default");

    const catalog = getWorkBuddyModelCatalog();
    assert.equal(catalog.current_model.provider_id, "workbuddy");
    assert.ok(catalog.models.some((m) => m.model_id === "default-model"));
  });
});
