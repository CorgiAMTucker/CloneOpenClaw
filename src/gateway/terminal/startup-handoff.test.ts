import { describe, expect, it } from "vitest";
import {
  awaitShellReady,
  generateShellReadyToken,
  shellReadySentinel,
  TERMINAL_SHELL_READY_ENV,
  type TerminalShellReadyProbe,
} from "./startup-handoff.js";

function makeProbe(options: {
  output?: () => string;
  closed?: () => boolean;
  onWrite?: (data: string) => void;
}): { probe: TerminalShellReadyProbe; writes: string[] } {
  const writes: string[] = [];
  const output = options.output ?? (() => "");
  const closed = options.closed ?? (() => false);
  const probe: TerminalShellReadyProbe = {
    write: (data) => {
      writes.push(data);
      options.onWrite?.(data);
      return true;
    },
    snapshot: output,
    isClosed: closed,
  };
  return { probe, writes };
}

describe("terminal startup handoff", () => {
  it("exports a sentinel that echoes the per-open env secret", () => {
    expect(shellReadySentinel()).toBe(`echo "$${TERMINAL_SHELL_READY_ENV}"\r`);
  });

  it("generates distinct hex tokens with no shell metacharacters", () => {
    const a = generateShellReadyToken();
    const b = generateShellReadyToken();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });

  it("resolves once the shell echoes the readiness secret", async () => {
    const marker = generateShellReadyToken();
    let buffered = "";
    const { probe, writes } = makeProbe({
      output: () => buffered,
      onWrite: (data) => {
        // A ready shell executes the sentinel and prints the secret.
        if (data === shellReadySentinel()) {
          buffered += `${marker}\r\n`;
        }
      },
    });
    const result = await awaitShellReady(probe, shellReadySentinel(), marker, {
      pollIntervalMs: 1,
    });
    expect(result).toEqual({ ok: true });
    // Exactly one sentinel; the readiness probe never writes the payload.
    expect(writes).toEqual([shellReadySentinel()]);
  });

  it("re-sends the sentinel once when a startup profile swallowed the first", async () => {
    const marker = generateShellReadyToken();
    let buffered = "";
    let writes = 0;
    const probe: TerminalShellReadyProbe = {
      write: (data) => {
        writes += 1;
        // The first sentinel is consumed by profile sourcing; the second
        // reaches the interactive read loop and echoes the secret.
        if (data === shellReadySentinel() && writes > 1) {
          buffered += `${marker}\r\n`;
        }
        return true;
      },
      snapshot: () => buffered,
      isClosed: () => false,
    };
    const result = await awaitShellReady(probe, shellReadySentinel(), marker, {
      pollIntervalMs: 1,
      retryIntervalMs: 3,
    });
    expect(result).toEqual({ ok: true });
    expect(writes).toBe(2);
  });

  it("fails closed when the session exits before readiness", async () => {
    const marker = generateShellReadyToken();
    const { probe } = makeProbe({ output: () => "", closed: () => true });
    const result = await awaitShellReady(probe, shellReadySentinel(), marker, {
      pollIntervalMs: 1,
    });
    expect(result).toEqual({ ok: false, code: "closed" });
  });

  it("fails aborted when the caller signal is already aborted", async () => {
    const marker = generateShellReadyToken();
    const { probe } = makeProbe({ output: () => "" });
    const controller = new AbortController();
    controller.abort();
    const result = await awaitShellReady(probe, shellReadySentinel(), marker, {
      signal: controller.signal,
      pollIntervalMs: 1,
    });
    expect(result).toEqual({ ok: false, code: "aborted" });
  });

  it("times out when the shell never reports readiness", async () => {
    const marker = generateShellReadyToken();
    const { probe } = makeProbe({ output: () => "" });
    const result = await awaitShellReady(probe, shellReadySentinel(), marker, {
      timeoutMs: 12,
      retryIntervalMs: 1000,
      pollIntervalMs: 4,
    });
    expect(result).toEqual({ ok: false, code: "timeout" });
  });

  it("fails closed when the probe write fails", async () => {
    const marker = generateShellReadyToken();
    const probe: TerminalShellReadyProbe = {
      write: () => false,
      snapshot: () => "",
      isClosed: () => false,
    };
    const result = await awaitShellReady(probe, shellReadySentinel(), marker, {
      pollIntervalMs: 1,
    });
    expect(result).toEqual({ ok: false, code: "closed" });
  });
});
