import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { requireNodeSqlite } from "./node-sqlite.js";
import { migrateLegacyMediaPersistence } from "./state-migrations.media-persistence.js";

const tempDir = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
});

describe("legacy media persistence receipt", () => {
  it("records a durable receipt after a clean current-schema scan", () => {
    const stateDir = tempDir.make("media-persistence-receipt-");
    const env = { OPENCLAW_STATE_DIR: stateDir };
    const databasePath = openOpenClawAgentDatabase({ agentId: "main", env }).path;
    closeOpenClawAgentDatabasesForTest();

    expect(
      migrateLegacyMediaPersistence({
        configuredAgentDatabaseTargets: [{ agentId: "main", path: databasePath }],
        env,
      }),
    ).toEqual({ changes: [], warnings: [] });

    const { DatabaseSync } = requireNodeSqlite();
    const database = new DatabaseSync(databasePath);
    try {
      expect(
        database
          .prepare(
            "SELECT role,schema_version,agent_id FROM schema_meta WHERE meta_key = 'media-persistence-v1'",
          )
          .get(),
      ).toEqual({ agent_id: "main", role: "agent", schema_version: 1 });
      database
        .prepare("UPDATE schema_meta SET updated_at = 1 WHERE meta_key = 'media-persistence-v1'")
        .run();
    } finally {
      database.close();
    }

    expect(
      migrateLegacyMediaPersistence({
        configuredAgentDatabaseTargets: [{ agentId: "main", path: databasePath }],
        env,
      }),
    ).toEqual({ changes: [], warnings: [] });
    const after = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(
        after
          .prepare("SELECT updated_at FROM schema_meta WHERE meta_key = 'media-persistence-v1'")
          .get(),
      ).toEqual({ updated_at: 1 });
    } finally {
      after.close();
    }
  });
});
