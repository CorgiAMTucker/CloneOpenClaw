import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginRuntime, RuntimeLogger } from "../plugins/runtime/types.js";
import type { createMeetingRealtimeEngineBindings } from "./agent-consult.js";
import type { startMeetingAgentRealtimeEngine } from "./realtime-agent-engine.js";
import type { MeetingRealtimeEngineConfig, startMeetingRealtimeEngine } from "./realtime-engine.js";
import type { createLocalMeetingRealtimeAudioTransport } from "./realtime-local-audio-transport.js";
import type { createNodeMeetingRealtimeAudioTransport } from "./realtime-node-audio-transport.js";

const browserMocks = vi.hoisted(() => ({
  callNode: vi.fn(),
  leave: vi.fn(),
  open: vi.fn(),
  recover: vi.fn(),
  resolveLocal: vi.fn(),
  resolveNode: vi.fn(),
}));

vi.mock("./browser-node.js", () => ({
  callMeetingBrowserProxyOnNode: browserMocks.callNode,
  resolveMeetingBrowserNode: browserMocks.resolveNode,
  resolveMeetingBrowserNodeForProbe: browserMocks.resolveNode,
}));
vi.mock("./browser-controller.js", () => ({
  openMeetingWithBrowser: browserMocks.open,
  recoverMeetingBrowserTab: browserMocks.recover,
}));
vi.mock("./browser-request.js", () => ({
  resolveLocalMeetingBrowserRequest: browserMocks.resolveLocal,
  resolveLocalMeetingBrowserRequestForProbe: browserMocks.resolveLocal,
}));
vi.mock("./browser-session-control.js", () => ({
  leaveMeetingWithBrowser: browserMocks.leave,
  readMeetingTranscriptWithBrowser: vi.fn(),
}));

import {
  createMeetingChromeTransport,
  createMeetingChromeTransportForProbe,
} from "./chrome-transport.js";
import type {
  MeetingPlatformAdapter,
  MeetingPlatformRuntimeMetadata,
} from "./platform-adapter-contract.js";
import type { MeetingBrowserHealth, MeetingTranscriptSnapshot } from "./session-types.js";

type TestMode = "agent" | "transcribe";
type TestConfig = MeetingRealtimeEngineConfig & {
  chrome: MeetingRealtimeEngineConfig["chrome"] & {
    audioBackend: "auto";
    audioBufferBytes: number;
    audioInputCommand: string[];
    audioOutputCommand: string[];
    autoJoin: boolean;
    bargeInCooldownMs: number;
    bargeInPeakThreshold: number;
    bargeInRmsThreshold: number;
    guestName: string;
    joinTimeoutMs: number;
    launch: boolean;
    reuseExistingTab: boolean;
    waitForInCallMs: number;
  };
  chromeNode: { node?: string };
  realtime: MeetingRealtimeEngineConfig["realtime"] & {
    toolPolicy: "none";
  };
};

const config = {
  chrome: {
    audioBackend: "auto",
    audioBufferBytes: 4_096,
    audioFormat: "pcm16-24khz",
    audioInputCommand: [],
    audioOutputCommand: [],
    autoJoin: true,
    bargeInCooldownMs: 0,
    bargeInPeakThreshold: 0,
    bargeInRmsThreshold: 0,
    guestName: "OpenClaw",
    joinTimeoutMs: 1_000,
    launch: true,
    reuseExistingTab: true,
    waitForInCallMs: 1_000,
  },
  chromeNode: {},
  realtime: {
    providers: {},
    strategy: "agent",
    toolPolicy: "none",
  },
} satisfies TestConfig;

const platform = {
  id: "test-meetings",
  displayName: "Test meetings",
  browserLabel: "Test meeting",
  logScope: "[test-meetings]",
  agentConsult: {
    surface: "a private test meeting",
    userLabel: "Participant",
    assistantLabel: "Agent",
    questionSourceLabel: "participant",
    workingResponseLabel: "participant",
    extraSystemPrompt: "Test",
  },
  session: {
    idPrefix: "test_meeting",
    participantIdentity: () => "Test participant",
  },
  nodeCommandName: "testmeetings.chrome",
  nodeConfigPath: "plugins.entries.test-meetings.config.chromeNode.node",
} as unknown as MeetingPlatformAdapter<
  { meetingSessionId: string; mode: TestMode; url: string },
  TestMode,
  MeetingBrowserHealth,
  MeetingTranscriptSnapshot
> &
  MeetingPlatformRuntimeMetadata;

const logger: RuntimeLogger = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
};

const cases = [
  { name: "Teams", preserveTrackedBrowserOnEngineFailure: false, expectedLeaves: 1 },
  { name: "Zoom", preserveTrackedBrowserOnEngineFailure: true, expectedLeaves: 0 },
] as const;

describe("meeting Chrome transport public contract", () => {
  it("keeps the probe deadline private", () => {
    type TestTransport = ReturnType<
      typeof createMeetingChromeTransport<
        TestConfig,
        TestMode,
        MeetingBrowserHealth,
        MeetingTranscriptSnapshot
      >
    >;
    type RecoveryOptions = Parameters<TestTransport["recoverCurrentTab"]>[0];
    type LaunchOptions = Parameters<TestTransport["launchInChrome"]>[0];
    type ProbeTransport = ReturnType<
      typeof createMeetingChromeTransportForProbe<
        TestConfig,
        TestMode,
        MeetingBrowserHealth,
        MeetingTranscriptSnapshot
      >
    >;
    type ProbeRecoveryOptions = Parameters<ProbeTransport["recoverCurrentTab"]>[0];

    expectTypeOf<Extract<keyof RecoveryOptions, "deadline">>().toEqualTypeOf<never>();
    expectTypeOf<Extract<keyof LaunchOptions, "deadline">>().toEqualTypeOf<never>();
    expectTypeOf<RecoveryOptions["timeoutMs"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<ProbeRecoveryOptions["deadline"]>().toEqualTypeOf<number | undefined>();
  });
});

describe("meeting Chrome-node probe deadlines", () => {
  it.each(["stopByUrl", "setup", "start"] as const)(
    "bounds a never-settling node %s RPC by the private probe deadline",
    async (stalledAction) => {
      vi.clearAllMocks();
      browserMocks.resolveNode.mockResolvedValue("node-1");
      browserMocks.open.mockResolvedValue({
        launched: true,
        browser: { inCall: true },
        tab: { targetId: "tracked-tab", openedByPlugin: false },
      });
      browserMocks.leave.mockResolvedValue({ left: true, note: "Left meeting." });
      const invoke = vi.fn(async (request: Parameters<PluginRuntime["nodes"]["invoke"]>[0]) => {
        const action =
          request.params && typeof request.params === "object"
            ? (request.params as { action?: string }).action
            : undefined;
        if (action === stalledAction) {
          return await new Promise<never>(() => {});
        }
        if (action === "setup") {
          return { payload: { audioBackend: "auto" } };
        }
        return { payload: { ok: true } };
      });
      const transport = createMeetingChromeTransportForProbe<
        TestConfig,
        TestMode,
        MeetingBrowserHealth,
        MeetingTranscriptSnapshot
      >({
        browserNodeAdapter: platform,
        isRealtimeRouteReady: () => true,
        isTalkBackMode: () => true,
        meetingLabel: "Test meeting",
        nodeCommandName: platform.nodeCommandName,
        platform,
        preserveTrackedBrowserOnEngineFailure: false,
        runtime: {
          createBindings: vi.fn() as unknown as typeof createMeetingRealtimeEngineBindings,
          createLocalAudioTransport:
            vi.fn() as unknown as typeof createLocalMeetingRealtimeAudioTransport,
          createNodeAudioTransport:
            vi.fn() as unknown as typeof createNodeMeetingRealtimeAudioTransport,
          startAgentRealtimeEngine: vi.fn() as unknown as typeof startMeetingAgentRealtimeEngine,
          startRealtimeEngine: vi.fn() as unknown as typeof startMeetingRealtimeEngine,
        },
      });
      const deadline = Date.now() + 30;
      const attempt = transport.launchOnNode({
        config,
        deadline,
        fullConfig: { transcripts: { enabled: false } } as OpenClawConfig,
        logger,
        meetingSessionId: "deadline-node-session",
        mode: "agent",
        runtime: { nodes: { invoke } } as unknown as PluginRuntime,
        url: "https://example.test/meeting",
      });
      const outcome = await Promise.race([
        attempt.then(
          () => "completed",
          (error: unknown) => String(error),
        ),
        new Promise<string>((resolve) =>
          setTimeout(() => resolve("watchdog: node RPC outlived deadline"), 100),
        ),
      ]);

      expect(outcome).toContain("Meeting browser recovery timed out.");
      const stalledCall = invoke.mock.calls.find(
        ([request]) =>
          request.params &&
          typeof request.params === "object" &&
          (request.params as { action?: string }).action === stalledAction,
      )?.[0];
      expect(stalledCall?.timeoutMs).toBeGreaterThan(0);
      expect(stalledCall?.timeoutMs).toBeLessThanOrEqual(30);
    },
  );
});

describe.each(cases)("$name Chrome transport parity", (testCase) => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    browserMocks.resolveLocal.mockResolvedValue(vi.fn());
    browserMocks.resolveNode.mockResolvedValue("node-1");
    browserMocks.open.mockResolvedValue({
      launched: true,
      browser: { inCall: true },
      tab: { targetId: "tracked-tab", openedByPlugin: false },
    });
    browserMocks.recover.mockResolvedValue({ found: false, message: "No meeting tab found." });
    browserMocks.leave.mockResolvedValue({ left: true, note: "Left meeting." });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("bounds launch-disabled discovery with the private probe deadline", async () => {
    browserMocks.recover.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 50);
      });
      return { found: false, message: "No meeting tab found." };
    });
    const transport = createMeetingChromeTransportForProbe<
      TestConfig,
      TestMode,
      MeetingBrowserHealth,
      MeetingTranscriptSnapshot
    >({
      browserNodeAdapter: platform,
      isRealtimeRouteReady: () => false,
      isTalkBackMode: () => false,
      meetingLabel: `${testCase.name} meeting`,
      nodeCommandName: platform.nodeCommandName,
      platform,
      preserveTrackedBrowserOnEngineFailure: testCase.preserveTrackedBrowserOnEngineFailure,
      runtime: {
        createBindings: vi.fn() as unknown as typeof createMeetingRealtimeEngineBindings,
        createLocalAudioTransport:
          vi.fn() as unknown as typeof createLocalMeetingRealtimeAudioTransport,
        createNodeAudioTransport:
          vi.fn() as unknown as typeof createNodeMeetingRealtimeAudioTransport,
        startAgentRealtimeEngine: vi.fn() as unknown as typeof startMeetingAgentRealtimeEngine,
        startRealtimeEngine: vi.fn() as unknown as typeof startMeetingRealtimeEngine,
      },
    });

    await expect(
      transport.launchInChrome({
        config: { ...config, chrome: { ...config.chrome, launch: false } },
        deadline: Date.now() + 10,
        fullConfig: { transcripts: { enabled: false } } as OpenClawConfig,
        logger,
        meetingSessionId: "deadline-session",
        mode: "transcribe",
        runtime: {} as PluginRuntime,
        url: "https://example.test/meeting",
      }),
    ).rejects.toThrow("Meeting browser recovery timed out.");
  });

  it("prefers the absolute probe deadline over a relative recovery timeout", async () => {
    const transport = createMeetingChromeTransportForProbe<
      TestConfig,
      TestMode,
      MeetingBrowserHealth,
      MeetingTranscriptSnapshot
    >({
      browserNodeAdapter: platform,
      isRealtimeRouteReady: () => false,
      isTalkBackMode: () => false,
      meetingLabel: `${testCase.name} meeting`,
      nodeCommandName: platform.nodeCommandName,
      platform,
      preserveTrackedBrowserOnEngineFailure: testCase.preserveTrackedBrowserOnEngineFailure,
      runtime: {
        createBindings: vi.fn() as unknown as typeof createMeetingRealtimeEngineBindings,
        createLocalAudioTransport:
          vi.fn() as unknown as typeof createLocalMeetingRealtimeAudioTransport,
        createNodeAudioTransport:
          vi.fn() as unknown as typeof createNodeMeetingRealtimeAudioTransport,
        startAgentRealtimeEngine: vi.fn() as unknown as typeof startMeetingAgentRealtimeEngine,
        startRealtimeEngine: vi.fn() as unknown as typeof startMeetingRealtimeEngine,
      },
    });
    const deadline = Date.now() + 100;

    await transport.recoverCurrentTab({
      config: { ...config, chrome: { ...config.chrome, launch: false } },
      deadline,
      fullConfig: { transcripts: { enabled: false } } as OpenClawConfig,
      mode: "transcribe",
      runtime: {} as PluginRuntime,
      timeoutMs: 10_000,
      transport: "chrome",
      url: "https://example.test/meeting",
    });

    expect(browserMocks.recover).toHaveBeenCalledWith(
      expect.objectContaining({
        timeoutMs: expect.any(Number),
      }),
    );
    const recoveryTimeoutMs = browserMocks.recover.mock.calls.at(-1)?.[0]?.timeoutMs;
    expect(recoveryTimeoutMs).toBeLessThanOrEqual(100);
  });

  it("forwards the private probe deadline to launch-enabled browser control", async () => {
    const transport = createMeetingChromeTransportForProbe<
      TestConfig,
      TestMode,
      MeetingBrowserHealth,
      MeetingTranscriptSnapshot
    >({
      browserNodeAdapter: platform,
      isRealtimeRouteReady: () => false,
      isTalkBackMode: () => false,
      meetingLabel: `${testCase.name} meeting`,
      nodeCommandName: platform.nodeCommandName,
      platform,
      preserveTrackedBrowserOnEngineFailure: testCase.preserveTrackedBrowserOnEngineFailure,
      runtime: {
        createBindings: vi.fn() as unknown as typeof createMeetingRealtimeEngineBindings,
        createLocalAudioTransport:
          vi.fn() as unknown as typeof createLocalMeetingRealtimeAudioTransport,
        createNodeAudioTransport:
          vi.fn() as unknown as typeof createNodeMeetingRealtimeAudioTransport,
        startAgentRealtimeEngine: vi.fn() as unknown as typeof startMeetingAgentRealtimeEngine,
        startRealtimeEngine: vi.fn() as unknown as typeof startMeetingRealtimeEngine,
      },
    });
    const deadline = Date.now() + 1_000;

    await transport.launchInChrome({
      config,
      deadline,
      fullConfig: { transcripts: { enabled: false } } as OpenClawConfig,
      logger,
      meetingSessionId: "deadline-session",
      mode: "transcribe",
      runtime: {} as PluginRuntime,
      url: "https://example.test/meeting",
    });

    expect(browserMocks.open).toHaveBeenCalledWith(expect.objectContaining({ deadline }));
  });

  it("preserves the platform rollback ownership rule for tracked calls", async () => {
    const dispose = vi.fn(async () => {});
    const transport = createMeetingChromeTransport<
      TestConfig,
      TestMode,
      MeetingBrowserHealth,
      MeetingTranscriptSnapshot
    >({
      browserNodeAdapter: platform,
      isRealtimeRouteReady: () => true,
      isTalkBackMode: () => true,
      meetingLabel: `${testCase.name} meeting`,
      nodeCommandName: platform.nodeCommandName,
      platform,
      preserveTrackedBrowserOnEngineFailure: testCase.preserveTrackedBrowserOnEngineFailure,
      runtime: {
        createBindings: vi.fn(() => ({
          platform: { displayName: "Test", logScope: "[test]", sessionIdPrefix: "test" },
          consultAgent: vi.fn(),
          tools: [],
          handleToolCall: vi.fn(),
        })) as unknown as typeof createMeetingRealtimeEngineBindings,
        createLocalAudioTransport: vi.fn(() => ({
          clearOutput: vi.fn(),
          dispose,
          onFatal: vi.fn(),
          startInput: vi.fn(),
          stop: vi.fn(),
          writeOutput: vi.fn(),
        })) as unknown as typeof createLocalMeetingRealtimeAudioTransport,
        createNodeAudioTransport:
          vi.fn() as unknown as typeof createNodeMeetingRealtimeAudioTransport,
        startAgentRealtimeEngine: vi.fn(async () => {
          throw new Error("realtime startup failed");
        }) as unknown as typeof startMeetingAgentRealtimeEngine,
        startRealtimeEngine: vi.fn() as unknown as typeof startMeetingRealtimeEngine,
      },
    });
    const runtime = {
      system: {
        runCommandWithTimeout: vi.fn(async () => ({
          code: 0,
          stderr: "",
          stdout: "BlackHole 2ch",
        })),
      },
    } as unknown as PluginRuntime;

    await expect(
      transport.launchInChrome({
        config,
        fullConfig: { transcripts: { enabled: false } } as OpenClawConfig,
        logger,
        meetingSessionId: "session-1",
        mode: "agent",
        runtime,
        trackedTargetId: "tracked-tab",
        url: "https://example.test/meeting",
      }),
    ).rejects.toThrow("realtime startup failed");

    expect(dispose).toHaveBeenCalledOnce();
    expect(browserMocks.open).toHaveBeenCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({ captureCaptions: false, mode: "agent" }),
      }),
    );
    expect(browserMocks.leave).toHaveBeenCalledTimes(testCase.expectedLeaves);
  });

  it("enables output generations when the node host advertises support", async () => {
    const nodeAudioTransport = {
      clearOutput: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
      onFatal: vi.fn(),
      startInput: vi.fn(),
      stop: vi.fn(async () => {}),
      writeOutput: vi.fn(async () => {}),
    };
    const createNodeAudioTransport = vi.fn(() => nodeAudioTransport);
    const transport = createMeetingChromeTransport<
      TestConfig,
      TestMode,
      MeetingBrowserHealth,
      MeetingTranscriptSnapshot
    >({
      browserNodeAdapter: platform,
      isRealtimeRouteReady: () => true,
      isTalkBackMode: () => true,
      meetingLabel: `${testCase.name} meeting`,
      nodeCommandName: platform.nodeCommandName,
      platform,
      preserveTrackedBrowserOnEngineFailure: testCase.preserveTrackedBrowserOnEngineFailure,
      runtime: {
        createBindings: vi.fn(() => ({
          platform: { displayName: "Test", logScope: "[test]", sessionIdPrefix: "test" },
          consultAgent: vi.fn(),
          tools: [],
          handleToolCall: vi.fn(),
        })) as unknown as typeof createMeetingRealtimeEngineBindings,
        createLocalAudioTransport:
          vi.fn() as unknown as typeof createLocalMeetingRealtimeAudioTransport,
        createNodeAudioTransport:
          createNodeAudioTransport as unknown as typeof createNodeMeetingRealtimeAudioTransport,
        startAgentRealtimeEngine: vi.fn(async () => ({
          providerId: "openai",
          speak: vi.fn(),
          getHealth: vi.fn(),
          stop: vi.fn(async () => {}),
        })) as unknown as typeof startMeetingAgentRealtimeEngine,
        startRealtimeEngine: vi.fn() as unknown as typeof startMeetingRealtimeEngine,
      },
    });
    const runtime = {
      nodes: {
        invoke: vi.fn(async ({ params }: { params: { action: string } }) =>
          params.action === "start"
            ? {
                payload: {
                  audioBridge: { type: "node-command-pair", outputGeneration: true },
                  bridgeId: "bridge-1",
                  launched: true,
                },
              }
            : { payload: { ok: true } },
        ),
      },
    } as unknown as PluginRuntime;

    const result = await transport.launchOnNode({
      config,
      fullConfig: { transcripts: { enabled: false } } as OpenClawConfig,
      logger,
      meetingSessionId: "session-1",
      mode: "agent",
      runtime,
      url: "https://example.test/meeting",
    });

    expect(result.audioBridge?.type).toBe("node-command-pair");
    expect(runtime.nodes.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          action: "setup",
          audioBackend: "auto",
          audioBufferBytes: 4_096,
          audioFormat: "pcm16-24khz",
        }),
      }),
    );
    const startCall = vi
      .mocked(runtime.nodes.invoke)
      .mock.calls.find(([call]) => (call.params as { action?: string }).action === "start")?.[0];
    expect(startCall?.params).not.toHaveProperty("audioInputCommand");
    expect(startCall?.params).not.toHaveProperty("audioOutputCommand");
    expect(
      Reflect.get(
        nodeAudioTransport,
        Symbol.for("openclaw.internal.meeting-node-output-generation.v1"),
      ),
    ).toBe(true);
  });
});
