import { addTimerTimeoutGraceMs } from "@openclaw/normalization-core/number-coercion";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginRuntime, RuntimeLogger } from "../plugins/runtime/types.js";
import { resolveTranscriptsConfig } from "../transcripts/config.js";
import {
  ensureMeetingAudioBackend,
  resolveMeetingAudioRuntimeForFormat,
  type MeetingAudioBackend,
  type MeetingAudioRuntime,
} from "./audio-backend.js";
import { openMeetingWithBrowser, recoverMeetingBrowserTab } from "./browser-controller.js";
import {
  remainingMeetingBrowserDeadlineMs,
  waitForMeetingBrowserDeadline,
} from "./browser-deadline.js";
import {
  callMeetingBrowserProxyOnNode,
  resolveMeetingBrowserNodeForProbe,
} from "./browser-node.js";
import {
  resolveLocalMeetingBrowserRequest,
  resolveLocalMeetingBrowserRequestForProbe,
} from "./browser-request.js";
import {
  leaveMeetingWithBrowser,
  readMeetingTranscriptWithBrowser,
} from "./browser-session-control.js";
import { parseMeetingChromeNodeResult } from "./chrome-node-result.js";
import type {
  MeetingChromeTransportConfig,
  MeetingChromeTransportOptions,
} from "./chrome-transport-types.js";
import type { MeetingBrowserRequestCaller } from "./platform-adapter-contract.js";
import type { MeetingRealtimeAudioEngineHandle } from "./realtime-engine.js";
import type {
  MeetingBrowserHealth,
  MeetingBrowserTab,
  MeetingTranscriptSnapshot,
} from "./session-types.js";

export type {
  MeetingChromeTransportConfig,
  MeetingChromeTransportOptions,
} from "./chrome-transport-types.js";

export function createMeetingChromeTransportForProbe<
  Config extends MeetingChromeTransportConfig,
  Mode extends string,
  Health extends MeetingBrowserHealth,
  Transcript extends MeetingTranscriptSnapshot,
>(options: MeetingChromeTransportOptions<Mode, Health, Transcript>) {
  type LocalAudioBridge = MeetingRealtimeAudioEngineHandle & {
    type: "command-pair";
  };

  type NodeAudioBridge = MeetingRealtimeAudioEngineHandle & {
    type: "node-command-pair";
    nodeId: string;
    bridgeId: string;
  };

  async function openOrRecoverMeeting(params: {
    callBrowser: MeetingBrowserRequestCaller;
    config: Config;
    fullConfig: OpenClawConfig;
    meetingSessionId: string;
    mode: Mode;
    trackedTargetId?: string;
    url: string;
    locationLabel: string;
    deadline?: number;
  }) {
    const captureCaptions =
      params.mode === "transcribe" ||
      resolveTranscriptsConfig(params.fullConfig.transcripts).enabled;
    if (params.config.chrome.launch) {
      return await openMeetingWithBrowser({
        adapter: options.platform,
        callBrowser: params.callBrowser,
        config: params.config.chrome,
        deadline: params.deadline,
        session: {
          captureCaptions,
          meetingSessionId: params.meetingSessionId,
          mode: params.mode,
          url: params.url,
        },
      });
    }
    const recovered = await waitForMeetingBrowserDeadline(
      async () =>
        await recoverMeetingBrowserTab({
          adapter: options.platform,
          allowSessionAdoption: true,
          autoJoin: params.config.chrome.autoJoin,
          callBrowser: params.callBrowser,
          captureCaptions,
          config: params.config.chrome,
          locationLabel: params.locationLabel,
          meetingSessionId: params.meetingSessionId,
          mode: params.mode,
          requestedMeetingUrl: params.url,
          timeoutMs: remainingMeetingBrowserDeadlineMs(params.deadline),
          trackedMeetingUrl: params.url,
          trackedTargetId: params.trackedTargetId,
        }),
      params.deadline,
    );
    return {
      launched: false,
      browser: recovered.browser,
      tab: recovered.targetId ? { targetId: recovered.targetId, openedByPlugin: false } : undefined,
    };
  }

  async function rollbackBrowserJoin(params: {
    callBrowser: MeetingBrowserRequestCaller;
    config: Config;
    logger: RuntimeLogger;
    meetingSessionId: string;
    tab?: MeetingBrowserTab;
    url: string;
  }) {
    if (!params.tab) {
      return;
    }
    const result = await leaveMeetingWithBrowser({
      adapter: options.platform,
      callBrowser: params.callBrowser,
      launch: true,
      meetingSessionId: params.meetingSessionId,
      meetingUrl: params.url,
      tab: params.tab,
      timeoutMs: params.config.chrome.joinTimeoutMs,
    }).catch((error: unknown) => ({
      left: false,
      note: error instanceof Error ? error.message : String(error),
    }));
    if (!result.left) {
      params.logger.warn(
        `${options.platform.logScope} browser rollback after realtime startup failure did not complete: ${result.note}`,
      );
    }
  }

  async function prepareAudioRuntime(params: {
    runtime: PluginRuntime;
    config: Config;
    timeoutMs: number;
  }): Promise<MeetingAudioRuntime> {
    const audio = resolveMeetingAudioRuntimeForFormat({
      backend: params.config.chrome.audioBackend,
      bufferBytes: params.config.chrome.audioBufferBytes,
      format: params.config.chrome.audioFormat,
      inputCommand: params.config.chrome.audioInputCommandOverride,
      outputCommand: params.config.chrome.audioOutputCommandOverride,
    });
    await ensureMeetingAudioBackend({
      backend: audio.backend,
      timeoutMs: params.timeoutMs,
      run: async (argv, timeoutMs) => {
        const result = await params.runtime.system.runCommandWithTimeout(argv, { timeoutMs });
        return { ...result, code: result.code ?? 1 };
      },
    });
    return audio;
  }

  async function assertAudioDeviceAvailable(params: {
    runtime: PluginRuntime;
    config: Config;
    timeoutMs: number;
  }): Promise<void> {
    await prepareAudioRuntime(params);
  }

  async function startLocalAudioBridge(params: {
    runtime: PluginRuntime;
    config: Config;
    fullConfig: OpenClawConfig;
    meetingSessionId: string;
    requesterSessionKey?: string;
    mode: Mode;
    logger: RuntimeLogger;
    audio: MeetingAudioRuntime;
  }): Promise<LocalAudioBridge | undefined> {
    if (!options.isTalkBackMode(params.mode)) {
      return undefined;
    }
    const transport = options.runtime.createLocalAudioTransport({
      inputCommand: params.audio.inputCommand,
      outputCommand: params.audio.outputCommand,
      audioFormat: params.config.chrome.audioFormat,
      bargeInInputCommand: params.config.chrome.bargeInInputCommand,
      bargeInRmsThreshold: params.config.chrome.bargeInRmsThreshold,
      bargeInPeakThreshold: params.config.chrome.bargeInPeakThreshold,
      bargeInCooldownMs: params.config.chrome.bargeInCooldownMs,
      logger: params.logger,
      logScope: options.platform.logScope,
    });
    const bindings = options.runtime.createBindings({
      platform: options.platform,
      ...params,
    });
    try {
      const engine =
        params.mode === "agent"
          ? await options.runtime.startAgentRealtimeEngine({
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
          : await options.runtime.startRealtimeEngine({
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
      return { type: "command-pair", ...engine };
    } catch (error) {
      await transport.dispose().catch(() => {});
      throw error;
    }
  }

  async function launchInChrome(params: {
    runtime: PluginRuntime;
    config: Config;
    fullConfig: OpenClawConfig;
    meetingSessionId: string;
    requesterSessionKey?: string;
    mode: Mode;
    trackedTargetId?: string;
    url: string;
    logger: RuntimeLogger;
    deadline?: number;
  }): Promise<{
    launched: boolean;
    audioBackend?: MeetingAudioBackend;
    audioBridge?: LocalAudioBridge;
    browser?: Health;
    tab?: MeetingBrowserTab;
  }> {
    const audio = options.isTalkBackMode(params.mode)
      ? await prepareAudioRuntime({
          runtime: params.runtime,
          config: params.config,
          timeoutMs: Math.min(params.config.chrome.joinTimeoutMs, 10_000),
        })
      : undefined;
    remainingMeetingBrowserDeadlineMs(params.deadline);
    const callBrowser = await waitForMeetingBrowserDeadline(
      async () => await resolveLocalMeetingBrowserRequestForProbe(params.runtime, params.deadline),
      params.deadline,
    );
    const result = await openOrRecoverMeeting({
      callBrowser,
      config: params.config,
      fullConfig: params.fullConfig,
      locationLabel: "in local Chrome",
      meetingSessionId: params.meetingSessionId,
      mode: params.mode,
      trackedTargetId: params.trackedTargetId,
      url: params.url,
      deadline: params.deadline,
    });
    remainingMeetingBrowserDeadlineMs(params.deadline);
    if (!options.isRealtimeRouteReady(params.mode, result.browser)) {
      return { ...result, audioBackend: audio?.backend };
    }
    try {
      return {
        ...result,
        audioBackend: audio?.backend,
        audioBridge: audio ? await startLocalAudioBridge({ ...params, audio }) : undefined,
      };
    } catch (error) {
      if (!options.preserveTrackedBrowserOnEngineFailure || !params.trackedTargetId) {
        await rollbackBrowserJoin({
          callBrowser,
          config: params.config,
          logger: params.logger,
          meetingSessionId: params.meetingSessionId,
          tab: result.tab,
          url: params.url,
        });
      }
      throw error;
    }
  }

  const resolveChromeNode = (
    params: Omit<Parameters<typeof resolveMeetingBrowserNodeForProbe>[0], "adapter">,
  ) =>
    resolveMeetingBrowserNodeForProbe({
      ...params,
      adapter: options.browserNodeAdapter,
    });

  async function callNodeBrowser(params: {
    runtime: PluginRuntime;
    nodeId: string;
    method: "GET" | "POST" | "DELETE";
    path: string;
    body?: unknown;
    timeoutMs: number;
  }) {
    return await callMeetingBrowserProxyOnNode({
      ...params,
      adapter: options.browserNodeAdapter,
    });
  }

  const parseNodeResult = (raw: unknown) =>
    parseMeetingChromeNodeResult<Health>(
      raw,
      `${options.meetingLabel} node returned an invalid start result.`,
    );

  async function launchOnNode(params: {
    runtime: PluginRuntime;
    config: Config;
    fullConfig: OpenClawConfig;
    meetingSessionId: string;
    requesterSessionKey?: string;
    mode: Mode;
    trackedTargetId?: string;
    url: string;
    logger: RuntimeLogger;
    deadline?: number;
  }): Promise<{
    nodeId: string;
    launched: boolean;
    audioBackend?: MeetingAudioBackend;
    audioBridge?: NodeAudioBridge;
    browser?: Health;
    tab?: MeetingBrowserTab;
  }> {
    const nodeId = await waitForMeetingBrowserDeadline(
      async () =>
        await resolveChromeNode({
          runtime: params.runtime,
          requestedNode: params.config.chromeNode.node,
          deadline: params.deadline,
        }),
      params.deadline,
    );
    try {
      await waitForMeetingBrowserDeadline(
        async () =>
          await params.runtime.nodes.invoke({
            nodeId,
            command: options.nodeCommandName,
            params: { action: "stopByUrl", url: params.url, mode: params.mode },
            timeoutMs: Math.min(5_000, remainingMeetingBrowserDeadlineMs(params.deadline) ?? 5_000),
          }),
        params.deadline,
      );
    } catch (error) {
      remainingMeetingBrowserDeadlineMs(params.deadline);
      params.logger.debug?.(
        `${options.platform.logScope} node bridge cleanup ignored: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const audioSetupTimeoutMs = options.isTalkBackMode(params.mode)
      ? Math.min(12_000, remainingMeetingBrowserDeadlineMs(params.deadline) ?? 12_000)
      : undefined;
    const audioSetup =
      audioSetupTimeoutMs === undefined
        ? undefined
        : parseNodeResult(
            await waitForMeetingBrowserDeadline(
              async () =>
                await params.runtime.nodes.invoke({
                  nodeId,
                  command: options.nodeCommandName,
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
                  timeoutMs: audioSetupTimeoutMs,
                }),
              params.deadline,
            ),
          );
    const callBrowser: MeetingBrowserRequestCaller = async (request) =>
      await callNodeBrowser({
        runtime: params.runtime,
        nodeId,
        method: request.method,
        path: request.path,
        body: request.body,
        timeoutMs: request.timeoutMs,
      });
    const browser = await openOrRecoverMeeting({
      callBrowser,
      config: params.config,
      fullConfig: params.fullConfig,
      locationLabel: "on the selected Chrome node",
      meetingSessionId: params.meetingSessionId,
      mode: params.mode,
      trackedTargetId: params.trackedTargetId,
      url: params.url,
      deadline: params.deadline,
    });
    remainingMeetingBrowserDeadlineMs(params.deadline);
    if (!options.isRealtimeRouteReady(params.mode, browser.browser)) {
      return {
        nodeId,
        launched: browser.launched,
        audioBackend: audioSetup?.audioBackend,
        browser: browser.browser,
        tab: browser.tab,
      };
    }
    try {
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
            command: options.nodeCommandName,
            params: {
              action: "start",
              url: params.url,
              mode: params.mode,
              launch: false,
              browserProfile: params.config.chrome.browserProfile,
              joinTimeoutMs: startJoinTimeoutMs,
              ...(params.config.chrome.audioInputCommandOverride
                ? { audioInputCommand: params.config.chrome.audioInputCommandOverride }
                : {}),
              ...(params.config.chrome.audioOutputCommandOverride
                ? { audioOutputCommand: params.config.chrome.audioOutputCommandOverride }
                : {}),
              audioBackend: params.config.chrome.audioBackend,
              audioFormat: params.config.chrome.audioFormat,
              audioBufferBytes: params.config.chrome.audioBufferBytes,
            },
            timeoutMs: startInvokeTimeoutMs,
          }),
        params.deadline,
      );
      remainingMeetingBrowserDeadlineMs(params.deadline);
      const result = parseNodeResult(raw);
      if (result.audioBridge?.type !== "node-command-pair") {
        return {
          nodeId,
          launched: browser.launched || result.launched === true,
          audioBackend: result.audioBackend ?? audioSetup?.audioBackend,
          browser: browser.browser ?? result.browser,
          tab: browser.tab,
        };
      }
      if (!result.bridgeId) {
        throw new Error(`${options.meetingLabel} node did not return an audio bridge id.`);
      }
      const transport = options.runtime.createNodeAudioTransport({
        runtime: params.runtime,
        nodeId,
        bridgeId: result.bridgeId,
        audioFormat: params.config.chrome.audioFormat,
        logger: params.logger,
        commandName: options.nodeCommandName,
        logScope: options.platform.logScope,
        logPrefix: params.mode === "agent" ? "node agent" : "node",
      });
      Reflect.set(
        transport,
        Symbol.for("openclaw.internal.meeting-node-output-generation.v1"),
        result.audioBridge.outputGeneration === true,
      );
      const bindings = options.runtime.createBindings({
        platform: options.platform,
        ...params,
      });
      let engine: MeetingRealtimeAudioEngineHandle;
      try {
        engine =
          params.mode === "agent"
            ? await options.runtime.startAgentRealtimeEngine({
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
            : await options.runtime.startRealtimeEngine({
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
                talkSessionId: `${options.platform.id}:${params.meetingSessionId}:${result.bridgeId}:node-realtime`,
                talkContext: { nodeId, bridgeId: result.bridgeId },
                transport,
                logger: params.logger,
              });
      } catch (error) {
        await transport.dispose().catch(() => {});
        throw error;
      }
      return {
        nodeId,
        launched: browser.launched || result.launched === true,
        audioBackend: result.audioBackend ?? audioSetup?.audioBackend,
        audioBridge: {
          type: "node-command-pair",
          nodeId,
          bridgeId: result.bridgeId,
          ...engine,
        },
        browser: browser.browser ?? result.browser,
        tab: browser.tab,
      };
    } catch (error) {
      await waitForMeetingBrowserDeadline(
        async () =>
          await params.runtime.nodes.invoke({
            nodeId,
            command: options.nodeCommandName,
            params: { action: "stopByUrl", url: params.url, mode: params.mode },
            timeoutMs: Math.min(5_000, remainingMeetingBrowserDeadlineMs(params.deadline) ?? 5_000),
          }),
        params.deadline,
      ).catch(() => {});
      if (!options.preserveTrackedBrowserOnEngineFailure || !params.trackedTargetId) {
        await rollbackBrowserJoin({
          callBrowser,
          config: params.config,
          logger: params.logger,
          meetingSessionId: params.meetingSessionId,
          tab: browser.tab,
          url: params.url,
        });
      }
      throw error;
    }
  }

  async function recoverCurrentTab(params: {
    runtime: PluginRuntime;
    config: Config;
    fullConfig?: OpenClawConfig;
    meetingSessionId?: string;
    mode: Mode;
    nodeId?: string;
    readOnly?: boolean;
    trackedMeetingUrl?: string;
    trackedTargetId?: string;
    transport: "chrome" | "chrome-node";
    timeoutMs?: number;
    url?: string;
  }) {
    return await recoverCurrentTabForProbe(params);
  }

  async function recoverCurrentTabForProbe(
    params: Parameters<typeof recoverCurrentTab>[0] & { deadline?: number },
  ) {
    const deadline =
      params.deadline ??
      (params.timeoutMs === undefined ? undefined : Date.now() + Math.max(1, params.timeoutMs));
    const nodeId =
      params.transport === "chrome-node"
        ? (params.nodeId ??
          (await waitForMeetingBrowserDeadline(
            async () =>
              await resolveChromeNode({
                runtime: params.runtime,
                requestedNode: params.config.chromeNode.node,
                deadline,
              }),
            deadline,
          )))
        : undefined;
    const callBrowser = nodeId
      ? async (request: Parameters<MeetingBrowserRequestCaller>[0]) =>
          await callNodeBrowser({
            runtime: params.runtime,
            nodeId,
            method: request.method,
            path: request.path,
            body: request.body,
            timeoutMs: request.timeoutMs,
          })
      : await waitForMeetingBrowserDeadline(
          async () => await resolveLocalMeetingBrowserRequestForProbe(params.runtime, deadline),
          deadline,
        );
    return {
      transport: params.transport,
      ...(nodeId ? { nodeId } : {}),
      ...(await recoverMeetingBrowserTab({
        adapter: options.platform,
        callBrowser,
        captureCaptions:
          params.mode === "transcribe" ||
          resolveTranscriptsConfig(params.fullConfig?.transcripts).enabled,
        config: params.config.chrome,
        locationLabel: nodeId ? "on the selected Chrome node" : "in local Chrome",
        meetingSessionId: params.meetingSessionId,
        mode: params.mode,
        readOnly: params.readOnly,
        requestedMeetingUrl: params.url,
        trackedMeetingUrl: params.trackedMeetingUrl,
        trackedTargetId: params.trackedTargetId,
        timeoutMs: remainingMeetingBrowserDeadlineMs(deadline) ?? params.timeoutMs,
      })),
    };
  }

  async function leaveInBrowser(params: {
    runtime: PluginRuntime;
    config: Config;
    meetingSessionId: string;
    meetingUrl: string;
    nodeId?: string;
    tab: MeetingBrowserTab;
  }) {
    const nodeId = params.nodeId;
    return await leaveMeetingWithBrowser({
      adapter: options.platform,
      callBrowser: nodeId
        ? async (request) =>
            await callNodeBrowser({
              runtime: params.runtime,
              nodeId,
              method: request.method,
              path: request.path,
              body: request.body,
              timeoutMs: request.timeoutMs,
            })
        : await resolveLocalMeetingBrowserRequest(params.runtime),
      launch: params.config.chrome.launch || !params.tab.openedByPlugin,
      meetingSessionId: params.meetingSessionId,
      meetingUrl: params.meetingUrl,
      tab: params.tab,
      timeoutMs: params.config.chrome.joinTimeoutMs,
    });
  }

  async function readTranscript(params: {
    runtime: PluginRuntime;
    config: Config;
    finalize?: boolean;
    meetingUrl: string;
    meetingSessionId: string;
    nodeId?: string;
    tab: MeetingBrowserTab;
  }): Promise<Transcript> {
    const nodeId = params.nodeId;
    return await readMeetingTranscriptWithBrowser({
      adapter: options.platform,
      callBrowser: nodeId
        ? async (request) =>
            await callNodeBrowser({
              runtime: params.runtime,
              nodeId,
              method: request.method,
              path: request.path,
              body: request.body,
              timeoutMs: request.timeoutMs,
            })
        : await resolveLocalMeetingBrowserRequest(params.runtime),
      finalize: params.finalize === true,
      meetingUrl: params.meetingUrl,
      meetingSessionId: params.meetingSessionId,
      tab: params.tab,
      timeoutMs: Math.min(Math.max(1_000, params.config.chrome.joinTimeoutMs), 10_000),
    });
  }
  return {
    assertAudioDeviceAvailable,
    launchInChrome,
    launchOnNode,
    leaveInBrowser,
    readTranscript,
    recoverCurrentTab,
    recoverCurrentTabForProbe,
  };
}

type WithoutProbeDeadline<Fn extends (...args: never[]) => unknown> = (
  params: Omit<Parameters<Fn>[0], "deadline">,
) => ReturnType<Fn>;

type MeetingChromeTransport<
  Config extends MeetingChromeTransportConfig,
  Mode extends string,
  Health extends MeetingBrowserHealth,
  Transcript extends MeetingTranscriptSnapshot,
> = ReturnType<typeof createMeetingChromeTransportForProbe<Config, Mode, Health, Transcript>>;

export function createMeetingChromeTransport<
  Config extends MeetingChromeTransportConfig,
  Mode extends string,
  Health extends MeetingBrowserHealth,
  Transcript extends MeetingTranscriptSnapshot,
>(
  options: MeetingChromeTransportOptions<Mode, Health, Transcript>,
): Omit<
  MeetingChromeTransport<Config, Mode, Health, Transcript>,
  "launchInChrome" | "launchOnNode" | "recoverCurrentTabForProbe"
> & {
  launchInChrome: WithoutProbeDeadline<
    MeetingChromeTransport<Config, Mode, Health, Transcript>["launchInChrome"]
  >;
  launchOnNode: WithoutProbeDeadline<
    MeetingChromeTransport<Config, Mode, Health, Transcript>["launchOnNode"]
  >;
} {
  return createMeetingChromeTransportForProbe<Config, Mode, Health, Transcript>(options);
}
