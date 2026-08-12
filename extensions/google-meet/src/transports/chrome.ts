// Google Meet plugin module implements chrome behavior.
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createMeetingRealtimeEngineBindings,
  createNodeMeetingRealtimeAudioTransport,
  leaveMeetingWithBrowser,
  openMeetingWithBrowser,
  readMeetingTranscriptWithBrowser,
  recoverMeetingBrowserTab,
  resolveLocalMeetingBrowserRequest,
  MeetingPlatformAdapter,
  startMeetingAgentRealtimeEngine,
  startMeetingRealtimeEngine,
  type MeetingBrowserRequestCaller,
  type MeetingRealtimeAudioEngineHandle,
} from "openclaw/plugin-sdk/meeting-runtime";
import {
  remainingMeetingBrowserDeadlineMs,
  resolveLocalMeetingBrowserRequestForProbe,
  waitForMeetingBrowserDeadline,
} from "openclaw/plugin-sdk/meeting-runtime-probes";
import { addTimerTimeoutGraceMs } from "openclaw/plugin-sdk/number-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import type { RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import type { GoogleMeetConfig, GoogleMeetMode } from "../config.js";
import { shouldCaptureGoogleMeetCaptions } from "./caption-capture.js";
import {
  callBrowserProxyOnNode,
  parseNodeStartResult,
  resolveChromeNode,
  type BrowserTab,
} from "./chrome-browser-proxy.js";
import type { MeetingAudioBackend } from "./chrome-local-launch.js";
import { GOOGLE_MEET_PLATFORM_ADAPTER } from "./google-meet-platform-adapter.js";
import { GOOGLE_MEET_NODE_COMMAND } from "./google-meet-platform-constants.js";
import type {
  GoogleMeetBrowserTab,
  GoogleMeetChromeHealth,
  GoogleMeetTranscriptSnapshot,
} from "./types.js";

type ChromeNodeRealtimeAudioBridgeHandle = MeetingRealtimeAudioEngineHandle & {
  type: "node-command-pair";
  nodeId: string;
  bridgeId: string;
};

export { assertGoogleMeetAudioAvailable, launchChromeMeet } from "./chrome-local-launch.js";

export async function leaveChromeMeet(params: {
  runtime: PluginRuntime;
  config: GoogleMeetConfig;
  meetingSessionId: string;
  meetingUrl: string;
  tab: GoogleMeetBrowserTab;
}): Promise<{ left: boolean; note: string }> {
  return await leaveMeetingWithBrowser({
    adapter: GOOGLE_MEET_PLATFORM_ADAPTER,
    callBrowser: await resolveLocalMeetingBrowserRequest(params.runtime),
    launch: params.config.chrome.launch,
    meetingSessionId: params.meetingSessionId,
    meetingUrl: params.meetingUrl,
    tab: params.tab,
    timeoutMs: params.config.chrome.joinTimeoutMs,
  });
}

export async function readChromeMeetTranscript(params: {
  runtime: PluginRuntime;
  config: GoogleMeetConfig;
  finalize?: boolean;
  meetingUrl: string;
  meetingSessionId: string;
  tab: GoogleMeetBrowserTab;
}): Promise<GoogleMeetTranscriptSnapshot> {
  return await readMeetingTranscriptWithBrowser({
    adapter: GOOGLE_MEET_PLATFORM_ADAPTER,
    callBrowser: await resolveLocalMeetingBrowserRequest(params.runtime),
    finalize: params.finalize === true,
    meetingUrl: params.meetingUrl,
    meetingSessionId: params.meetingSessionId,
    tab: params.tab,
    timeoutMs: Math.min(Math.max(1_000, params.config.chrome.joinTimeoutMs), 10_000),
  });
}

export async function readChromeMeetTranscriptOnNode(params: {
  runtime: PluginRuntime;
  nodeId?: string;
  config: GoogleMeetConfig;
  finalize?: boolean;
  meetingUrl: string;
  meetingSessionId: string;
  tab: GoogleMeetBrowserTab;
}): Promise<GoogleMeetTranscriptSnapshot> {
  const nodeId =
    params.nodeId ??
    (await resolveChromeNode({
      runtime: params.runtime,
      requestedNode: params.config.chromeNode.node,
    }));
  const timeoutMs = Math.min(Math.max(1_000, params.config.chrome.joinTimeoutMs), 10_000);
  return await readMeetingTranscriptWithBrowser({
    adapter: GOOGLE_MEET_PLATFORM_ADAPTER,
    callBrowser: async (request) =>
      await callBrowserProxyOnNode({
        runtime: params.runtime,
        nodeId,
        method: request.method,
        path: request.path,
        body: request.body,
        timeoutMs: request.timeoutMs,
      }),
    finalize: params.finalize === true,
    meetingUrl: params.meetingUrl,
    meetingSessionId: params.meetingSessionId,
    tab: params.tab,
    timeoutMs,
  });
}

export async function leaveChromeMeetOnNode(params: {
  runtime: PluginRuntime;
  nodeId?: string;
  config: GoogleMeetConfig;
  meetingSessionId: string;
  meetingUrl: string;
  tab: GoogleMeetBrowserTab;
}): Promise<{ left: boolean; note: string }> {
  const nodeId =
    params.nodeId ??
    (await resolveChromeNode({
      runtime: params.runtime,
      requestedNode: params.config.chromeNode.node,
    }));
  return await leaveMeetingWithBrowser({
    adapter: GOOGLE_MEET_PLATFORM_ADAPTER,
    callBrowser: async (request) =>
      await callBrowserProxyOnNode({
        runtime: params.runtime,
        nodeId,
        method: request.method,
        path: request.path,
        body: request.body,
        timeoutMs: request.timeoutMs,
      }),
    launch: params.config.chrome.launch,
    meetingSessionId: params.meetingSessionId,
    meetingUrl: params.meetingUrl,
    tab: params.tab,
    timeoutMs: params.config.chrome.joinTimeoutMs,
  });
}

async function openMeetWithBrowserProxy(params: {
  runtime: PluginRuntime;
  nodeId: string;
  config: GoogleMeetConfig;
  captureCaptions: boolean;
  mode: GoogleMeetMode;
  meetingSessionId: string;
  url: string;
  deadline?: number;
}): Promise<{ launched: boolean; browser?: GoogleMeetChromeHealth; tab?: GoogleMeetBrowserTab }> {
  const callBrowser: MeetingBrowserRequestCaller = async (request) =>
    await callBrowserProxyOnNode({
      runtime: params.runtime,
      nodeId: params.nodeId,
      method: request.method,
      path: request.path,
      body: request.body,
      timeoutMs: request.timeoutMs,
    });
  if (!params.config.chrome.launch) {
    const recovered = await waitForMeetingBrowserDeadline(
      async () =>
        await recoverMeetingBrowserTab({
          adapter: GOOGLE_MEET_PLATFORM_ADAPTER,
          allowSessionAdoption: true,
          autoJoin: params.config.chrome.autoJoin,
          callBrowser,
          captureCaptions: params.captureCaptions,
          config: params.config.chrome,
          locationLabel: "on the selected Chrome node",
          meetingSessionId: params.meetingSessionId,
          mode: params.mode,
          requestedMeetingUrl: params.url,
          timeoutMs: remainingMeetingBrowserDeadlineMs(params.deadline),
          trackedMeetingUrl: params.url,
          trackedTargetId: undefined,
        }),
      params.deadline,
    );
    return {
      launched: false,
      browser: recovered.browser,
      tab: recovered.targetId ? { targetId: recovered.targetId, openedByPlugin: false } : undefined,
    };
  }
  return await openMeetingWithBrowser({
    adapter: GOOGLE_MEET_PLATFORM_ADAPTER,
    callBrowser,
    config: params.config.chrome,
    deadline: params.deadline,
    session: {
      captureCaptions: params.captureCaptions,
      mode: params.mode,
      meetingSessionId: params.meetingSessionId,
      url: params.url,
    },
  });
}

export async function recoverCurrentMeetTab(params: {
  runtime: PluginRuntime;
  config: GoogleMeetConfig;
  fullConfig?: OpenClawConfig;
  mode?: GoogleMeetMode;
  readOnly?: boolean;
  deadline?: number;
  timeoutMs?: number;
  trackedMeetingUrl?: string;
  trackedTargetId?: string;
  url?: string;
}): Promise<{
  transport: "chrome";
  nodeId?: undefined;
  found: boolean;
  targetId?: string;
  tab?: BrowserTab;
  browser?: GoogleMeetChromeHealth;
  message: string;
}> {
  const deadline =
    params.deadline ??
    (params.timeoutMs === undefined ? undefined : Date.now() + Math.max(1, params.timeoutMs));
  return {
    transport: "chrome",
    ...(await recoverMeetingBrowserTab({
      adapter: GOOGLE_MEET_PLATFORM_ADAPTER,
      callBrowser: await waitForMeetingBrowserDeadline(
        async () => await resolveLocalMeetingBrowserRequestForProbe(params.runtime, deadline),
        deadline,
      ),
      captureCaptions: shouldCaptureGoogleMeetCaptions(params.mode ?? "bidi", params.fullConfig),
      config: params.config.chrome,
      locationLabel: "in local Chrome",
      mode: params.mode ?? "bidi",
      readOnly: params.readOnly,
      requestedMeetingUrl: params.url,
      timeoutMs: remainingMeetingBrowserDeadlineMs(deadline) ?? params.timeoutMs,
      trackedMeetingUrl: params.trackedMeetingUrl,
      trackedTargetId: params.trackedTargetId,
    })),
  };
}

export async function recoverCurrentMeetTabOnNode(params: {
  runtime: PluginRuntime;
  config: GoogleMeetConfig;
  fullConfig?: OpenClawConfig;
  mode?: GoogleMeetMode;
  readOnly?: boolean;
  deadline?: number;
  timeoutMs?: number;
  trackedMeetingUrl?: string;
  trackedTargetId?: string;
  url?: string;
}): Promise<{
  transport: "chrome-node";
  nodeId: string;
  found: boolean;
  targetId?: string;
  tab?: BrowserTab;
  browser?: GoogleMeetChromeHealth;
  message: string;
}> {
  const deadline =
    params.deadline ??
    (params.timeoutMs === undefined ? undefined : Date.now() + Math.max(1, params.timeoutMs));
  const nodeId = await resolveChromeNode({
    runtime: params.runtime,
    requestedNode: params.config.chromeNode.node,
    deadline,
  });
  return {
    transport: "chrome-node",
    nodeId,
    ...(await recoverMeetingBrowserTab({
      adapter: GOOGLE_MEET_PLATFORM_ADAPTER,
      callBrowser: async (request) =>
        await callBrowserProxyOnNode({
          runtime: params.runtime,
          nodeId,
          method: request.method,
          path: request.path,
          body: request.body,
          timeoutMs: request.timeoutMs,
        }),
      captureCaptions: shouldCaptureGoogleMeetCaptions(params.mode ?? "bidi", params.fullConfig),
      config: params.config.chrome,
      locationLabel: "on the selected Chrome node",
      mode: params.mode ?? "bidi",
      readOnly: params.readOnly,
      requestedMeetingUrl: params.url,
      timeoutMs: remainingMeetingBrowserDeadlineMs(deadline) ?? params.timeoutMs,
      trackedMeetingUrl: params.trackedMeetingUrl,
      trackedTargetId: params.trackedTargetId,
    })),
  };
}

export async function launchChromeMeetOnNode(params: {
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
  nodeId: string;
  launched: boolean;
  audioBackend?: MeetingAudioBackend;
  audioBridge?:
    | { type: "external-command" }
    | ({ type: "node-command-pair" } & ChromeNodeRealtimeAudioBridgeHandle);
  browser?: GoogleMeetChromeHealth;
  tab?: GoogleMeetBrowserTab;
}> {
  const nodeId = await resolveChromeNode({
    runtime: params.runtime,
    requestedNode: params.config.chromeNode.node,
    deadline: params.deadline,
  });
  try {
    await waitForMeetingBrowserDeadline(
      async () =>
        await params.runtime.nodes.invoke({
          nodeId,
          command: GOOGLE_MEET_NODE_COMMAND,
          params: {
            action: "stopByUrl",
            url: params.url,
            mode: params.mode,
          },
          timeoutMs: Math.min(5_000, remainingMeetingBrowserDeadlineMs(params.deadline) ?? 5_000),
        }),
      params.deadline,
    );
  } catch (error) {
    remainingMeetingBrowserDeadlineMs(params.deadline);
    params.logger.debug?.(
      `[google-meet] node bridge cleanup before join ignored: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const setupTimeoutMs = MeetingPlatformAdapter.isTalkBackMode(params.mode)
    ? Math.min(12_000, remainingMeetingBrowserDeadlineMs(params.deadline) ?? 12_000)
    : undefined;
  const setup =
    setupTimeoutMs === undefined
      ? undefined
      : parseNodeStartResult(
          await waitForMeetingBrowserDeadline(
            async () =>
              await params.runtime.nodes.invoke({
                nodeId,
                command: GOOGLE_MEET_NODE_COMMAND,
                params: {
                  action: "setup",
                  audioBackend: params.config.chrome.audioBackend,
                  audioFormat: params.config.chrome.audioFormat,
                  audioBufferBytes: params.config.chrome.audioBufferBytes,
                  ...(params.config.chrome.audioInputCommandOverride
                    ? { audioInputCommand: params.config.chrome.audioInputCommandOverride }
                    : {}),
                  ...(params.config.chrome.audioOutputCommandOverride
                    ? { audioOutputCommand: params.config.chrome.audioOutputCommandOverride }
                    : {}),
                },
                timeoutMs: setupTimeoutMs,
              }),
            params.deadline,
          ),
        );
  const browserControl = await openMeetWithBrowserProxy({
    runtime: params.runtime,
    nodeId,
    config: params.config,
    captureCaptions: shouldCaptureGoogleMeetCaptions(params.mode, params.fullConfig),
    mode: params.mode,
    meetingSessionId: params.meetingSessionId,
    url: params.url,
    deadline: params.deadline,
  });
  remainingMeetingBrowserDeadlineMs(params.deadline);
  // launch:false explicitly delegates call state to an already-open session.
  // Browser-managed joins require explicit unmuted health before node audio starts.
  if (
    MeetingPlatformAdapter.isTalkBackMode(params.mode) &&
    !MeetingPlatformAdapter.isRealtimeRouteReady(params.mode, browserControl.browser)
  ) {
    return {
      nodeId,
      launched: browserControl.launched,
      audioBackend: setup?.audioBackend,
      browser: browserControl.browser,
      tab: browserControl.tab,
    };
  }
  const remainingStartTimeoutMs = remainingMeetingBrowserDeadlineMs(params.deadline);
  const startJoinTimeoutMs = remainingStartTimeoutMs ?? params.config.chrome.joinTimeoutMs;
  const startInvokeTimeoutMs =
    params.deadline === undefined
      ? (addTimerTimeoutGraceMs(startJoinTimeoutMs) ?? 1)
      : startJoinTimeoutMs;
  const raw = await waitForMeetingBrowserDeadline(
    async () =>
      await params.runtime.nodes.invoke({
        nodeId,
        command: GOOGLE_MEET_NODE_COMMAND,
        params: {
          action: "start",
          url: params.url,
          mode: params.mode,
          launch: false,
          browserProfile: params.config.chrome.browserProfile,
          joinTimeoutMs: startJoinTimeoutMs,
          audioBackend: params.config.chrome.audioBackend,
          audioFormat: params.config.chrome.audioFormat,
          audioBufferBytes: params.config.chrome.audioBufferBytes,
          ...(params.config.chrome.audioInputCommandOverride
            ? { audioInputCommand: params.config.chrome.audioInputCommandOverride }
            : {}),
          ...(params.config.chrome.audioOutputCommandOverride
            ? { audioOutputCommand: params.config.chrome.audioOutputCommandOverride }
            : {}),
          audioBridgeCommand: params.config.chrome.audioBridgeCommand,
          audioBridgeHealthCommand: params.config.chrome.audioBridgeHealthCommand,
        },
        timeoutMs: startInvokeTimeoutMs,
      }),
    params.deadline,
  );
  remainingMeetingBrowserDeadlineMs(params.deadline);
  const result = parseNodeStartResult(raw);
  if (result.audioBridge?.type === "node-command-pair") {
    if (!result.bridgeId) {
      throw new Error("Google Meet node did not return an audio bridge id.");
    }
    const transport = createNodeMeetingRealtimeAudioTransport({
      runtime: params.runtime,
      nodeId,
      bridgeId: result.bridgeId,
      audioFormat: params.config.chrome.audioFormat,
      logger: params.logger,
      commandName: GOOGLE_MEET_NODE_COMMAND,
      logScope: GOOGLE_MEET_PLATFORM_ADAPTER.logScope,
      logPrefix: params.mode === "agent" ? "node agent" : "node",
    });
    Reflect.set(
      transport,
      Symbol.for("openclaw.internal.meeting-node-output-generation.v1"),
      result.audioBridge.outputGeneration === true,
    );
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
            logPrefix: "node",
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
            logPrefix: "node",
            talkSessionId: `google-meet:${params.meetingSessionId}:${result.bridgeId}:node-realtime`,
            talkContext: { nodeId, bridgeId: result.bridgeId },
            transport,
            logger: params.logger,
          });
    const bridge: ChromeNodeRealtimeAudioBridgeHandle = {
      type: "node-command-pair",
      nodeId,
      bridgeId: result.bridgeId,
      ...engine,
    };
    return {
      nodeId,
      launched: browserControl.launched || result.launched === true,
      audioBackend: result.audioBackend ?? setup?.audioBackend,
      audioBridge: bridge,
      browser: browserControl.browser ?? result.browser,
      tab: browserControl.tab,
    };
  }
  if (result.audioBridge?.type === "external-command") {
    return {
      nodeId,
      launched: browserControl.launched || result.launched === true,
      audioBackend: result.audioBackend ?? setup?.audioBackend,
      audioBridge: { type: "external-command" },
      browser: browserControl.browser ?? result.browser,
      tab: browserControl.tab,
    };
  }
  return {
    nodeId,
    launched: browserControl.launched || result.launched === true,
    audioBackend: result.audioBackend ?? setup?.audioBackend,
    browser: browserControl.browser ?? result.browser,
    tab: browserControl.tab,
  };
}
