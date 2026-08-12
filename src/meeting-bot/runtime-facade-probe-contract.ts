import type { MeetingPluginConfig } from "./plugin-config.js";
import type {
  MeetingRuntimeFacadeOptions,
  MeetingRuntimeProbeResults,
  MeetingRuntimeRequest,
  MeetingRuntimeSession,
} from "./runtime-facade-types.js";
import type { MeetingProbeContextForProbe } from "./runtime-probes.js";
import type { MeetingPluginChromeHealth } from "./session-types.js";

type MeetingRuntimeTransportForProbe<
  RuntimeTransport extends {
    launchInChrome: (...args: never[]) => unknown;
    launchOnNode: (...args: never[]) => unknown;
    recoverCurrentTab: (...args: never[]) => unknown;
  },
> = Omit<RuntimeTransport, "launchInChrome" | "launchOnNode" | "recoverCurrentTab"> & {
  launchInChrome(
    params: Parameters<RuntimeTransport["launchInChrome"]>[0] & { deadline?: number },
  ): ReturnType<RuntimeTransport["launchInChrome"]>;
  launchOnNode(
    params: Parameters<RuntimeTransport["launchOnNode"]>[0] & { deadline?: number },
  ): ReturnType<RuntimeTransport["launchOnNode"]>;
  recoverCurrentTab(
    params: Parameters<RuntimeTransport["recoverCurrentTab"]>[0] & { deadline?: number },
  ): ReturnType<RuntimeTransport["recoverCurrentTab"]>;
};

export type MeetingRuntimeFacadeOptionsForProbe<
  Config extends MeetingPluginConfig & { defaultMode: Mode },
  Transport extends "chrome" | "chrome-node",
  Mode extends string,
  Health extends MeetingPluginChromeHealth<string, string>,
  Results extends MeetingRuntimeProbeResults,
> = Omit<
  MeetingRuntimeFacadeOptions<Config, Transport, Mode, Health, Results>,
  "probes" | "transport"
> & {
  transport: MeetingRuntimeTransportForProbe<
    MeetingRuntimeFacadeOptions<Config, Transport, Mode, Health, Results>["transport"]
  >;
  probes: Omit<
    MeetingRuntimeFacadeOptions<Config, Transport, Mode, Health, Results>["probes"],
    "testListening" | "testSpeech"
  > & {
    testListening(
      context: MeetingProbeContextForProbe<
        Config,
        Mode,
        Transport,
        Health,
        MeetingRuntimeSession<Transport, Mode, Health>,
        MeetingRuntimeRequest<Transport, Mode>
      >,
      request: MeetingRuntimeRequest<Transport, Mode>,
    ): Promise<Results["listening"]>;
    testSpeech(
      context: MeetingProbeContextForProbe<
        Config,
        Mode,
        Transport,
        Health,
        MeetingRuntimeSession<Transport, Mode, Health>,
        MeetingRuntimeRequest<Transport, Mode>
      >,
      request: MeetingRuntimeRequest<Transport, Mode>,
    ): Promise<Results["speech"]>;
  };
};
