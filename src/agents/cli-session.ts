/**
 * CLI session persistence helpers.
 * Keeps provider-keyed session bindings, reuse fingerprints, and legacy
 * Claude CLI state in one normalized session-store contract.
 */
import crypto from "node:crypto";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { CliSessionBinding, SessionEntry } from "../config/sessions.js";
import { normalizeCliSessionReseedReceipt } from "../config/sessions/cli-session-binding.js";
import { readErrorName } from "../infra/errors.js";
import { isFailoverError } from "./failover-error.js";
export {
  clearAllCliSessions,
  getCliSessionBinding,
  getCliSessionId,
} from "../config/sessions/cli-session-binding.js";

const CLAUDE_CLI_BACKEND_ID = "claude-cli";

/** Hash CLI session-sensitive text so reuse checks can compare stable fingerprints. */
export function hashCliSessionText(value: string | undefined): string | undefined {
  const trimmed = normalizeOptionalString(value);
  if (!trimmed) {
    return undefined;
  }
  return crypto.createHash("sha256").update(trimmed).digest("hex");
}

/** Store a reusable CLI session ID without extra reuse guards. */
export function setCliSessionId(entry: SessionEntry, provider: string, sessionId: string): void {
  setCliSessionBinding(entry, provider, { sessionId });
}

/** Store a CLI session binding and mirror it to legacy/simple session-id fields. */
export function setCliSessionBinding(
  entry: SessionEntry,
  provider: string,
  binding: CliSessionBinding,
): void {
  const normalized = normalizeProviderId(provider);
  const trimmed = normalizeOptionalString(binding.sessionId);
  if (!trimmed) {
    return;
  }
  const previousBinding = entry.cliSessionBindings?.[normalized];
  const previousReceipt =
    normalizeOptionalString(previousBinding?.sessionId) === trimmed
      ? normalizeCliSessionReseedReceipt(previousBinding?.reseedReceipt)
      : undefined;
  const reseedReceipt = normalizeCliSessionReseedReceipt(binding.reseedReceipt) ?? previousReceipt;
  entry.cliSessionBindings = {
    ...entry.cliSessionBindings,
    [normalized]: {
      sessionId: trimmed,
      ...(normalizeOptionalString(binding.resumeCheckpointId)
        ? { resumeCheckpointId: normalizeOptionalString(binding.resumeCheckpointId) }
        : {}),
      ...(binding.forceReuse === true ? { forceReuse: true } : {}),
      ...(binding.forkNextResume === true ? { forkNextResume: true } : {}),
      ...(normalizeOptionalString(binding.authProfileId)
        ? { authProfileId: normalizeOptionalString(binding.authProfileId) }
        : {}),
      ...(normalizeOptionalString(binding.authEpoch)
        ? { authEpoch: normalizeOptionalString(binding.authEpoch) }
        : {}),
      ...(typeof binding.authEpochVersion === "number" && Number.isFinite(binding.authEpochVersion)
        ? { authEpochVersion: binding.authEpochVersion }
        : {}),
      ...(normalizeOptionalString(binding.extraSystemPromptHash)
        ? { extraSystemPromptHash: normalizeOptionalString(binding.extraSystemPromptHash) }
        : {}),
      ...(normalizeOptionalString(binding.messageToolPolicyHash)
        ? { messageToolPolicyHash: normalizeOptionalString(binding.messageToolPolicyHash) }
        : {}),
      ...(normalizeOptionalString(binding.promptToolNamesHash)
        ? { promptToolNamesHash: normalizeOptionalString(binding.promptToolNamesHash) }
        : {}),
      ...(normalizeOptionalString(binding.cwdHash)
        ? { cwdHash: normalizeOptionalString(binding.cwdHash) }
        : {}),
      ...(normalizeOptionalString(binding.mcpConfigHash)
        ? { mcpConfigHash: normalizeOptionalString(binding.mcpConfigHash) }
        : {}),
      ...(normalizeOptionalString(binding.mcpResumeHash)
        ? { mcpResumeHash: normalizeOptionalString(binding.mcpResumeHash) }
        : {}),
      ...(reseedReceipt ? { reseedReceipt } : {}),
    },
  };
  entry.cliSessionIds = { ...entry.cliSessionIds, [normalized]: trimmed };
  if (normalized === CLAUDE_CLI_BACKEND_ID) {
    entry.claudeCliSessionId = trimmed;
  }
}

/**
 * Reduces a cleared binding to the auth identity its transcript was written under.
 *
 * Returns undefined when the binding carried no auth identity, which means the
 * clear can erase the record outright.
 */
function toClearedCliSessionAuthBoundary(
  binding: CliSessionBinding | undefined,
): CliSessionBinding | undefined {
  const authProfileId = normalizeOptionalString(binding?.authProfileId);
  const authEpoch = normalizeOptionalString(binding?.authEpoch);
  if (!authProfileId && !authEpoch) {
    return undefined;
  }
  return {
    ...(authProfileId ? { authProfileId } : {}),
    ...(authEpoch ? { authEpoch } : {}),
    ...(typeof binding?.authEpochVersion === "number" && Number.isFinite(binding.authEpochVersion)
      ? { authEpochVersion: binding.authEpochVersion }
      : {}),
  };
}

/**
 * Remove the stored CLI session binding for one provider.
 *
 * Sole owner of binding removal: settlement (`clearCliSessionBinding` meta, both
 * the command and auto-reply lanes), `clearCliSessionInStore`, and
 * `clearCliSessionBindingForRun` all land here, so the auth-boundary invariant
 * belongs here rather than at each caller. Erasing a binding outright would also
 * erase the only record that this session's transcript belongs to a different
 * auth identity, and the next turn would read the missing binding as "never
 * bound" and raw-reseed prior-auth history. The resumable handle is what a clear
 * must destroy, so it drops `sessionId` and the legacy mirrors while leaving an
 * auth-boundary tombstone: reuse resolution still refuses to resume it, but it
 * resolves as `auth-profile`/`auth-epoch` instead of `missing-transcript`.
 */
export function clearCliSession(entry: SessionEntry, provider: string): void {
  const normalized = normalizeProviderId(provider);
  if (entry.cliSessionBindings?.[normalized] !== undefined) {
    const next = { ...entry.cliSessionBindings };
    const boundary = toClearedCliSessionAuthBoundary(next[normalized]);
    if (boundary) {
      next[normalized] = boundary;
    } else {
      delete next[normalized];
    }
    entry.cliSessionBindings = Object.keys(next).length > 0 ? next : undefined;
  }
  if (entry.cliSessionIds?.[normalized] !== undefined) {
    const next = { ...entry.cliSessionIds };
    delete next[normalized];
    entry.cliSessionIds = Object.keys(next).length > 0 ? next : undefined;
  }
  if (normalized === CLAUDE_CLI_BACKEND_ID) {
    entry.claudeCliSessionId = undefined;
  }
}

/** Decide whether a failed CLI turn invalidates the binding it tried to resume. */
export function shouldClearFailedCliSessionBinding(params: {
  error: unknown;
  binding?: CliSessionBinding;
  hasNewGeneratedMediaTask?: boolean;
}): boolean {
  if (!normalizeOptionalString(params.binding?.sessionId)) {
    return false;
  }
  // Detached media delivers back into this run later and still needs the binding.
  if (params.hasNewGeneratedMediaTask === true) {
    return false;
  }
  if (isFailoverError(params.error)) {
    return true;
  }
  // A pre-successor fork abort keeps its one-shot marker for the next turn.
  return params.binding?.forkNextResume !== true && readErrorName(params.error) === "AbortError";
}

/** Stable reason used when recording why a failed reused CLI session was cleared. */
export function resolveCliSessionClearReason(error: unknown): string {
  return isFailoverError(error) ? error.reason : (readErrorName(error) ?? "error");
}

type CliSessionInvalidatedReason = "auth-profile" | "auth-epoch" | "message-policy" | "cwd" | "mcp";

type CliSessionContentDriftReason = "system-prompt" | "prompt-tools";

export type CliSessionReuseResult =
  | { mode: "none" }
  | { mode: "reuse"; sessionId: string }
  | {
      mode: "reuse-with-drift";
      sessionId: string;
      drift: { reasons: CliSessionContentDriftReason[] };
    }
  | { mode: "invalidate"; invalidatedReason: CliSessionInvalidatedReason };

type CliSessionAuthIdentity = {
  authProfileId?: string;
  authEpoch?: string;
  authEpochVersion: number;
};

/**
 * Auth-identity half of reuse resolution.
 *
 * Shared with the cleared-binding path so an auth-boundary tombstone is judged
 * by exactly the same rule as a live binding; a second copy of this comparison
 * is how the boundary drifts out of sync.
 */
function resolveCliSessionAuthInvalidation(
  binding: CliSessionBinding,
  params: CliSessionAuthIdentity,
): "auth-profile" | "auth-epoch" | undefined {
  const currentAuthProfileId = normalizeOptionalString(params.authProfileId);
  const currentAuthEpoch = normalizeOptionalString(params.authEpoch);
  const storedAuthProfileId = normalizeOptionalString(binding.authProfileId);
  const storedAuthEpoch = normalizeOptionalString(binding.authEpoch);
  const hasMatchingVersionedAuthEpoch =
    binding.authEpochVersion === params.authEpochVersion &&
    storedAuthEpoch !== undefined &&
    currentAuthEpoch !== undefined &&
    storedAuthEpoch === currentAuthEpoch;
  if (storedAuthProfileId !== currentAuthProfileId && !hasMatchingVersionedAuthEpoch) {
    return "auth-profile";
  }
  if (
    binding.authEpochVersion === params.authEpochVersion &&
    storedAuthEpoch !== currentAuthEpoch
  ) {
    return "auth-epoch";
  }
  return undefined;
}

/** Decide whether a stored CLI session can be reused for the current auth/prompt/cwd/MCP state. */
export function resolveCliSessionReuse(params: {
  binding?: CliSessionBinding;
  authProfileId?: string;
  authEpoch?: string;
  authEpochVersion: number;
  extraSystemPromptHash?: string;
  messageToolPolicyHash?: string;
  promptToolNamesHash?: string;
  cwdHash?: string;
  mcpConfigHash?: string;
  mcpResumeHash?: string;
}): CliSessionReuseResult {
  const binding = params.binding;
  const sessionId = normalizeOptionalString(binding?.sessionId);
  if (!sessionId) {
    // No resumable handle. A binding record still present here is the
    // auth-boundary tombstone `clearCliSession` leaves behind, and reporting its
    // auth mismatch is what keeps the next turn's raw-reseed reason on the auth
    // boundary instead of degrading to "never bound".
    const clearedAuthInvalidation = binding
      ? resolveCliSessionAuthInvalidation(binding, params)
      : undefined;
    return clearedAuthInvalidation
      ? { mode: "invalidate", invalidatedReason: clearedAuthInvalidation }
      : { mode: "none" };
  }
  if (binding?.forceReuse === true) {
    return { mode: "reuse", sessionId };
  }
  const currentExtraSystemPromptHash = normalizeOptionalString(params.extraSystemPromptHash);
  const currentMessageToolPolicyHash = normalizeOptionalString(params.messageToolPolicyHash);
  const currentPromptToolNamesHash = normalizeOptionalString(params.promptToolNamesHash);
  const currentCwdHash = normalizeOptionalString(params.cwdHash);
  const currentMcpConfigHash = normalizeOptionalString(params.mcpConfigHash);
  const currentMcpResumeHash = normalizeOptionalString(params.mcpResumeHash);
  const authInvalidation = binding ? resolveCliSessionAuthInvalidation(binding, params) : undefined;
  if (authInvalidation) {
    return { mode: "invalidate", invalidatedReason: authInvalidation };
  }
  const storedMessageToolPolicyHash = normalizeOptionalString(binding?.messageToolPolicyHash);
  if (storedMessageToolPolicyHash !== currentMessageToolPolicyHash) {
    return { mode: "invalidate", invalidatedReason: "message-policy" };
  }
  const storedCwdHash = normalizeOptionalString(binding?.cwdHash);
  if (storedCwdHash !== undefined && storedCwdHash !== currentCwdHash) {
    return { mode: "invalidate", invalidatedReason: "cwd" };
  }
  const storedMcpResumeHash = normalizeOptionalString(binding?.mcpResumeHash);
  if (storedMcpResumeHash && currentMcpResumeHash) {
    // Resume hashes are stricter than raw MCP config hashes: a match proves the
    // exact resumed CLI tool topology still belongs to this session.
    if (storedMcpResumeHash !== currentMcpResumeHash) {
      return { mode: "invalidate", invalidatedReason: "mcp" };
    }
  } else {
    const storedMcpConfigHash = normalizeOptionalString(binding?.mcpConfigHash);
    if (storedMcpConfigHash !== currentMcpConfigHash) {
      return { mode: "invalidate", invalidatedReason: "mcp" };
    }
  }

  const driftReasons: CliSessionContentDriftReason[] = [];
  const storedExtraSystemPromptHash = normalizeOptionalString(binding?.extraSystemPromptHash);
  if (storedExtraSystemPromptHash !== currentExtraSystemPromptHash) {
    driftReasons.push("system-prompt");
  }
  const storedPromptToolNamesHash = normalizeOptionalString(binding?.promptToolNamesHash);
  if (storedPromptToolNamesHash !== currentPromptToolNamesHash) {
    driftReasons.push("prompt-tools");
  }
  if (driftReasons.length > 0) {
    // Content drift resumes by contract (#99729): the transcript remains usable.
    // Deleting this binding here makes queued turns spawn without session history.
    return { mode: "reuse-with-drift", sessionId, drift: { reasons: driftReasons } };
  }
  return { mode: "reuse", sessionId };
}
