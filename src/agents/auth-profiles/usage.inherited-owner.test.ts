/**
 * Regression tests for inherited auth-profile usage-state persistence.
 *
 * A child agent can inherit an OAuth profile from the main agent's persisted
 * store while remaining credential-free locally. Usage-state writers (block /
 * clear / failure / cooldown) must resolve the persisted profile owner before
 * entering the SQLite write transaction so the mutation lands in the main
 * (owner) store and survives across independent runs.
 *
 * These tests use real main + child SQLite stores (no store.js mock) so the
 * owner-resolution -> main-store-write path is exercised end to end.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetFileLockStateForTest } from "../../infra/file-lock.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import { captureEnv, setTestEnvValue } from "../../test-utils/env.js";
import { loadPersistedAuthProfileStore } from "./persisted.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./runtime-snapshots.js";
import { ensureAuthProfileStore, saveAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";
import { clearAuthProfileCooldown, markAuthProfileBlockedUntil } from "./usage.js";

const PROFILE_ID = "openai:codex-primary";
const PROVIDER = "openai";

function createUsableOAuthExpiry(): number {
  return Date.now() + 30 * 60 * 1000;
}

function oauthProfileStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [PROFILE_ID]: {
        type: "oauth",
        provider: PROVIDER,
        access: "oauth-access-token",
        refresh: "oauth-refresh-token",
        expires: createUsableOAuthExpiry(),
      },
    },
  };
}

async function writeAuthProfilesStore(agentDir: string, store: AuthProfileStore) {
  saveAuthProfileStore(store, agentDir, {
    filterExternalAuthProfiles: false,
    syncExternalCli: false,
  });
}

function readAuthProfilesStore(agentDir: string): AuthProfileStore {
  return loadPersistedAuthProfileStore(agentDir) ?? { version: 1, profiles: {} };
}

describe("inherited auth-profile usage writers target the main owner store", () => {
  const envSnapshot = captureEnv(["OPENCLAW_STATE_DIR", "OPENCLAW_AGENT_DIR"]);
  let tmpDir: string;
  let mainAgentDir: string;
  let secondaryAgentDir: string;

  beforeEach(async () => {
    resetFileLockStateForTest();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "auth-usage-inherited-"));
    mainAgentDir = path.join(tmpDir, "agents", "main", "agent");
    secondaryAgentDir = path.join(tmpDir, "agents", "kids", "agent");
    await fs.mkdir(mainAgentDir, { recursive: true });
    await fs.mkdir(secondaryAgentDir, { recursive: true });

    // Main agent dir resolves under tmpDir; the child is addressed explicitly.
    setTestEnvValue("OPENCLAW_STATE_DIR", tmpDir);
    setTestEnvValue("OPENCLAW_AGENT_DIR", mainAgentDir);
    clearRuntimeAuthProfileStoreSnapshots();
  });

  afterEach(async () => {
    resetFileLockStateForTest();
    clearRuntimeAuthProfileStoreSnapshots();
    closeOpenClawAgentDatabasesForTest();
    envSnapshot.restore();
    // Windows can keep SQLite file handles briefly open after close; retry the
    // temp dir removal so a lingering lock does not fail the suite.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        await fs.rm(tmpDir, { recursive: true, force: true });
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EBUSY" && code !== "ENOTEMPTY" && attempt === 9) {
          throw error;
        }
        await new Promise((resolve) => {
          setTimeout(resolve, 100);
        });
      }
    }
  });

  it("persists a usage-limit block for an inherited profile in the main store", async () => {
    // Only the main store owns the OAuth profile; the child inherits it at runtime.
    await writeAuthProfilesStore(mainAgentDir, oauthProfileStore());

    // Child runtime store is the merged main+child view, so the inherited
    // profile is visible to the writer's initial guard.
    const childStore = ensureAuthProfileStore(secondaryAgentDir);
    expect(childStore.profiles[PROFILE_ID]?.type).toBe("oauth");

    const blockedUntil = Date.now() + 60 * 60 * 1000;
    await markAuthProfileBlockedUntil({
      store: childStore,
      profileId: PROFILE_ID,
      blockedUntil,
      source: "codex_rate_limits",
      agentDir: secondaryAgentDir,
      runId: "test-run",
      modelId: "gpt-5.6-sol",
    });

    const mainStore = readAuthProfilesStore(mainAgentDir);
    expect(mainStore.usageStats?.[PROFILE_ID]?.blockedUntil).toBe(blockedUntil);
    expect(mainStore.usageStats?.[PROFILE_ID]?.blockedSource).toBe("codex_rate_limits");

    // The child persisted store must remain credential-free: the block did not
    // silently land in the child store where the inherited profile is absent.
    const childPersisted = readAuthProfilesStore(secondaryAgentDir);
    expect(childPersisted.profiles[PROFILE_ID]).toBeUndefined();
    expect(childPersisted.usageStats?.[PROFILE_ID]).toBeUndefined();

    // A fresh child merge observes the persisted block from the main owner store.
    const freshChildStore = ensureAuthProfileStore(secondaryAgentDir);
    expect(freshChildStore.usageStats?.[PROFILE_ID]?.blockedUntil).toBe(blockedUntil);
  });

  it("clears an inherited profile's cooldown from the main owner store", async () => {
    await writeAuthProfilesStore(mainAgentDir, oauthProfileStore());

    // Establish the block first, acting as the child.
    const childStore = ensureAuthProfileStore(secondaryAgentDir);
    const blockedUntil = Date.now() + 60 * 60 * 1000;
    await markAuthProfileBlockedUntil({
      store: childStore,
      profileId: PROFILE_ID,
      blockedUntil,
      source: "codex_rate_limits",
      agentDir: secondaryAgentDir,
      runId: "test-run",
      modelId: "gpt-5.6-sol",
    });
    expect(readAuthProfilesStore(mainAgentDir).usageStats?.[PROFILE_ID]?.blockedUntil).toBe(
      blockedUntil,
    );

    // Clearing from the child must remove the usage state from the main owner.
    const freshChildStore = ensureAuthProfileStore(secondaryAgentDir);
    await clearAuthProfileCooldown({
      store: freshChildStore,
      profileId: PROFILE_ID,
      agentDir: secondaryAgentDir,
    });

    const mainStore = readAuthProfilesStore(mainAgentDir);
    const cleared = mainStore.usageStats?.[PROFILE_ID];
    expect(cleared?.blockedUntil).toBeUndefined();
    expect(cleared?.cooldownUntil).toBeUndefined();
  });
});
