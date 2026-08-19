/**
 * Reads CLI session history from the SQLite transcript store.
 *
 * Split out of session-history.ts, which owns the legacy file reader and the
 * prompt rendering; both readers feed the same downstream projection.
 */
import {
  loadTranscriptTailEventsSync,
  transcriptTailOmitsBranchControlSync,
} from "../../config/sessions/session-accessor.js";
import { selectSessionTranscriptLeafControlledPath } from "../../config/sessions/transcript-tree.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { migrateSessionEntries, type FileEntry } from "../sessions/session-manager.js";
import { cliBackendLog } from "./log.js";

type StoreReadParams = {
  sessionId: string;
  sessionKey?: string;
  agentId?: string;
  config?: OpenClawConfig;
};

function toReadScope(params: StoreReadParams) {
  return {
    sessionId: params.sessionId,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.config?.session?.store ? { storePath: params.config.session.store } : {}),
  };
}

/** Reads session entries from the transcript store when no legacy file is present. */
export async function loadCliSessionEntriesFromStore(
  params: StoreReadParams,
  maxEntries: number,
  projectLatestCliHistoryBoundary: (entries: unknown[]) => unknown[],
): Promise<unknown[]> {
  try {
    // A SQLite session store keeps the whole conversation, so this reads the
    // newest tail only: the file loader is byte-bounded the same way, and every
    // consumer below caps at MAX_CLI_SESSION_HISTORY_MESSAGES anyway. An
    // unbounded read would load a long-lived session's full history into memory
    // and into the reseed prompt.
    const events = loadTranscriptTailEventsSync(toReadScope(params), maxEntries);
    if (events.length === 0) {
      return [];
    }
    // SAFETY: SQLite transcript store persists JSON-serialized FileEntry objects; spread creates a mutable copy for in-place migration.
    const entries = [...events] as FileEntry[];
    migrateSessionEntries(entries);
    const sessionEntries = entries.filter((entry) => entry.type !== "session");
    if (sessionEntries.length === 0) {
      return [];
    }
    const leafControlled = selectSessionTranscriptLeafControlledPath(sessionEntries);
    if (!leafControlled && transcriptTailOmitsBranchControlSync(toReadScope(params), maxEntries)) {
      // A transcript with no branch controls anywhere is an ordinary linear
      // conversation and projects flat safely. This reader returns a bounded
      // TAIL, though, so the controls may instead sit above the cut — and a flat
      // projection of that would feed abandoned branches into the reseed prompt.
      // The probe distinguishes the two; refuse only the severed case. Mirrors
      // the file loader's oversized-tail guard.
      cliBackendLog.warn(
        "cli session history transcript-store tail omits its branch controls; refusing to reseed from it",
      );
      return [];
    }
    return projectLatestCliHistoryBoundary(leafControlled ?? sessionEntries);
  } catch (error) {
    cliBackendLog.warn(
      `cli session history transcript-store load failed: ${formatErrorMessage(error)}`,
    );
    return [];
  }
}
