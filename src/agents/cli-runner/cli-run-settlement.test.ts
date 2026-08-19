/** Tests bounded transcript-flush probing before reusing CLI bindings. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import type { CliOutput } from "../cli-output-contracts.js";
import {
  isCliBindingFlushed,
  restoreCliRunnerTestDeps,
  setCliRunnerTestDeps,
} from "../cli-runner.js";
import {
  clearCliSession,
  getCliSessionBinding,
  resolveCliSessionReuse,
  setCliSessionBinding,
} from "../cli-session.js";
import { buildCliRunResult } from "./cli-run-settlement.js";
import type { CliReusableSession, PreparedCliRunContext } from "./types.js";

vi.mock("../embedded-agent-runner/run/payloads.js", () => ({
  buildEmbeddedRunPayloads: () => [],
}));
vi.mock("../embedded-agent-runner/run/tool-media-payloads.js", () => ({
  mergeAttemptToolMediaPayloads: ({ payloads }: { payloads: unknown }) => payloads,
}));

/**
 * Exercises settlement's clear request through the public `buildCliRunResult`
 * entrypoint by observing `clearCliSessionBinding` in the result's agentMeta.
 */
function buildSettlementResult(
  reusableCliSession: CliReusableSession,
  opts: { sessionBindingDisabled?: boolean; unflushed?: boolean } = {},
) {
  const { sessionBindingDisabled = false, unflushed = true } = opts;
  const context = {
    params: { provider: "test", sessionId: "s1", runId: "r1" },
    started: Date.now(),
    modelId: "m1",
    systemPromptReport: {},
    reusableCliSession,
    backendResolved: { id: "b1" },
    preparedBackend: {},
    authEpochVersion: 0,
  } as PreparedCliRunContext;
  return buildCliRunResult({
    context,
    output: {} as CliOutput,
    effectiveCliSessionId: unflushed ? "sid-unflushed" : undefined,
    bindingFlushOk: unflushed ? false : undefined,
    usedHistoryPrompt: false,
    userTurnHandled: false,
    sessionBindingDisabled,
    preparedContextAgentMeta: {},
  });
}

describe("settlement binding clears preserve the auth boundary", () => {
  it("requests the clear for every unflushed binding, auth-invalidated or not", () => {
    // Settlement carries no auth-boundary policy of its own: `clearCliSession`
    // owns it. Re-adding a local exception here is what created two divergent
    // copies of the rule in the first place.
    for (const reusableCliSession of [
      { mode: "none" },
      { mode: "reuse", sessionId: "sid-prev" },
      { mode: "invalidate", invalidatedReason: "missing-transcript" },
      { mode: "invalidate", invalidatedReason: "mcp" },
      { mode: "invalidate", invalidatedReason: "auth-profile" },
      { mode: "invalidate", invalidatedReason: "auth-epoch" },
    ] as const) {
      const result = buildSettlementResult(reusableCliSession);
      expect(result.meta.agentMeta?.clearCliSessionBinding).toBe(true);
    }
  });

  it("clears disabled bindings and keeps flushed bindings", () => {
    const disabled = buildSettlementResult(
      { mode: "invalidate", invalidatedReason: "auth-profile" },
      { sessionBindingDisabled: true },
    );
    expect(disabled.meta.agentMeta?.clearCliSessionBinding).toBe(true);

    const flushed = buildSettlementResult(
      { mode: "reuse", sessionId: "sid-prev" },
      { unflushed: false },
    );
    expect(flushed.meta.agentMeta?.clearCliSessionBinding).toBeUndefined();
  });

  it("leaves an auth boundary that the next turn resolves as auth-profile, not missing-transcript", () => {
    // The end-to-end P1: settlement asks for the clear, the shared owner applies
    // it, and the next turn must still see the auth boundary. If the owner erased
    // the record the next turn would resolve `{mode:"none"}`, prepare would fall
    // back to `missing-transcript`, and raw reseed would cross the auth boundary.
    const result = buildSettlementResult({
      mode: "invalidate",
      invalidatedReason: "auth-profile",
    });
    expect(result.meta.agentMeta?.clearCliSessionBinding).toBe(true);

    const entry = { sessionId: "s1" } as SessionEntry;
    setCliSessionBinding(entry, "claude-cli", {
      sessionId: "sid-prev",
      authProfileId: "anthropic:old-profile",
      authEpoch: "epoch-old",
      authEpochVersion: 1,
    });
    clearCliSession(entry, "claude-cli");

    // The resumable handle and its legacy mirrors are gone.
    expect(getCliSessionBinding(entry, "claude-cli")?.sessionId).toBeUndefined();
    expect(entry.cliSessionIds?.["claude-cli"]).toBeUndefined();
    expect(entry.claudeCliSessionId).toBeUndefined();

    // The auth identity it was written under survives.
    expect(
      resolveCliSessionReuse({
        binding: getCliSessionBinding(entry, "claude-cli"),
        authProfileId: "anthropic:new-profile",
        authEpoch: "epoch-new",
        authEpochVersion: 1,
      }),
    ).toEqual({ mode: "invalidate", invalidatedReason: "auth-profile" });
  });

  it("keeps the surviving boundary scoped to a real auth change", () => {
    // The tombstone must not masquerade as an invalidation forever: once the
    // next turn carries the same auth identity, raw reseed no longer crosses a
    // boundary and the session must read as unbound again.
    const sameIdentity = { sessionId: "s1" } as SessionEntry;
    setCliSessionBinding(sameIdentity, "claude-cli", {
      sessionId: "sid-prev",
      authProfileId: "anthropic:same-profile",
      authEpoch: "epoch-same",
      authEpochVersion: 1,
    });
    clearCliSession(sameIdentity, "claude-cli");
    expect(
      resolveCliSessionReuse({
        binding: getCliSessionBinding(sameIdentity, "claude-cli"),
        authProfileId: "anthropic:same-profile",
        authEpoch: "epoch-same",
        authEpochVersion: 1,
      }),
    ).toEqual({ mode: "none" });

    // A binding with no auth identity records no boundary, so it is erased.
    const noIdentity = { sessionId: "s2" } as SessionEntry;
    setCliSessionBinding(noIdentity, "claude-cli", { sessionId: "sid-prev" });
    clearCliSession(noIdentity, "claude-cli");
    expect(noIdentity.cliSessionBindings).toBeUndefined();
  });
});

describe("isCliBindingFlushed", () => {
  const workspaceDir = "/tmp/openclaw-workspace";

  beforeEach(() => {
    vi.useRealTimers();
    restoreCliRunnerTestDeps();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    restoreCliRunnerTestDeps();
  });

  it("returns false when no sessionId is provided", async () => {
    const probe = vi.fn(async () => true);
    setCliRunnerTestDeps({ claudeCliSessionTranscriptHasContent: probe });

    expect(await isCliBindingFlushed(undefined, "claude-cli")).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it("returns true when the transcript has content on the first probe", async () => {
    const probe = vi.fn(async () => true);
    setCliRunnerTestDeps({ claudeCliSessionTranscriptHasContent: probe });

    expect(await isCliBindingFlushed("sid-fresh", "claude-cli", workspaceDir)).toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith({ sessionId: "sid-fresh", workspaceDir });
  });

  it("retries up to three times before giving up", async () => {
    const delay = vi.fn(async () => undefined);
    const probe = vi.fn(async () => false);
    setCliRunnerTestDeps({ claudeCliSessionTranscriptHasContent: probe, delay });

    expect(await isCliBindingFlushed("sid-cold", "claude-cli", workspaceDir)).toBe(false);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(delay).toHaveBeenCalledTimes(2);
    expect(delay).toHaveBeenNthCalledWith(1, 50);
    expect(delay).toHaveBeenNthCalledWith(2, 150);
  });

  it("succeeds when the transcript becomes visible on a later retry", async () => {
    const delay = vi.fn(async () => undefined);
    let calls = 0;
    const probe = vi.fn(async () => {
      calls += 1;
      return calls >= 2;
    });
    setCliRunnerTestDeps({ claudeCliSessionTranscriptHasContent: probe, delay });

    expect(await isCliBindingFlushed("sid-late", "claude-cli", workspaceDir)).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(delay).toHaveBeenCalledExactlyOnceWith(50);
  });

  it("schedules at most 0 + 50 + 150ms of delay across the bounded retry", async () => {
    vi.useFakeTimers();
    try {
      // Fake timers enforce the retry contract without introducing wall-clock
      // sleeps into this import-heavy agent test.
      const probe = vi.fn(async () => false);
      setCliRunnerTestDeps({ claudeCliSessionTranscriptHasContent: probe });

      const settled = vi.fn();
      const errored = vi.fn();
      isCliBindingFlushed("sid-bounded", "claude-cli", workspaceDir).then(settled, errored);

      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(50);
      await vi.advanceTimersByTimeAsync(150);

      expect(settled).toHaveBeenCalledTimes(1);
      expect(settled.mock.calls[0]?.[0]).toBe(false);
      expect(errored).not.toHaveBeenCalled();
      expect(probe).toHaveBeenCalledTimes(3);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("returns true without probing for non-claude-cli providers", async () => {
    const probe = vi.fn(async () => false);
    setCliRunnerTestDeps({ claudeCliSessionTranscriptHasContent: probe });

    expect(await isCliBindingFlushed("sid-codex", "codex-cli")).toBe(true);
    expect(await isCliBindingFlushed("sid-anthropic", "anthropic")).toBe(true);
    expect(await isCliBindingFlushed("sid-openai", "openai")).toBe(true);
    expect(probe).not.toHaveBeenCalled();
  });

  it("returns true without probing when provider is undefined", async () => {
    const probe = vi.fn(async () => false);
    setCliRunnerTestDeps({ claudeCliSessionTranscriptHasContent: probe });

    expect(await isCliBindingFlushed("sid-x", undefined)).toBe(true);
    expect(probe).not.toHaveBeenCalled();
  });

  it("returns true without probing when the caller owns continuity outside native transcripts", async () => {
    const probe = vi.fn(async () => false);
    setCliRunnerTestDeps({ claudeCliSessionTranscriptHasContent: probe });

    expect(
      await isCliBindingFlushed("sid-warm", "claude-cli", workspaceDir, {
        skipTranscriptProbe: true,
      }),
    ).toBe(true);
    expect(probe).not.toHaveBeenCalled();
  });

  it("still probes when transcript-probe skipping is disabled", async () => {
    const probe = vi.fn(async () => true);
    setCliRunnerTestDeps({ claudeCliSessionTranscriptHasContent: probe });

    expect(
      await isCliBindingFlushed("sid-probe", "claude-cli", workspaceDir, {
        skipTranscriptProbe: false,
      }),
    ).toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});
