// Shell-readiness handoff for agent terminal initial commands.
//
// `TerminalSessionManager.open()` returns success once the PTY backend is
// spawned and registered, but a login shell may still be sourcing its profile
// and cannot reliably accept input. Writing a long initial command in that
// window can truncate or mangle it while `open` still reports success, and
// residual text can spill into a later interactive prompt.
//
// This module establishes an explicit, exactly-once startup contract. A
// per-open secret is injected into the child environment, and a sentinel
// command echoes that secret. Only after the secret appears in the output does
// the manager deliver the caller's initial command. The PTY's input echo of
// the sentinel line contains only the variable name, never the secret value,
// so detecting the value proves the shell read and executed a line — i.e. it
// has reached its interactive read loop and is ready. A fixed delay would
// only move the race; this probe adapts to each shell's actual startup time.

import { randomBytes } from "node:crypto";

/** Environment variable holding the per-open readiness secret. */
export const TERMINAL_SHELL_READY_ENV = "OPENCLAW_SHELL_READY_TOKEN";

/** Hard ceiling for the readiness handoff; a healthy shell reports far sooner. */
export const TERMINAL_SHELL_READY_TIMEOUT_MS = 10_000;

/** Re-send the sentinel if the shell has not echoed it within this window. */
const TERMINAL_SHELL_READY_RETRY_INTERVAL_MS = 3_000;

/** Output poll cadence; bounded by the readiness window, not the marker scan. */
const TERMINAL_SHELL_READY_POLL_INTERVAL_MS = 20;

/** Minimal PTY surface the readiness probe needs from a live session. */
export type TerminalShellReadyProbe = {
  /** Returns false when the write fails (the session is then torn down). */
  write(data: string): boolean;
  /** Cumulative buffered output; scanned for the readiness marker. */
  snapshot(): string;
  /** True once the PTY has exited or been torn down. */
  isClosed(): boolean;
};

export type TerminalShellReadyOutcome =
  | { ok: true }
  | { ok: false; code: "timeout" | "closed" | "aborted" };

/** 32 hex chars: no shell metacharacters or escapes, so echo/printf cannot mangle it. */
export function generateShellReadyToken(): string {
  return randomBytes(16).toString("hex");
}

/**
 * Sentinel command that prints the readiness secret. It references the
 * environment variable rather than the secret value so the PTY's input echo
 * cannot trip a false-ready detection: only a shell that read and executed the
 * line produces the secret value.
 */
export function shellReadySentinel(): string {
  return `echo "$${TERMINAL_SHELL_READY_ENV}"\r`;
}

export type AwaitShellReadyOptions = {
  signal?: AbortSignal;
  now?: () => number;
  timeoutMs?: number;
  pollIntervalMs?: number;
  retryIntervalMs?: number;
};

/**
 * Writes the sentinel and waits for the secret marker to appear in the
 * buffered output, re-sending the sentinel on a slow or stdin-reading startup
 * profile. Resolves once the shell has proven it can accept input, or rejects
 * by outcome when the session closes, the call is aborted, or the deadline
 * passes — a readiness failure must never deliver the initial command.
 */
export async function awaitShellReady(
  probe: TerminalShellReadyProbe,
  sentinel: string,
  marker: string,
  options: AwaitShellReadyOptions = {},
): Promise<TerminalShellReadyOutcome> {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? TERMINAL_SHELL_READY_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? TERMINAL_SHELL_READY_POLL_INTERVAL_MS;
  const retryIntervalMs = options.retryIntervalMs ?? TERMINAL_SHELL_READY_RETRY_INTERVAL_MS;
  const signal = options.signal;

  const startedAt = now();
  let lastSentinelAt = startedAt;
  if (!probe.write(sentinel)) {
    return { ok: false, code: "closed" };
  }
  for (;;) {
    if (signal?.aborted) {
      return { ok: false, code: "aborted" };
    }
    if (probe.isClosed()) {
      return { ok: false, code: "closed" };
    }
    if (probe.snapshot().includes(marker)) {
      return { ok: true };
    }
    if (now() - startedAt >= timeoutMs) {
      return { ok: false, code: "timeout" };
    }
    if (now() - lastSentinelAt >= retryIntervalMs) {
      // A startup profile that reads stdin (rare) can swallow the first
      // sentinel; re-send so the line reaches the interactive read loop.
      if (!probe.write(sentinel)) {
        return { ok: false, code: "closed" };
      }
      lastSentinelAt = now();
    }
    await sleep(pollIntervalMs);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
