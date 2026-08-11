import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createMeetingRealtimeEngineBindings,
  createLocalMeetingRealtimeAudioTransport,
  openMeetingWithBrowser,
  recoverMeetingBrowserTab,
  MeetingPlatformAdapter,
  startMeetingAgentRealtimeEngine,
  startMeetingRealtimeEngine,
  type MeetingRealtimeAudioEngineHandle,
} from "openclaw/plugin-sdk/meeting-runtime";
import {
  remainingMeetingBrowserDeadlineMs,
  resolveLocalMeetingBrowserRequestForProbe,
  waitForMeetingBrowserDeadline,
} from "openclaw/plugin-sdk/meeting-runtime-probes";
import type { PluginRuntime, RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import type { GoogleMeetConfig, GoogleMeetMode } from "../config.js";
import { shouldCaptureGoogleMeetCaptions } from "./caption-capture.js";
import { GOOGLE_MEET_PLATFORM_ADAPTER } from "./google-meet-platform-adapter.js";
import type { GoogleMeetBrowserTab, GoogleMeetChromeHealth } from "./types.js";

type ChromeRealtimeAudioBridgeHandle = MeetingRealtimeAudioEngineHandle & {
  inputCommand: string[];
  outputCommand: string[];
};

export type MeetingAudioBackend = "blackhole-2ch" | "pipewire-pulse";

type MeetingAudioRuntime = {
  backend: MeetingAudioBackend;
  deviceLabel: string;
  inputCommand: string[];
  outputCommand: string[];
};

async function prepareGoogleMeetAudioRuntime(params: {
  runtime: PluginRuntime;
  config: GoogleMeetConfig;
  timeoutMs: number;
}): Promise<MeetingAudioRuntime> {
  const audio = MeetingPlatformAdapter.resolveAudioRuntimeForFormat({
    backend: params.config.chrome.audioBackend,
    bufferBytes: params.config.chrome.audioBufferBytes,
    format: params.config.chrome.audioFormat,
    inputCommand: params.config.chrome.audioInputCommandOverride,
    outputCommand: params.config.chrome.audioOutputCommandOverride,
  });
  await MeetingPlatformAdapter.ensureAudioBackend({
    backend: audio.backend,
    timeoutMs: params.timeoutMs,
    run: async (argv, timeoutMs) => {
      const result = await params.runtime.system.runCommandWithTimeout(argv, { timeoutMs });
      return { ...result, code: result.code ?? 1 };
    },
  });
  return audio;
}

export async function assertGoogleMeetAudioAvailable(params: {
  runtime: PluginRuntime;
  config: GoogleMeetConfig;
  timeoutMs: number;
}): Promise<void> {
  await prepareGoogleMeetAudioRuntime(params);
}

export async function launchChromeMeet(params: {
  runtime: PluginRuntime;
  config: GoogleMeetConfig;
  fullConfig: OpenClawConfig;
  meetingSessionId: string;
  requesterSessionKey?: string;
  mode: GoogleMeetMode;
  url: string;
  logger: RuntimeLogger;
  deadline?: number;
}): Promise<{
  launched: boolean;
  audioBackend?: MeetingAudioBackend;
  audioBridge?:
    | { type: "external-command" }
    | ({ type: "command-pair" } & ChromeRealtimeAudioBridgeHandle);
  browser?: GoogleMeetChromeHealth;
  tab?: GoogleMeetBrowserTab;
}> {
  let audio: MeetingAudioRuntime | undefined;
  const checkRealtimeAudioPrerequisites = async () => {
    if (!MeetingPlatformAdapter.isTalkBackMode(params.mode)) {
      return;
    }
    audio = await prepareGoogleMeetAudioRuntime({
      runtime: params.runtime,
      config: params.config,
      timeoutMs: Math.min(params.config.chrome.joinTimeoutMs, 10_000),
    });

    if (params.config.chrome.audioBridgeHealthCommand) {
      const health = await params.runtime.system.runCommandWithTimeout(
        params.config.chrome.audioBridgeHealthCommand,
        { timeoutMs: params.config.chrome.joinTimeoutMs },
      );
      if (health.code !== 0) {
        throw new Error(
          `Chrome audio bridge health check failed: ${health.stderr || health.stdout || health.code}`,
        );
      }
    }
  };

  const startRealtimeAudioBridge = async (): Promise<
    | { type: "external-command" }
    | ({ type: "command-pair" } & ChromeRealtimeAudioBridgeHandle)
    | undefined
  > => {
    if (!MeetingPlatformAdapter.isTalkBackMode(params.mode)) {
      return undefined;
    }
    if (params.config.chrome.audioBridgeCommand) {
      if (params.mode === "agent") {
        throw new Error(
          "Chrome agent mode requires chrome.audioInputCommand and chrome.audioOutputCommand so OpenClaw can run STT and regular TTS directly.",
        );
      }
      const bridge = await params.runtime.system.runCommandWithTimeout(
        params.config.chrome.audioBridgeCommand,
        { timeoutMs: params.config.chrome.joinTimeoutMs },
      );
      if (bridge.code !== 0) {
        throw new Error(
          `failed to start Chrome audio bridge: ${bridge.stderr || bridge.stdout || bridge.code}`,
        );
      }
      return { type: "external-command" };
    }
    if (!params.config.chrome.audioInputCommand || !params.config.chrome.audioOutputCommand) {
      throw new Error(
        "Chrome talk-back mode requires chrome.audioInputCommand and chrome.audioOutputCommand, or chrome.audioBridgeCommand for an external bridge.",
      );
    }
    if (!audio) {
      throw new Error("Google Meet audio backend was not prepared.");
    }
    const transport = createLocalMeetingRealtimeAudioTransport({
      inputCommand: audio.inputCommand,
      outputCommand: audio.outputCommand,
      audioFormat: params.config.chrome.audioFormat,
      bargeInInputCommand: params.config.chrome.bargeInInputCommand,
      bargeInRmsThreshold: params.config.chrome.bargeInRmsThreshold,
      bargeInPeakThreshold: params.config.chrome.bargeInPeakThreshold,
      bargeInCooldownMs: params.config.chrome.bargeInCooldownMs,
      logger: params.logger,
      logScope: GOOGLE_MEET_PLATFORM_ADAPTER.logScope,
    });
    const bindings = createMeetingRealtimeEngineBindings({
      platform: GOOGLE_MEET_PLATFORM_ADAPTER,
      ...params,
    });
    const engine =
      params.mode === "agent"
        ? await startMeetingAgentRealtimeEngine({
            config: params.config,
            fullConfig: params.fullConfig,
            runtime: params.runtime,
            platform: bindings.platform,
            meetingSessionId: params.meetingSessionId,
            requesterSessionKey: params.requesterSessionKey,
            transport,
            logger: params.logger,
            consultAgent: bindings.consultAgent,
          })
        : await startMeetingRealtimeEngine({
            config: {
              ...params.config,
              realtime: { ...params.config.realtime, strategy: "bidi" },
            },
            fullConfig: params.fullConfig,
            runtime: params.runtime,
            ...bindings,
            meetingSessionId: params.meetingSessionId,
            requesterSessionKey: params.requesterSessionKey,
            transport,
            logger: params.logger,
          });
    return {
      type: "command-pair",
      inputCommand: audio.inputCommand,
      outputCommand: audio.outputCommand,
      ...engine,
    };
  };

  await checkRealtimeAudioPrerequisites();
  remainingMeetingBrowserDeadlineMs(params.deadline);

  if (!params.config.chrome.launch) {
    const callBrowser = await waitForMeetingBrowserDeadline(
      async () => await resolveLocalMeetingBrowserRequestForProbe(params.runtime, params.deadline),
      params.deadline,
    );
    const recovered = await waitForMeetingBrowserDeadline(
      async () =>
        await recoverMeetingBrowserTab({
          adapter: GOOGLE_MEET_PLATFORM_ADAPTER,
          allowSessionAdoption: true,
          autoJoin: params.config.chrome.autoJoin,
          callBrowser,
          captureCaptions: shouldCaptureGoogleMeetCaptions(params.mode, params.fullConfig),
          config: params.config.chrome,
          locationLabel: "in local Chrome",
          meetingSessionId: params.meetingSessionId,
          mode: params.mode,
          requestedMeetingUrl: params.url,
          timeoutMs: remainingMeetingBrowserDeadlineMs(params.deadline),
          trackedMeetingUrl: params.url,
          trackedTargetId: undefined,
        }),
      params.deadline,
    );
    remainingMeetingBrowserDeadlineMs(params.deadline);
    const audioBridge = MeetingPlatformAdapter.isRealtimeRouteReady(params.mode, recovered.browser)
      ? await startRealtimeAudioBridge()
      : undefined;
    return {
      launched: false,
      audioBackend: audio?.backend,
      audioBridge,
      browser: recovered.browser,
      tab: recovered.targetId ? { targetId: recovered.targetId, openedByPlugin: false } : undefined,
    };
  }

  const callBrowser = await waitForMeetingBrowserDeadline(
    async () => await resolveLocalMeetingBrowserRequestForProbe(params.runtime, params.deadline),
    params.deadline,
  );
  const result = await openMeetingWithBrowser({
    adapter: GOOGLE_MEET_PLATFORM_ADAPTER,
    callBrowser,
    config: params.config.chrome,
    deadline: params.deadline,
    session: {
      captureCaptions: shouldCaptureGoogleMeetCaptions(params.mode, params.fullConfig),
      meetingSessionId: params.meetingSessionId,
      mode: params.mode,
      url: params.url,
    },
  });
  const shouldStartRealtimeBridge = MeetingPlatformAdapter.isRealtimeRouteReady(
    params.mode,
    result.browser,
  );
  const audioBridge = shouldStartRealtimeBridge ? await startRealtimeAudioBridge() : undefined;
  return { ...result, audioBackend: audio?.backend, audioBridge };
}
