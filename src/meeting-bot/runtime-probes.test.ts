import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { resolveLocalMeetingBrowserRequestForProbe } from "./browser-request.js";
import { MeetingPlatformAdapter } from "./platform-adapter.js";
import {
  createMeetingRuntimeProbes,
  createMeetingRuntimeProbesForProbe,
} from "./runtime-probes.js";
import {
  getMeetingSessionProbeJoinDeadline,
  getMeetingSessionRuntimeProbeAccess,
} from "./session-runtime-probes.js";
import {
  createTestRuntime,
  type TestRequest,
  type TestSession,
} from "./session-runtime.test-support.js";
import type { MeetingBrowserHealth } from "./session-types.js";

type Mode = "agent" | "bidi" | "transcribe";
type Transport = "chrome" | "chrome-node";
type Health = MeetingBrowserHealth & {
  transcriptLines?: number;
  lastCaptionAt?: string;
  lastCaptionText?: string;
};
type Session = {
  id: string;
  chrome?: {
    launched: boolean;
    browserTab?: { targetId?: string };
    health?: Health;
  };
};
type Request = {
  url: string;
  mode?: Mode;
  transport?: Transport;
  timeoutMs?: number;
  message?: string;
  agentId?: string;
};
type Config = {
  defaultMode: Mode;
  chrome: { joinTimeoutMs: number };
  chromeNode: { node?: string };
};

describe("MeetingSessionRuntime probe join deadline", () => {
  it("does not publish a replacement after its deadline expires during tab release", async () => {
    let releaseRetainedTab!: () => void;
    let markRetainedReleaseStarted!: () => void;
    const retainedReleaseStarted = new Promise<void>((resolve) => {
      markRetainedReleaseStarted = resolve;
    });
    const retainedReleaseAllowed = new Promise<void>((resolve) => {
      releaseRetainedTab = resolve;
    });
    const { createdSessions, runtime } = createTestRuntime({
      releaseBrowserTab: async (session) => {
        if (session.id === "session-1") {
          markRetainedReleaseStarted();
          await retainedReleaseAllowed;
        }
        if (session.browser) {
          session.browser.tab = undefined;
        }
        return true;
      },
      joinTransport: async ({ session }) => {
        session.browser = {
          launched: true,
          tab: { targetId: session.id, openedByPlugin: true },
        };
        return {};
      },
    });
    await runtime.join({ url: "https://meeting.example/deadline", agentId: "support" });
    const probe = getMeetingSessionRuntimeProbeAccess<TestSession, TestRequest>(
      runtime,
    ).joinForProbe({ url: "https://meeting.example/deadline", agentId: "main" }, Date.now() + 100);
    const timedOut = expect(probe).rejects.toThrow("Meeting browser recovery timed out.");

    await retainedReleaseStarted;
    await timedOut;
    releaseRetainedTab();
    await vi.waitFor(() => {
      expect(
        runtime.getSession("session-2") !== undefined || createdSessions[1]?.state === "ended",
      ).toBe(true);
    });

    expect(runtime.getSession("session-2")).toBeUndefined();
    expect(createdSessions[1]).toMatchObject({
      state: "ended",
      browser: { tab: undefined },
    });
  });

  it("releases the same-meeting lock when retained tab release never settles", async () => {
    let releaseCalls = 0;
    const { runtime } = createTestRuntime({
      releaseBrowserTab: async (session) => {
        releaseCalls += 1;
        if (releaseCalls === 1) {
          return await new Promise<never>(() => {});
        }
        if (session.browser) {
          session.browser.tab = undefined;
        }
        return true;
      },
      joinTransport: async ({ session }) => {
        session.browser = {
          launched: true,
          tab: { targetId: session.id, openedByPlugin: true },
        };
        return {};
      },
    });
    await runtime.join({ url: "https://meeting.example/retained-deadline", agentId: "support" });
    const probe = getMeetingSessionRuntimeProbeAccess<TestSession, TestRequest>(
      runtime,
    ).joinForProbe(
      { url: "https://meeting.example/retained-deadline", agentId: "main" },
      Date.now() + 50,
    );

    await expect(probe).rejects.toThrow("Meeting browser recovery timed out.");
    await expect(
      Promise.race([
        runtime.join({
          url: "https://meeting.example/retained-deadline",
          agentId: "main",
        }),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error("retry remained behind retained tab release")), 250);
        }),
      ]),
    ).resolves.toMatchObject({ session: { id: "session-3" } });
  });

  it("does not publish a session when durable startup crosses its deadline", async () => {
    let releaseCapture!: () => void;
    let markCaptureStarted!: () => void;
    const captureStarted = new Promise<void>((resolve) => {
      markCaptureStarted = resolve;
    });
    const captureAllowed = new Promise<void>((resolve) => {
      releaseCapture = resolve;
    });
    let markBrowserReleased!: () => void;
    const browserReleased = new Promise<void>((resolve) => {
      markBrowserReleased = resolve;
    });
    let captureCalls = 0;
    let retry: Promise<unknown> | undefined;
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "openclaw-probe-deadline-"));
    try {
      const { createdSessions, runtime } = createTestRuntime({
        durableTranscripts: { stateDir },
        captureTranscript: async () => {
          captureCalls += 1;
          markCaptureStarted();
          if (captureCalls === 1) {
            await captureAllowed;
          }
          return { droppedLines: 0, lines: [] };
        },
        releaseBrowserTab: async (session) => {
          if (session.browser) {
            session.browser.tab = undefined;
          }
          markBrowserReleased();
          return true;
        },
        joinTransport: async ({ session }) => {
          session.browser = {
            launched: true,
            tab: { targetId: session.id, openedByPlugin: true },
          };
          return {};
        },
      });
      const probe = getMeetingSessionRuntimeProbeAccess<TestSession, TestRequest>(
        runtime,
      ).joinForProbe(
        { url: "https://meeting.example/durable-deadline", agentId: "main" },
        Date.now() + 1_000,
      );
      const timedOut = expect(probe).rejects.toThrow("Meeting browser recovery timed out.");

      await captureStarted;
      await timedOut;
      expect(runtime.getSession("session-1")).toBeUndefined();
      retry = runtime.join({
        url: "https://meeting.example/durable-deadline",
        agentId: "main",
      });
      await vi.waitFor(() => expect(createdSessions).toHaveLength(2), { timeout: 5_000 });
      await expect(retry).resolves.toMatchObject({ session: { id: "session-2" } });
      await browserReleased;

      expect(runtime.getSession("session-1")).toBeUndefined();
      expect(createdSessions[0]).toMatchObject({
        state: "ended",
        browser: { tab: undefined },
      });
    } finally {
      releaseCapture();
      await retry?.catch(() => {});
      await rm(stateDir, { force: true, recursive: true });
    }
  });

  it("releases the same-meeting lock after Gateway discovery reaches the deadline", async () => {
    const gatewayAvailability = vi.fn(async () => {
      if (gatewayAvailability.mock.calls.length === 1) {
        return await new Promise<boolean>(() => {});
      }
      return false;
    });
    const pluginRuntime = {
      gateway: { isAvailable: gatewayAvailability },
    } as unknown as PluginRuntime;
    const { runtime } = createTestRuntime({
      joinTransport: async ({ session }) => {
        await resolveLocalMeetingBrowserRequestForProbe(
          pluginRuntime,
          getMeetingSessionProbeJoinDeadline(session),
        );
        session.browser = {
          launched: true,
          tab: { targetId: session.id, openedByPlugin: true },
        };
        return {};
      },
      releaseBrowserTab: async () => true,
    });
    const probeAccess = getMeetingSessionRuntimeProbeAccess<TestSession, TestRequest>(runtime);

    await expect(
      probeAccess.joinForProbe(
        { url: "https://meeting.example/discovery-deadline", agentId: "main" },
        Date.now() + 50,
      ),
    ).rejects.toThrow("Meeting browser recovery timed out.");

    const retry = runtime.join({
      url: "https://meeting.example/discovery-deadline",
      agentId: "main",
    });
    await vi.waitFor(() => expect(gatewayAvailability).toHaveBeenCalledTimes(2));
    await expect(retry).resolves.toMatchObject({ session: { id: "session-2" } });
  });

  it("expires while waiting for an occupied same-meeting lock", async () => {
    let markInitialJoinStarted!: () => void;
    const initialJoinStarted = new Promise<void>((resolve) => {
      markInitialJoinStarted = resolve;
    });
    let releaseInitialJoin!: () => void;
    const initialJoinAllowed = new Promise<void>((resolve) => {
      releaseInitialJoin = resolve;
    });
    const joinTransport = vi.fn(async () => {
      markInitialJoinStarted();
      await initialJoinAllowed;
      return {};
    });
    const { runtime } = createTestRuntime({
      joinTransport,
      releaseBrowserTab: async () => true,
    });
    const request = {
      url: "https://meeting.example/occupied-join-lock",
      agentId: "main",
    };
    const initial = runtime.join(request);
    await initialJoinStarted;
    const probe = getMeetingSessionRuntimeProbeAccess<TestSession, TestRequest>(
      runtime,
    ).joinForProbe(request, Date.now() + 50);
    let retry: Promise<unknown> | undefined;

    try {
      await expect(
        Promise.race([
          probe,
          new Promise<never>((_resolve, reject) => {
            setTimeout(
              () => reject(new Error("probe remained behind the occupied join lock")),
              250,
            );
          }),
        ]),
      ).rejects.toThrow("Meeting browser recovery timed out.");

      retry = runtime.join(request);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 75);
      });
      expect(joinTransport).toHaveBeenCalledOnce();

      releaseInitialJoin();
      await expect(initial).resolves.toMatchObject({ session: { id: "session-1" } });
      await expect(retry).resolves.toMatchObject({ session: { id: "session-1" } });
      expect(joinTransport).toHaveBeenCalledOnce();
    } finally {
      releaseInitialJoin();
      await Promise.allSettled([initial, probe, retry]);
    }
  });

  it("expires a probe waiting for an occupied browser refresh lock", async () => {
    let markLifecycleRefreshStarted!: () => void;
    const lifecycleRefreshStarted = new Promise<void>((resolve) => {
      markLifecycleRefreshStarted = resolve;
    });
    let releaseLifecycleRefresh!: () => void;
    const lifecycleRefreshAllowed = new Promise<void>((resolve) => {
      releaseLifecycleRefresh = resolve;
    });
    const refreshBrowserHealth = vi.fn(async () => {
      if (refreshBrowserHealth.mock.calls.length === 1) {
        markLifecycleRefreshStarted();
        await lifecycleRefreshAllowed;
      }
      return { browserHealthChecked: true, manualActionIsAuthoritative: true } as const;
    });
    const { runtime } = createTestRuntime({
      transcribe: true,
      refreshBrowserHealth,
      releaseBrowserTab: async () => true,
      joinTransport: async ({ session }) => {
        session.browser = {
          launched: false,
          tab: { targetId: "occupied-refresh-tab", openedByPlugin: false },
        };
        return {};
      },
    });
    const { session } = await runtime.join({
      url: "https://meeting.example/occupied-refresh-lock",
      agentId: "main",
    });
    const lifecycleRefresh = runtime.refreshBrowserHealth(session, { force: true });
    await lifecycleRefreshStarted;
    const probe = getMeetingSessionRuntimeProbeAccess<TestSession, TestRequest>(
      runtime,
    ).refreshCaptionHealthForProbe(session, Date.now() + 50);
    let queuedRefresh: Promise<void> | undefined;

    try {
      await expect(
        Promise.race([
          probe,
          new Promise<never>((_resolve, reject) => {
            setTimeout(
              () => reject(new Error("probe remained behind the occupied refresh lock")),
              250,
            );
          }),
        ]),
      ).rejects.toThrow("Meeting browser recovery timed out.");

      queuedRefresh = runtime.refreshBrowserHealth(session, { force: true });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 75);
      });
      expect(refreshBrowserHealth).toHaveBeenCalledOnce();

      releaseLifecycleRefresh();
      await Promise.all([lifecycleRefresh, queuedRefresh]);
      expect(refreshBrowserHealth).toHaveBeenCalledTimes(2);
    } finally {
      releaseLifecycleRefresh();
      await Promise.allSettled([lifecycleRefresh, probe, queuedRefresh]);
    }
  });

  it("releases the same-meeting lock and cleans a stalled transport after the deadline", async () => {
    let markTransportStarted!: () => void;
    const transportStarted = new Promise<void>((resolve) => {
      markTransportStarted = resolve;
    });
    let releaseStalledTransport!: () => void;
    const stalledTransportReleased = new Promise<void>((resolve) => {
      releaseStalledTransport = resolve;
    });
    const earlyStop = vi.fn(async () => {});
    const lateStop = vi.fn(async () => {});
    const releaseBrowserTab = vi.fn(async (session: TestSession) => {
      if (session.browser) {
        session.browser.tab = undefined;
      }
      return true;
    });
    let joinCalls = 0;
    const { createdSessions, runtime } = createTestRuntime({
      releaseBrowserTab,
      joinTransport: async ({ session, context }) => {
        joinCalls += 1;
        session.browser = {
          launched: true,
          tab: { targetId: session.id, openedByPlugin: true },
        };
        context.attachRuntimeHandles(session, { stop: earlyStop });
        if (joinCalls === 1) {
          markTransportStarted();
          await stalledTransportReleased;
          session.browser.tab = { targetId: "late-stale-tab", openedByPlugin: true };
          context.attachRuntimeHandles(session, { stop: lateStop });
        }
        return {};
      },
    });
    const probeAccess = getMeetingSessionRuntimeProbeAccess<TestSession, TestRequest>(runtime);
    const probe = probeAccess.joinForProbe(
      { url: "https://meeting.example/stalled-transport", agentId: "main" },
      Date.now() + 50,
    );

    await transportStarted;
    await expect(probe).rejects.toThrow("Meeting browser recovery timed out.");
    const retry = runtime.join({
      url: "https://meeting.example/stalled-transport",
      agentId: "main",
    });
    await expect(
      Promise.race([
        retry,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error("retry remained behind the expired join lock")), 250);
        }),
      ]),
    ).resolves.toMatchObject({ session: { id: "session-2" } });

    await vi.waitFor(() => {
      expect(createdSessions[0]).toMatchObject({
        state: "ended",
        browser: { tab: undefined },
      });
    });
    expect(earlyStop).toHaveBeenCalledOnce();
    expect(releaseBrowserTab).toHaveBeenCalledOnce();

    releaseStalledTransport();
    await vi.waitFor(() => {
      expect(lateStop).toHaveBeenCalledOnce();
      expect(releaseBrowserTab).toHaveBeenCalledTimes(2);
      expect(createdSessions[0]).toMatchObject({
        state: "ended",
        browser: { tab: undefined },
      });
    });
    expect(runtime.getSession("session-1")).toBeUndefined();
  });

  it("settles leave after a timed-out probe refresh and fences its late result", async () => {
    let markRefreshStarted!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve;
    });
    let releaseRefresh!: () => void;
    const refreshReleased = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let markRefreshSettled!: () => void;
    const refreshSettled = new Promise<void>((resolve) => {
      markRefreshSettled = resolve;
    });
    const releaseBrowserTab = vi.fn(async (session: TestSession) => {
      if (session.browser) {
        session.browser.tab = undefined;
      }
      return true;
    });
    const { runtime } = createTestRuntime({
      transcribe: true,
      refreshBrowserHealth: async () => {
        markRefreshStarted();
        await refreshReleased;
        markRefreshSettled();
        return { browserHealthChecked: true, manualActionIsAuthoritative: true } as const;
      },
      releaseBrowserTab,
      joinTransport: async ({ session }) => {
        session.browser = {
          launched: true,
          tab: { targetId: session.id, openedByPlugin: true },
        };
        return {};
      },
    });
    const { session } = await runtime.join({
      url: "https://meeting.example/stalled-refresh",
      agentId: "main",
    });
    const probe = getMeetingSessionRuntimeProbeAccess<TestSession, TestRequest>(
      runtime,
    ).refreshCaptionHealthForProbe(session, Date.now() + 50);

    await refreshStarted;
    await expect(
      Promise.race([
        probe,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error("probe refresh did not honor its deadline")), 250);
        }),
      ]),
    ).rejects.toThrow("Meeting browser recovery timed out.");
    const leave = runtime.leave(session.id);
    await expect(
      Promise.race([
        leave.then(() => "resolved" as const),
        new Promise<never>((_resolve, reject) => {
          setTimeout(
            () => reject(new Error("leave remained behind the expired refresh lock")),
            250,
          );
        }),
      ]),
    ).resolves.toBe("resolved");
    await expect(leave).resolves.toMatchObject({
      browserLeft: true,
      session: { state: "ended", browser: { tab: undefined } },
    });
    releaseRefresh();
    await refreshSettled;
    expect(session.state).toBe("ended");
    expect(session.browser?.tab).toBeUndefined();
    expect(releaseBrowserTab).toHaveBeenCalledOnce();
  });
});

const cases = [
  {
    name: "Google Meet",
    invalidRequestName: "Error",
    session: { id: "google", chrome: { launched: true } } satisfies Session,
    shouldWaitForListening: (session: Session) => Boolean(session.chrome?.launched),
    waitsForListening: true,
    waitsWithoutBrowserTarget: true,
  },
  {
    name: "Teams",
    invalidRequestName: "Error",
    session: {
      id: "teams",
      chrome: { browserTab: { targetId: "teams-tab" }, launched: false },
    } satisfies Session,
    shouldWaitForListening: (session: Session) =>
      Boolean(session.chrome?.launched || session.chrome?.browserTab?.targetId),
    waitsForListening: true,
    waitsWithoutBrowserTarget: true,
  },
  {
    name: "Zoom",
    invalidRequestName: "ZoomInvalidRequest",
    session: {
      id: "zoom",
      chrome: { browserTab: { targetId: "zoom-tab" }, launched: false },
    } satisfies Session,
    shouldWaitForListening: (session: Session) => Boolean(session.chrome?.browserTab?.targetId),
    waitsForListening: true,
    waitsWithoutBrowserTarget: false,
  },
] as const;

describe.each(cases)("$name meeting runtime probe parity", (testCase) => {
  const createProbes = () =>
    createMeetingRuntimeProbesForProbe<Config, Mode, Transport, Health, Session, Request>({
      defaultSpeechMessage: `Say exactly: ${testCase.name} speech test complete.`,
      invalidRequest: (message) => {
        const error = new Error(message);
        error.name = testCase.invalidRequestName;
        return error;
      },
      resolveTimeoutMs: () => 5,
      shouldWaitForListening: testCase.shouldWaitForListening,
      talkBackMode: MeetingPlatformAdapter.isTalkBackMode,
    });

  it("preserves the platform invalid-request contract", async () => {
    const probes = createProbes();
    await expect(
      probes.testSpeech(
        {
          config: { defaultMode: "agent", chrome: { joinTimeoutMs: 5 }, chromeNode: {} },
          resolveAgentId: () => "main",
          list: () => [],
          join: vi.fn(),
          isReusable: () => false,
          hasHealthHandle: () => false,
          refreshHealth: vi.fn(),
          refreshCaptionHealth: vi.fn(),
        },
        { url: "https://example.test/meeting", mode: "transcribe" },
      ),
    ).rejects.toMatchObject({
      name: testCase.invalidRequestName,
      message: "test_speech requires mode: agent or bidi",
    });
  });

  it("starts the listening deadline before the private join", async () => {
    const probes = createProbes();
    const session = {
      ...testCase.session,
      chrome: {
        ...testCase.session.chrome,
        health: {
          manualAction: {
            reason: `${testCase.name.toLowerCase()}-initial-action`,
            message: "Complete the initial browser action.",
          },
        },
      },
    } satisfies Session;
    let joinDeadline: number | undefined;
    const startedAt = Date.now();
    const context = {
      config: { defaultMode: "agent" as const, chrome: { joinTimeoutMs: 500 }, chromeNode: {} },
      resolveAgentId: () => "main",
      list: () => [],
      join: vi.fn(async (_request: Request, deadline?: number) => {
        joinDeadline = deadline;
        return { session };
      }),
      isReusable: () => false,
      hasHealthHandle: () => false,
      refreshHealth: vi.fn(),
      refreshCaptionHealth: vi.fn(),
    };

    await probes.testListening(context, {
      url: "https://example.test/meeting",
      mode: "transcribe",
      timeoutMs: 500,
    });

    expect(joinDeadline).toBeGreaterThanOrEqual(startedAt);
    expect(joinDeadline).toBeLessThanOrEqual(startedAt + 500);
  });

  it("waits for listening when the joined session has a browser target", async () => {
    const probes = createProbes();
    const refreshCaptionHealth = vi.fn(async () => undefined);
    const context = {
      config: { defaultMode: "agent" as const, chrome: { joinTimeoutMs: 5 }, chromeNode: {} },
      resolveAgentId: () => "main",
      list: () => [],
      join: vi.fn(async () => ({ session: testCase.session })),
      isReusable: () => false,
      hasHealthHandle: () => false,
      refreshHealth: vi.fn(),
      refreshCaptionHealth,
    };

    await probes.testListening(context, {
      url: "https://example.test/meeting",
      mode: "transcribe",
      timeoutMs: 5,
    });

    if (testCase.waitsForListening) {
      expect(refreshCaptionHealth).toHaveBeenCalled();
    } else {
      expect(refreshCaptionHealth).not.toHaveBeenCalled();
    }
  });

  it("preserves platform policy when the joined session has no browser target", async () => {
    const probes = createProbes();
    const refreshCaptionHealth = vi.fn(async () => undefined);
    const context = {
      config: { defaultMode: "agent" as const, chrome: { joinTimeoutMs: 5 }, chromeNode: {} },
      resolveAgentId: () => "main",
      list: () => [],
      join: vi.fn(async () => ({
        session: { id: `${testCase.name.toLowerCase()}-untracked`, chrome: { launched: true } },
      })),
      isReusable: () => false,
      hasHealthHandle: () => false,
      refreshHealth: vi.fn(),
      refreshCaptionHealth,
    };

    await expect(
      probes.testListening(context, {
        url: "https://example.test/meeting",
        mode: "transcribe",
        timeoutMs: 5,
      }),
    ).resolves.toMatchObject({
      listenTimedOut: testCase.waitsWithoutBrowserTarget,
      listenVerified: false,
    });
    if (testCase.waitsWithoutBrowserTarget) {
      expect(refreshCaptionHealth).toHaveBeenCalled();
    } else {
      expect(refreshCaptionHealth).not.toHaveBeenCalled();
    }
  });

  it("returns a fresh manual action without refreshing the new session", async () => {
    const probes = createProbes();
    const initialAction = {
      reason: `${testCase.name.toLowerCase()}-fresh-action`,
      message: "Complete the requested browser action.",
    };
    const session = {
      id: `${testCase.name.toLowerCase()}-fresh-action`,
      chrome: {
        ...testCase.session.chrome,
        health: { manualAction: initialAction },
      },
    } satisfies Session;
    const refreshCaptionHealth = vi.fn(async () => {
      session.chrome.health = {
        manualAction: {
          reason: `${testCase.name.toLowerCase()}-replacement-action`,
          message: "This redundant refresh replaced the useful action.",
        },
      };
    });
    const context = {
      config: { defaultMode: "agent" as const, chrome: { joinTimeoutMs: 5 }, chromeNode: {} },
      resolveAgentId: () => "main",
      list: () => [],
      join: vi.fn(async () => ({ session })),
      isReusable: () => false,
      hasHealthHandle: () => false,
      refreshHealth: vi.fn(),
      refreshCaptionHealth,
    };

    await expect(
      probes.testListening(context, {
        url: "https://example.test/meeting",
        mode: "transcribe",
        timeoutMs: 5,
      }),
    ).resolves.toMatchObject({
      createdSession: true,
      listenTimedOut: false,
      listenVerified: false,
      manualAction: initialAction,
    });
    expect(refreshCaptionHealth).not.toHaveBeenCalled();
  });

  it("returns a fresh manual action discovered while reusing a checked session", async () => {
    const probes = createProbes();
    const freshAction = {
      reason: `${testCase.name.toLowerCase()}-fresh-reused-action`,
      message: "Complete the newly discovered browser action.",
    };
    const session = {
      id: `${testCase.name.toLowerCase()}-fresh-reused-action`,
      chrome: {
        ...testCase.session.chrome,
        health: {},
      },
    } satisfies Session;
    const refreshCaptionHealth = vi.fn(async () => {
      session.chrome.health = {
        manualAction: {
          reason: `${testCase.name.toLowerCase()}-replacement-action`,
          message: "This redundant refresh replaced the fresh action.",
        },
      };
    });
    const context = {
      config: { defaultMode: "agent" as const, chrome: { joinTimeoutMs: 5 }, chromeNode: {} },
      resolveAgentId: () => "main",
      list: () => [session],
      join: vi.fn(async () => {
        session.chrome.health = { manualAction: freshAction };
        return { browserHealthChecked: true, session };
      }),
      isReusable: () => true,
      hasHealthHandle: () => false,
      refreshHealth: vi.fn(),
      refreshCaptionHealth,
    };

    await expect(
      probes.testListening(context, {
        url: "https://example.test/meeting",
        mode: "transcribe",
        timeoutMs: 5,
      }),
    ).resolves.toMatchObject({
      createdSession: false,
      listenTimedOut: false,
      listenVerified: false,
      manualAction: freshAction,
    });
    expect(refreshCaptionHealth).not.toHaveBeenCalled();
  });

  it("preserves legacy join behavior when browser health metadata is omitted", async () => {
    const probes = createProbes();
    const freshAction = {
      reason: `${testCase.name.toLowerCase()}-legacy-fresh-action`,
      message: "Complete the newly discovered browser action.",
    };
    const session = {
      id: `${testCase.name.toLowerCase()}-legacy-fresh-action`,
      chrome: {
        ...testCase.session.chrome,
        health: {},
      },
    } satisfies Session;
    const refreshCaptionHealth = vi.fn(async () => {
      session.chrome.health = {
        manualAction: {
          reason: `${testCase.name.toLowerCase()}-legacy-replacement-action`,
          message: "This compatibility-breaking refresh replaced the fresh action.",
        },
      };
    });
    const context = {
      config: { defaultMode: "agent" as const, chrome: { joinTimeoutMs: 5 }, chromeNode: {} },
      resolveAgentId: () => "main",
      list: () => [session],
      join: vi.fn(async () => {
        session.chrome.health = { manualAction: freshAction };
        return { session };
      }),
      isReusable: () => true,
      hasHealthHandle: () => false,
      refreshHealth: vi.fn(),
      refreshCaptionHealth,
    };

    await expect(
      probes.testListening(context, {
        url: "https://example.test/meeting",
        mode: "transcribe",
        timeoutMs: 5,
      }),
    ).resolves.toMatchObject({
      createdSession: false,
      listenTimedOut: false,
      listenVerified: false,
      manualAction: freshAction,
    });
    expect(refreshCaptionHealth).not.toHaveBeenCalled();
  });

  it("returns an authoritative reused-session action without another refresh", async () => {
    const probes = createProbes();
    const authoritativeAction = {
      reason: `${testCase.name.toLowerCase()}-authoritative-action`,
      message: "The lifecycle refresh already produced the actionable failure.",
    };
    const session = {
      id: `${testCase.name.toLowerCase()}-authoritative-action`,
      chrome: {
        ...testCase.session.chrome,
        health: { manualAction: authoritativeAction },
      },
    } satisfies Session;
    const refreshCaptionHealth = vi.fn(async () => {
      await new Promise<never>(() => {});
    });
    const context = {
      config: { defaultMode: "agent" as const, chrome: { joinTimeoutMs: 5 }, chromeNode: {} },
      resolveAgentId: () => "main",
      list: () => [session],
      join: vi.fn(async () => ({
        browserHealthChecked: false,
        manualActionIsAuthoritative: true,
        session,
      })),
      isReusable: () => true,
      hasHealthHandle: () => false,
      refreshHealth: vi.fn(),
      refreshCaptionHealth,
    };

    await expect(
      probes.testListening(context, {
        url: "https://example.test/meeting",
        mode: "transcribe",
        timeoutMs: 5,
      }),
    ).resolves.toMatchObject({
      createdSession: false,
      listenTimedOut: false,
      listenVerified: false,
      manualAction: authoritativeAction,
    });
    expect(refreshCaptionHealth).not.toHaveBeenCalled();
  });

  it("refreshes a checked reused session when its manual action is explicitly non-authoritative", async () => {
    const probes = createProbes();
    const staleAction = {
      reason: `${testCase.name.toLowerCase()}-stale-checked-action`,
      message: "This cached action must not bypass caption verification.",
    };
    const session: Session = {
      id: `${testCase.name.toLowerCase()}-stale-checked-action`,
      chrome: {
        ...testCase.session.chrome,
        health: { manualAction: staleAction, transcriptLines: 0 },
      },
    };
    const refreshCaptionHealth = vi.fn(async () => {
      session.chrome!.health = { transcriptLines: 1 };
      return { browserHealthChecked: true, manualActionIsAuthoritative: true };
    });
    const context = {
      config: { defaultMode: "agent" as const, chrome: { joinTimeoutMs: 5 }, chromeNode: {} },
      resolveAgentId: () => "main",
      list: () => [session],
      join: vi.fn(async () => ({
        browserHealthChecked: true,
        manualActionIsAuthoritative: false,
        session,
      })),
      isReusable: () => true,
      hasHealthHandle: () => false,
      refreshHealth: vi.fn(),
      refreshCaptionHealth,
    };

    await expect(
      probes.testListening(context, {
        url: "https://example.test/meeting",
        mode: "transcribe",
        timeoutMs: 5,
      }),
    ).resolves.toMatchObject({
      createdSession: false,
      listenTimedOut: false,
      listenVerified: true,
      manualAction: undefined,
    });
    expect(refreshCaptionHealth).toHaveBeenCalledTimes(1);
  });

  it("does not promote an explicitly non-authoritative refresh action", async () => {
    const probes = createProbes();
    const staleAction = {
      reason: `${testCase.name.toLowerCase()}-stale-refresh-action`,
      message: "This action is still awaiting an authoritative refresh.",
    };
    const session = {
      id: `${testCase.name.toLowerCase()}-stale-refresh-action`,
      chrome: {
        ...testCase.session.chrome,
        health: { manualAction: staleAction },
      },
    } satisfies Session;
    const refreshCaptionHealth = vi.fn(async () => ({
      browserHealthChecked: true,
      manualActionIsAuthoritative: false,
    }));
    const context = {
      config: { defaultMode: "agent" as const, chrome: { joinTimeoutMs: 5 }, chromeNode: {} },
      resolveAgentId: () => "main",
      list: () => [session],
      join: vi.fn(async () => ({
        browserHealthChecked: false,
        manualActionIsAuthoritative: false,
        session,
      })),
      isReusable: () => true,
      hasHealthHandle: () => false,
      refreshHealth: vi.fn(),
      refreshCaptionHealth,
    };

    await expect(
      probes.testListening(context, {
        url: "https://example.test/meeting",
        mode: "transcribe",
        timeoutMs: 5,
      }),
    ).resolves.toMatchObject({
      createdSession: false,
      listenTimedOut: true,
      listenVerified: false,
      manualAction: undefined,
    });
    expect(refreshCaptionHealth).toHaveBeenCalled();
  });

  it("keeps an authoritative action from a refresh that completes at the deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-08T00:00:00.000Z"));
    try {
      const probes = createProbes();
      const authoritativeAction = {
        reason: `${testCase.name.toLowerCase()}-deadline-action`,
        message: "The completed refresh produced current operator guidance.",
      };
      const session = {
        id: `${testCase.name.toLowerCase()}-deadline-action`,
        chrome: {
          ...testCase.session.chrome,
          health: {},
        },
      } satisfies Session;
      const refreshCaptionHealth = vi.fn(async () => {
        session.chrome.health = { manualAction: authoritativeAction };
        vi.setSystemTime(new Date(Date.now() + 5));
        return { browserHealthChecked: true, manualActionIsAuthoritative: true } as const;
      });
      const context = {
        config: { defaultMode: "agent" as const, chrome: { joinTimeoutMs: 5 }, chromeNode: {} },
        resolveAgentId: () => "main",
        list: () => [session],
        join: vi.fn(async () => ({
          browserHealthChecked: false,
          manualActionIsAuthoritative: false,
          session,
        })),
        isReusable: () => true,
        hasHealthHandle: () => false,
        refreshHealth: vi.fn(),
        refreshCaptionHealth,
      };

      await expect(
        probes.testListening(context, {
          url: "https://example.test/meeting",
          mode: "transcribe",
          timeoutMs: 5,
        }),
      ).resolves.toMatchObject({
        listenTimedOut: false,
        listenVerified: false,
        manualAction: authoritativeAction,
      });
      expect(refreshCaptionHealth).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("public meeting runtime probe compatibility", () => {
  it("keeps caption refresh callbacks on the remaining-time contract", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const session: Session = {
        id: "public-timeout",
        chrome: { health: {}, launched: true },
      };
      const refreshCaptionHealth = vi.fn(
        async (_context: unknown, _session: Session, _timeoutMs: number) => {
          session.chrome!.health = { transcriptLines: 1 };
        },
      );
      const probes = createMeetingRuntimeProbes<Config, Mode, Transport, Health, Session, Request>({
        defaultSpeechMessage: "Say exactly: public probe compatibility.",
        invalidRequest: (message) => new Error(message),
        refreshCaptionHealth,
        resolveTimeoutMs: () => 300,
        shouldWaitForListening: () => true,
        talkBackMode: MeetingPlatformAdapter.isTalkBackMode,
      });
      const context = {
        config: { defaultMode: "agent" as const, chrome: { joinTimeoutMs: 300 }, chromeNode: {} },
        resolveAgentId: () => "main",
        list: () => [],
        join: vi.fn(async () => ({ session })),
        isReusable: () => false,
        hasHealthHandle: () => false,
        refreshHealth: vi.fn(),
        refreshCaptionHealth: vi.fn(async () => {}),
      };

      await expect(
        probes.testListening(context, {
          url: "https://example.test/meeting",
          mode: "transcribe",
          timeoutMs: 300,
        }),
      ).resolves.toMatchObject({ listenVerified: true });
      expect(refreshCaptionHealth).toHaveBeenCalledWith(context, session, 300);
    } finally {
      vi.useRealTimers();
    }
  });
});
