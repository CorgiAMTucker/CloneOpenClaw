import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import type { DB as OpenClawAgentKyselyDatabase } from "../state/openclaw-agent-db.generated.js";
import { VERSION } from "../version.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "./kysely-sync.js";

const MEDIA_MIGRATION_ROW_BATCH_SIZE = 64;
const MEDIA_PERSISTENCE_MIGRATION_META_KEY = "media-persistence-v1";
const MEDIA_PERSISTENCE_MIGRATION_VERSION = 1;

type MediaEventTable = "trajectory_runtime_events" | "transcript_events";
type MediaEventRow = { event_json: string; seq: number };
type MediaPersistenceSqliteDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  "schema_meta" | "trajectory_runtime_events" | "transcript_events"
>;

export type MediaSourceVersion = {
  dataVersion: number;
  trajectoryBytes: number;
  trajectoryRows: number;
  transcriptBytes: number;
  transcriptCreatedAt: number;
  transcriptRows: number;
};

export function forEachMediaEventBatch(params: {
  database: DatabaseSync;
  table: MediaEventTable;
  visit: (sessionId: string, rows: MediaEventRow[], context: { lastBatch: boolean }) => void;
}): void {
  const nextSession = params.database.prepare(`
    SELECT DISTINCT session_id FROM ${params.table}
    WHERE (? IS NULL OR session_id > ?) ORDER BY session_id LIMIT 1
  `);
  const nextPage = params.database.prepare(`
    SELECT seq, event_json FROM ${params.table}
    WHERE session_id = ? AND (? IS NULL OR seq > ?)
    ORDER BY seq LIMIT ${MEDIA_MIGRATION_ROW_BATCH_SIZE + 1}
  `);
  let afterSessionId: string | null = null;
  while (true) {
    const session: unknown = nextSession.get(afterSessionId, afterSessionId);
    if (!session) {
      return;
    }
    if (!isRecord(session) || typeof session.session_id !== "string") {
      throw new Error(`${params.table} returned an invalid media migration session`);
    }
    const sessionId: string = session.session_id;
    let afterSeq: number | null = null;
    while (true) {
      const page: MediaEventRow[] = nextPage
        .all(sessionId, afterSeq, afterSeq)
        .map((row: unknown) => {
          if (!isRecord(row) || typeof row.event_json !== "string" || typeof row.seq !== "number") {
            throw new Error(`${params.table} returned an invalid media migration row`);
          }
          return { event_json: row.event_json, seq: row.seq };
        });
      if (page.length === 0) {
        break;
      }
      const lastBatch: boolean = page.length <= MEDIA_MIGRATION_ROW_BATCH_SIZE;
      const rows: MediaEventRow[] = lastBatch
        ? page
        : page.slice(0, MEDIA_MIGRATION_ROW_BATCH_SIZE);
      params.visit(sessionId, rows, { lastBatch });
      const lastRow = rows.at(-1);
      if (!lastRow) {
        throw new Error(`${params.table} returned an empty media migration page`);
      }
      afterSeq = lastRow.seq;
      if (lastBatch) {
        break;
      }
    }
    afterSessionId = sessionId;
  }
}

export function hasMediaPersistenceMigrationReceipt(database: DatabaseSync): boolean {
  const db = getNodeSqliteKysely<MediaPersistenceSqliteDatabase>(database);
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      database,
      db
        .selectFrom("schema_meta")
        .select("meta_key")
        .where("meta_key", "=", MEDIA_PERSISTENCE_MIGRATION_META_KEY),
    ),
  );
}

export function recordMediaPersistenceMigrationReceipt(params: {
  agentId: string;
  database: DatabaseSync;
}): void {
  const now = Date.now();
  const db = getNodeSqliteKysely<MediaPersistenceSqliteDatabase>(params.database);
  executeSqliteQuerySync(
    params.database,
    db
      .insertInto("schema_meta")
      .values({
        agent_id: params.agentId,
        app_version: VERSION,
        created_at: now,
        meta_key: MEDIA_PERSISTENCE_MIGRATION_META_KEY,
        role: "agent",
        schema_version: MEDIA_PERSISTENCE_MIGRATION_VERSION,
        updated_at: now,
      })
      .onConflict((conflict) =>
        conflict.column("meta_key").doUpdateSet({
          agent_id: params.agentId,
          app_version: VERSION,
          role: "agent",
          schema_version: MEDIA_PERSISTENCE_MIGRATION_VERSION,
          updated_at: now,
        }),
      ),
  );
}

export function readMediaSourceVersion(database: DatabaseSync): MediaSourceVersion {
  const db = getNodeSqliteKysely<MediaPersistenceSqliteDatabase>(database);
  const dataVersionRow = executeSqliteQueryTakeFirstSync(
    database,
    db.selectNoFrom(
      /* kysely-allow-raw: SQLite exposes its connection-local commit counter through this pragma table. */
      sql<number>`(SELECT data_version FROM pragma_data_version)`.as("data_version"),
    ),
  );
  const transcript = executeSqliteQueryTakeFirstSync(
    database,
    db.selectFrom("transcript_events").select((eb) => [
      eb.fn.countAll<number>().as("rows"),
      eb.fn.coalesce(eb.fn.sum<number>("created_at"), eb.val(0)).as("created_at"),
      /* kysely-allow-raw: source drift includes the total serialized transcript payload size. */
      sql<number>`COALESCE(SUM(LENGTH(event_json)), 0)`.as("bytes"),
    ]),
  );
  const trajectory = executeSqliteQueryTakeFirstSync(
    database,
    db.selectFrom("trajectory_runtime_events").select((eb) => [
      eb.fn.countAll<number>().as("rows"),
      /* kysely-allow-raw: source drift includes the total serialized trajectory payload size. */
      sql<number>`COALESCE(SUM(LENGTH(event_json)), 0)`.as("bytes"),
    ]),
  );
  const number = (value: unknown): number =>
    typeof value === "bigint" ? Number(value) : typeof value === "number" ? value : 0;
  return {
    dataVersion: number(isRecord(dataVersionRow) ? dataVersionRow.data_version : undefined),
    trajectoryBytes: number(trajectory?.bytes),
    trajectoryRows: number(trajectory?.rows),
    transcriptBytes: number(transcript?.bytes),
    transcriptCreatedAt: number(transcript?.created_at),
    transcriptRows: number(transcript?.rows),
  };
}

export function mediaSourceDriftMessage(
  pathname: string,
  expected: MediaSourceVersion,
  current: MediaSourceVersion,
): string {
  if (
    expected.transcriptRows !== current.transcriptRows ||
    expected.transcriptBytes !== current.transcriptBytes ||
    expected.transcriptCreatedAt !== current.transcriptCreatedAt
  ) {
    return `${pathname} transcript source changed before migration commit`;
  }
  if (
    expected.trajectoryRows !== current.trajectoryRows ||
    expected.trajectoryBytes !== current.trajectoryBytes
  ) {
    return `${pathname} trajectory source changed before migration commit`;
  }
  return `${pathname} source changed before migration transaction`;
}
