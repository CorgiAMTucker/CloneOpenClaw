// Login-shell readiness probe for terminal open + initial command delivery.
//
// When an agent opens a terminal with an initial command, the command must not
// be written before the login shell has finished loading its profile and is
// ready to accept input. Writing too early truncates or mangles long commands
// (see #128696). This probe sends a unique sentinel and resolves once the
// shell echoes it back, proving readiness.

import { randomUUID } from "node:crypto";

/** Upper bound for the readiness handshake before falling back to direct delivery. */
export const TERMINAL_SHELL_READY_TIMEOUT_MS = 5_000;

/** A pending readiness probe attached to a live session's onData path. */
export type TerminalShellReadinessProbe = {
  /** Sentinel the shell is expected to print once ready. */
  marker: string;
  /** Resolves with the byte length of output produced up to and including the marker. */
  resolve: (
    result: { ok: true; consumedBytes: number } | { ok: false; code: "timeout" | "aborted" },
  ) => void;
  /** Accumulated output scanned for the marker. */
  buffered: string;
  /** Whether the marker has been observed. */
  done: boolean;
};

/**
 * Composes a unique sentinel and the command that prints it. Uses `printf` for
 * cross-shell consistency: `echo` behavior varies across bash/zsh/dash, while
 * printf is POSIX-stable. A trailing newline plus CR matches PTY input convention.
 */
export function composeShellReadinessProbe(): { marker: string; probeCommand: string } {
  const marker = `__OC_SHELL_READY_${randomUUID().replace(/-/g, "").slice(0, 16)}__`;
  // Single-quoted marker prevents shell expansion; printf adds the newline the
  // onData scanner matches on.
  const probeCommand = `printf '%s\\n' '${marker}'\r`;
  return { marker, probeCommand };
}

/**
 * Scans accumulated probe output for the sentinel. Returns the index just past
 * the marker's trailing newline so the caller can drop the sentinel echo and
 * forward any trailing output that arrived after it.
 */
export function findShellReadinessMarker(output: string, marker: string): number {
  const at = output.indexOf(marker);
  if (at < 0) {
    return -1;
  }
  let end = at + marker.length;
  // Consume the newline printf emitted after the marker.
  if (output[end] === "\n") {
    end += 1;
  } else if (output[end] === "\r" && output[end + 1] === "\n") {
    end += 2;
  }
  return end;
}
