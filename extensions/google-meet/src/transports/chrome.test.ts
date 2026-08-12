// Google Meet tests cover chrome plugin behavior.
import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { describe, expect, it, vi } from "vitest";
import { resolveGoogleMeetConfig } from "../config.js";
import {
  launchChromeMeet,
  launchChromeMeetOnNode,
  recoverCurrentMeetTab,
  recoverCurrentMeetTabOnNode,
} from "./chrome.js";

const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

type TestGatewayRequest = (
  method: string,
  params: Record<string, unknown>,
  options?: unknown,
) => Promise<unknown>;

function browserRuntime(
  request: TestGatewayRequest,
  isAvailable: () => Promise<boolean> = async () => true,
): PluginRuntime {
  const gateway: PluginRuntime["gateway"] = {
    isAvailable,
    request: async <T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      options?: unknown,
    ) => (await request(method, params ?? {}, options)) as T,
  };
  return { gateway } as PluginRuntime;
}

describe("google meet chrome transport", () => {
  it("prefers a meeting tab over a login fallback during untargeted recovery", async () => {
    const statusScripts: string[] = [];
    const gatewayRequest = vi.fn(async (_method, params) => {
      if (params.path === "/tabs") {
        return {
          tabs: [
            {
              targetId: "google-login-tab",
              title: "Sign in - Google Accounts",
              url: "https://accounts.google.com/signin",
            },
            {
              targetId: "meet-tab",
              title: "Meet",
              url: "https://meet.google.com/abc-defg-hij?hl=en",
            },
          ],
        };
      }
      if (params.path === "/tabs/focus") {
        return { ok: true };
      }
      if (params.path === "/act") {
        const fn = (params.body as { fn?: unknown } | undefined)?.fn;
        if (typeof fn === "string") {
          statusScripts.push(fn);
        }
        return {
          result: JSON.stringify({
            inCall: true,
            micMuted: true,
            url: "https://meet.google.com/abc-defg-hij?hl=en",
          }),
        };
      }
      throw new Error(`unexpected browser request path ${String(params.path)}`);
    });

    const recovered = await recoverCurrentMeetTab({
      runtime: browserRuntime(gatewayRequest),
      config: resolveGoogleMeetConfig({}),
      fullConfig: { transcripts: { enabled: false } },
      mode: "agent",
      readOnly: true,
    });

    expect(recovered).toMatchObject({ found: true, targetId: "meet-tab" });
    expect(statusScripts).toHaveLength(1);
    expect(statusScripts[0]).toContain("const captureCaptions = false");
  });

  it("prefers the tracked target for an unchanged Google Meet URL", async () => {
    const gatewayRequest = vi.fn(async (_method, params) => {
      if (params.path === "/tabs") {
        return {
          tabs: [
            {
              targetId: "other-meet-tab",
              title: "Meet",
              url: "https://meet.google.com/abc-defg-hij?hl=en",
            },
            {
              targetId: "tracked-meet-tab",
              title: "Meet",
              url: "https://meet.google.com/abc-defg-hij?hl=en",
            },
          ],
        };
      }
      if (params.path === "/tabs/focus") {
        return { ok: true };
      }
      if (params.path === "/act") {
        return {
          result: JSON.stringify({
            inCall: true,
            micMuted: true,
            url: "https://meet.google.com/abc-defg-hij?hl=en",
          }),
        };
      }
      throw new Error(`unexpected browser request path ${String(params.path)}`);
    });

    const recovered = await recoverCurrentMeetTab({
      runtime: browserRuntime(gatewayRequest),
      config: resolveGoogleMeetConfig({}),
      mode: "transcribe",
      readOnly: true,
      trackedMeetingUrl: "https://meet.google.com/abc-defg-hij?authuser=0",
      trackedTargetId: "tracked-meet-tab",
      url: "https://meet.google.com/abc-defg-hij?hl=en",
    });

    expect(recovered).toMatchObject({ found: true, targetId: "tracked-meet-tab" });
    expect(gatewayRequest).toHaveBeenCalledWith(
      "browser.request",
      expect.objectContaining({
        path: "/act",
        body: expect.objectContaining({ targetId: "tracked-meet-tab" }),
      }),
      expect.objectContaining({ scopes: ["operator.admin"] }),
    );
  });

  it("falls back from a tracked target that identifies another meeting", async () => {
    const gatewayRequest = vi.fn(async (_method, params) => {
      if (params.path === "/tabs") {
        return {
          tabs: [
            {
              targetId: "matching-meet-tab",
              title: "Meet",
              url: "https://meet.google.com/abc-defg-hij?hl=en",
            },
            {
              targetId: "tracked-meet-tab",
              title: "Meet",
              url: "https://meet.google.com/xyz-abcd-efg?hl=en",
            },
          ],
        };
      }
      if (params.path === "/tabs/focus") {
        return { ok: true };
      }
      if (params.path === "/act") {
        return {
          result: JSON.stringify({
            inCall: true,
            micMuted: true,
            url: "https://meet.google.com/abc-defg-hij?hl=en",
          }),
        };
      }
      throw new Error(`unexpected browser request path ${String(params.path)}`);
    });

    const recovered = await recoverCurrentMeetTab({
      runtime: browserRuntime(gatewayRequest),
      config: resolveGoogleMeetConfig({}),
      mode: "transcribe",
      readOnly: true,
      trackedMeetingUrl: "https://meet.google.com/abc-defg-hij?authuser=0",
      trackedTargetId: "tracked-meet-tab",
      url: "https://meet.google.com/abc-defg-hij?hl=en",
    });

    expect(recovered).toMatchObject({ found: true, targetId: "matching-meet-tab" });
  });

  it("wraps malformed browser status JSON through tab recovery", async () => {
    const runtime = browserRuntime(
      vi.fn(async (_method, params) => {
        if (params.path === "/tabs") {
          return {
            tabs: [
              {
                targetId: "meet-tab",
                title: "Meet",
                url: "https://meet.google.com/abc-defg-hij?hl=en",
              },
            ],
          };
        }
        if (params.path === "/tabs/focus") {
          return { ok: true };
        }
        if (params.path === "/act") {
          return { result: "{not json" };
        }
        throw new Error(`unexpected browser request path ${String(params.path)}`);
      }),
    );

    await expect(
      recoverCurrentMeetTab({
        runtime,
        config: resolveGoogleMeetConfig({}),
        mode: "transcribe",
        readOnly: true,
      }),
    ).rejects.toThrow("Google Meet browser status JSON is malformed.");
  });

  it.each([
    [10_000, 15_000],
    [Number.MAX_SAFE_INTEGER, MAX_TIMER_TIMEOUT_MS],
  ])("caps browser gateway timeout padding for %s ms", async (joinTimeoutMs, expectedTimeoutMs) => {
    const gatewayRequest = vi.fn(async (_method, params) => {
      if (params.path === "/tabs/open") {
        return {
          targetId: "meet-tab",
          title: "Meet",
          url: "https://meet.google.com/abc-defg-hij?hl=en",
        };
      }
      if (params.path === "/act") {
        return {
          result: JSON.stringify({
            manualAction: {
              reason: "meet-admission-required",
              message: "Waiting for admission",
            },
          }),
        };
      }
      throw new Error(`unexpected browser request path ${String(params.path)}`);
    });
    const baseConfig = resolveGoogleMeetConfig({});

    await launchChromeMeet({
      runtime: browserRuntime(gatewayRequest),
      config: {
        ...baseConfig,
        chrome: {
          ...baseConfig.chrome,
          joinTimeoutMs,
          reuseExistingTab: false,
        },
      },
      fullConfig: {},
      meetingSessionId: "session-1",
      mode: "transcribe",
      url: "https://meet.google.com/abc-defg-hij",
      logger,
    });

    expect(gatewayRequest).toHaveBeenCalledWith(
      "browser.request",
      expect.objectContaining({ path: "/tabs/open", timeoutMs: joinTimeoutMs }),
      { timeoutMs: expectedTimeoutMs, scopes: ["operator.admin"] },
    );
  });

  it("keeps Gateway-hosted local browser calls inside the trusted runtime", async () => {
    const gatewayRequest = vi.fn(async () => ({ tabs: [] }));
    const runtime = browserRuntime(gatewayRequest);

    await recoverCurrentMeetTab({
      runtime,
      config: resolveGoogleMeetConfig({}),
    });

    expect(gatewayRequest).toHaveBeenCalledWith(
      "browser.request",
      {
        method: "GET",
        path: "/tabs",
        body: undefined,
        timeoutMs: 5_000,
      },
      { timeoutMs: 10_000, scopes: ["operator.admin"] },
    );
  });

  it("bounds launch-disabled initial tab discovery with the probe deadline", async () => {
    const gatewayRequest = vi.fn(async (_method, params) => {
      if (params.path === "/tabs") {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 50);
        });
        return { tabs: [] };
      }
      throw new Error(`unexpected browser request path ${String(params.path)}`);
    });
    const baseConfig = resolveGoogleMeetConfig({});
    const deadline = Date.now() + 10;

    await expect(
      launchChromeMeet({
        runtime: browserRuntime(gatewayRequest),
        config: {
          ...baseConfig,
          chrome: { ...baseConfig.chrome, launch: false, joinTimeoutMs: 30_000 },
        },
        fullConfig: {},
        meetingSessionId: "deadline-session",
        mode: "transcribe",
        url: "https://meet.google.com/abc-defg-hij",
        logger,
        deadline,
      }),
    ).rejects.toThrow("Meeting browser recovery timed out.");
  });

  it("does not continue launch-enabled discovery after the probe deadline", async () => {
    const requestPaths: string[] = [];
    const gatewayRequest = vi.fn(async (_method, params) => {
      requestPaths.push(String(params.path));
      if (params.path === "/tabs") {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 50);
        });
        return { tabs: [] };
      }
      throw new Error(`unexpected browser request path ${String(params.path)}`);
    });
    const baseConfig = resolveGoogleMeetConfig({});

    await expect(
      launchChromeMeet({
        runtime: browserRuntime(gatewayRequest),
        config: {
          ...baseConfig,
          chrome: { ...baseConfig.chrome, launch: true, joinTimeoutMs: 30_000 },
        },
        fullConfig: {},
        meetingSessionId: "deadline-session",
        mode: "transcribe",
        url: "https://meet.google.com/abc-defg-hij",
        logger,
        deadline: Date.now() + 10,
      }),
    ).rejects.toThrow("Meeting browser recovery timed out.");
    expect(requestPaths).toEqual(["/tabs"]);
  });

  it("settles launch-enabled browser resolution at the probe deadline", async () => {
    let resolveAvailability!: (available: boolean) => void;
    const availability = new Promise<boolean>((resolve) => {
      resolveAvailability = resolve;
    });
    const gatewayRequest = vi.fn(async () => ({ tabs: [] }));
    let settled = false;
    const launch = launchChromeMeet({
      runtime: browserRuntime(gatewayRequest, async () => await availability),
      config: {
        ...resolveGoogleMeetConfig({}),
        chrome: { ...resolveGoogleMeetConfig({}).chrome, launch: true, joinTimeoutMs: 30_000 },
      },
      fullConfig: {},
      meetingSessionId: "deadline-session",
      mode: "transcribe",
      url: "https://meet.google.com/abc-defg-hij",
      logger,
      deadline: Date.now() + 10,
    })
      .then(
        () => undefined,
        (error: unknown) => error,
      )
      .finally(() => {
        settled = true;
      });

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30);
    });
    const settledAtDeadline = settled;
    resolveAvailability(true);

    const result = await launch;
    expect(result).toEqual(expect.any(Error));
    expect(String(result)).toContain("timed out");
    expect(settledAtDeadline).toBe(true);
    expect(gatewayRequest).not.toHaveBeenCalled();
  });

  it("forwards the probe deadline through retained-tab recovery", async () => {
    const gatewayRequest = vi.fn(async (_method, params) => {
      if (params.path === "/tabs") {
        return {
          tabs: [
            {
              targetId: "meet-tab",
              title: "Meet",
              url: "https://meet.google.com/abc-defg-hij?hl=en",
            },
          ],
        };
      }
      if (params.path === "/tabs/focus") {
        return { ok: true };
      }
      if (params.path === "/act") {
        return {
          result: JSON.stringify({
            inCall: true,
            micMuted: true,
            url: "https://meet.google.com/abc-defg-hij?hl=en",
          }),
        };
      }
      throw new Error(`unexpected browser request path ${String(params.path)}`);
    });

    await recoverCurrentMeetTab({
      runtime: browserRuntime(gatewayRequest),
      config: resolveGoogleMeetConfig({}),
      mode: "transcribe",
      readOnly: true,
      timeoutMs: 25,
      trackedMeetingUrl: "https://meet.google.com/abc-defg-hij",
      trackedTargetId: "meet-tab",
      url: "https://meet.google.com/abc-defg-hij",
    });

    const recoveryTimeouts = gatewayRequest.mock.calls.map(
      ([, params]) => (params as { timeoutMs?: number }).timeoutMs,
    );
    expect(recoveryTimeouts.length).toBeGreaterThan(0);
    expect(recoveryTimeouts.every((timeoutMs) => timeoutMs !== undefined && timeoutMs > 0)).toBe(
      true,
    );
    expect(recoveryTimeouts.every((timeoutMs) => timeoutMs !== undefined && timeoutMs <= 25)).toBe(
      true,
    );
  });

  it("does not start local recovery after Gateway discovery reaches the probe deadline", async () => {
    let resolveAvailability!: (available: boolean) => void;
    const availability = new Promise<boolean>((resolve) => {
      resolveAvailability = resolve;
    });
    const gatewayRequest = vi.fn(async () => ({ tabs: [] }));
    const recovery = recoverCurrentMeetTab({
      runtime: browserRuntime(gatewayRequest, async () => await availability),
      config: resolveGoogleMeetConfig({}),
      timeoutMs: 5,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    resolveAvailability(true);

    await expect(recovery).resolves.toEqual(expect.any(Error));
    expect(String(await recovery)).toContain("timed out");
    expect(gatewayRequest).not.toHaveBeenCalled();
  });

  it("does not focus or inspect a tab returned after the probe deadline", async () => {
    let resolveTabs!: (result: { tabs: Array<Record<string, unknown>> }) => void;
    const tabs = new Promise<{ tabs: Array<Record<string, unknown>> }>((resolve) => {
      resolveTabs = resolve;
    });
    const gatewayRequest = vi.fn(async (_method, params) => {
      if (params.path === "/tabs") {
        return await tabs;
      }
      if (params.path === "/tabs/focus" || params.path === "/act") {
        return { ok: true };
      }
      throw new Error(`unexpected browser request path ${String(params.path)}`);
    });
    const recovery = recoverCurrentMeetTab({
      runtime: browserRuntime(gatewayRequest),
      config: resolveGoogleMeetConfig({}),
      timeoutMs: 5,
      trackedMeetingUrl: "https://meet.google.com/abc-defg-hij",
      trackedTargetId: "meet-tab",
      url: "https://meet.google.com/abc-defg-hij",
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    resolveTabs({
      tabs: [
        {
          targetId: "meet-tab",
          title: "Meet",
          url: "https://meet.google.com/abc-defg-hij?hl=en",
        },
      ],
    });

    await expect(recovery).resolves.toEqual(expect.any(Error));
    expect(String(await recovery)).toContain("timed out");
    expect(gatewayRequest.mock.calls.map(([, params]) => params.path)).toEqual(["/tabs"]);
  });

  it("does not start Gateway discovery after the probe deadline", async () => {
    const gatewayRequest = vi.fn(async () => ({ tabs: [] }));
    const isAvailable = vi.fn(async () => true);

    await expect(
      recoverCurrentMeetTab({
        runtime: browserRuntime(gatewayRequest, isAvailable),
        config: resolveGoogleMeetConfig({}),
        deadline: Date.now() - 1,
      }),
    ).rejects.toThrow("timed out");
    expect(isAvailable).not.toHaveBeenCalled();
    expect(gatewayRequest).not.toHaveBeenCalled();
  });

  it("does not start node recovery after node discovery reaches the probe deadline", async () => {
    let resolveNodes!: (result: { nodes: Array<Record<string, unknown>> }) => void;
    const nodes = new Promise<{ nodes: Array<Record<string, unknown>> }>((resolve) => {
      resolveNodes = resolve;
    });
    const invoke = vi.fn(async () => ({ payload: { result: { tabs: [] } } }));
    const runtime = {
      nodes: {
        list: vi.fn(async () => await nodes),
        invoke,
      },
    } as unknown as PluginRuntime;
    const recovery = recoverCurrentMeetTabOnNode({
      runtime,
      config: resolveGoogleMeetConfig({}),
      timeoutMs: 5,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    resolveNodes({
      nodes: [
        {
          nodeId: "meet-node",
          connected: true,
          commands: ["googlemeet.chrome", "browser.proxy"],
        },
      ],
    });

    await expect(recovery).resolves.toEqual(expect.any(Error));
    expect(String(await recovery)).toContain("timed out");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does not start node discovery after the probe deadline", async () => {
    const list = vi.fn(async () => ({ nodes: [] }));
    const invoke = vi.fn(async () => ({ payload: { result: { tabs: [] } } }));
    const runtime = { nodes: { list, invoke } } as unknown as PluginRuntime;

    await expect(
      recoverCurrentMeetTabOnNode({
        runtime,
        config: resolveGoogleMeetConfig({}),
        deadline: Date.now() - 1,
      }),
    ).rejects.toThrow("timed out");
    expect(list).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("bounds node start timeouts by the remaining probe deadline", async () => {
    const startCalls: Array<Record<string, unknown>> = [];
    const invoke = vi.fn(async (request: Record<string, unknown>) => {
      const params = request.params as Record<string, unknown> | undefined;
      if (request.command === "googlemeet.chrome") {
        if (params?.action === "start") {
          startCalls.push(request);
        }
        return { payload: { launched: false } };
      }
      if (request.command !== "browser.proxy") {
        throw new Error(`unexpected node command ${String(request.command)}`);
      }
      if (params?.path === "/tabs") {
        return {
          payload: {
            result: {
              running: true,
              tabs: [
                {
                  targetId: "meet-tab",
                  title: "Meet",
                  url: "https://meet.google.com/abc-defg-hij?hl=en",
                },
              ],
            },
          },
        };
      }
      if (params?.path === "/act") {
        return {
          payload: {
            result: {
              result: JSON.stringify({
                inCall: true,
                micMuted: true,
                url: "https://meet.google.com/abc-defg-hij?hl=en",
              }),
            },
          },
        };
      }
      return { payload: { result: { ok: true } } };
    });
    const runtime = {
      nodes: {
        list: vi.fn(async () => ({
          nodes: [
            {
              nodeId: "meet-node",
              connected: true,
              commands: ["googlemeet.chrome", "browser.proxy"],
            },
          ],
        })),
        invoke,
      },
    } as unknown as PluginRuntime;
    const deadline = Date.now() + 5_000;
    await launchChromeMeetOnNode({
      runtime,
      config: {
        ...resolveGoogleMeetConfig({}),
        chrome: { ...resolveGoogleMeetConfig({}).chrome, launch: false, joinTimeoutMs: 30_000 },
      },
      fullConfig: {},
      meetingSessionId: "deadline-node-session",
      mode: "transcribe",
      url: "https://meet.google.com/abc-defg-hij",
      logger,
      deadline,
    });

    expect(startCalls).toHaveLength(1);
    const startRequest = startCalls[0];
    if (!startRequest) {
      throw new Error("Expected googlemeet.chrome start node invoke");
    }
    const startParams = startRequest.params as Record<string, unknown>;
    expect(startParams.joinTimeoutMs).toBeGreaterThan(0);
    expect(startParams.joinTimeoutMs).toBeLessThanOrEqual(5_000);
    expect(startRequest.timeoutMs).toBeGreaterThan(0);
    expect(startRequest.timeoutMs).toBeLessThanOrEqual(5_000);
  });

  it.each(["stopByUrl", "setup"] as const)(
    "bounds node %s by the remaining probe deadline",
    async (stalledAction) => {
      const setupCalls: Array<Record<string, unknown>> = [];
      const invoke = vi.fn(async (request: Record<string, unknown>) => {
        const requestParams = request.params as Record<string, unknown> | undefined;
        if (requestParams?.action === stalledAction) {
          setupCalls.push(request);
          return await new Promise<never>(() => {});
        }
        return { payload: { ok: true } };
      });
      const runtime = {
        nodes: {
          list: vi.fn(async () => ({
            nodes: [
              {
                nodeId: "meet-node",
                connected: true,
                commands: ["googlemeet.chrome", "browser.proxy"],
              },
            ],
          })),
          invoke,
        },
      } as unknown as PluginRuntime;
      const deadline = Date.now() + 30;
      const attempt = launchChromeMeetOnNode({
        runtime,
        config: {
          ...resolveGoogleMeetConfig({}),
          chrome: { ...resolveGoogleMeetConfig({}).chrome, joinTimeoutMs: 30_000 },
        },
        fullConfig: {},
        meetingSessionId: "deadline-setup-session",
        mode: "agent",
        url: "https://meet.google.com/abc-defg-hij",
        logger,
        deadline,
      });
      const outcome = await Promise.race([
        attempt.then(
          () => "completed",
          (error: unknown) => String(error),
        ),
        new Promise<string>((resolve) =>
          setTimeout(() => resolve("watchdog: node setup outlived deadline"), 100),
        ),
      ]);

      expect(outcome).toContain("Meeting browser recovery timed out.");
      expect(setupCalls).toHaveLength(1);
      expect(setupCalls[0]?.timeoutMs).toBeGreaterThan(0);
      expect(setupCalls[0]?.timeoutMs).toBeLessThanOrEqual(30);
    },
  );
});
