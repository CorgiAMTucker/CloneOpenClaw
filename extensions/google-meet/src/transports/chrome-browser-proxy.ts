// Google Meet URL/account rules stay adapter-owned; browser/node mechanics live in core.
import {
  asMeetingBrowserTabs,
  callMeetingBrowserProxyOnNode,
  readMeetingBrowserTab,
  type MeetingBrowserCandidateTab,
} from "openclaw/plugin-sdk/meeting-runtime";
import {
  resolveMeetingBrowserNodeForProbe,
  resolveMeetingBrowserNodeInfoForProbe,
  waitForMeetingBrowserDeadline,
} from "openclaw/plugin-sdk/meeting-runtime-probes";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { GOOGLE_MEET_BROWSER_NODE_ADAPTER } from "./google-meet-platform-constants.js";
import type { GoogleMeetChromeHealth } from "./types.js";

export type BrowserTab = MeetingBrowserCandidateTab;

export function parseNodeStartResult(raw: unknown): {
  launched?: boolean;
  bridgeId?: string;
  audioBackend?: "blackhole-2ch" | "pipewire-pulse";
  audioBridge?: { type?: string; outputGeneration?: boolean };
  browser?: GoogleMeetChromeHealth;
} {
  const value =
    raw && typeof raw === "object" && "payload" in raw
      ? (raw as { payload?: unknown }).payload
      : raw;
  if (!value || typeof value !== "object") {
    throw new Error("Google Meet node returned an invalid start result.");
  }
  return value as {
    launched?: boolean;
    bridgeId?: string;
    audioBackend?: "blackhole-2ch" | "pipewire-pulse";
    audioBridge?: { type?: string; outputGeneration?: boolean };
    browser?: GoogleMeetChromeHealth;
  };
}

export async function resolveChromeNodeInfo(params: {
  runtime: PluginRuntime;
  requestedNode?: string;
  deadline?: number;
}) {
  return await waitForMeetingBrowserDeadline(
    async () =>
      await resolveMeetingBrowserNodeInfoForProbe({
        runtime: params.runtime,
        ...(params.requestedNode === undefined ? {} : { requestedNode: params.requestedNode }),
        adapter: GOOGLE_MEET_BROWSER_NODE_ADAPTER,
        deadline: params.deadline,
      }),
    params.deadline,
  );
}

export async function resolveChromeNode(params: {
  runtime: PluginRuntime;
  requestedNode?: string;
  deadline?: number;
}): Promise<string> {
  return await waitForMeetingBrowserDeadline(
    async () =>
      await resolveMeetingBrowserNodeForProbe({
        runtime: params.runtime,
        ...(params.requestedNode === undefined ? {} : { requestedNode: params.requestedNode }),
        adapter: GOOGLE_MEET_BROWSER_NODE_ADAPTER,
        deadline: params.deadline,
      }),
    params.deadline,
  );
}

export async function callBrowserProxyOnNode(params: {
  runtime: PluginRuntime;
  nodeId: string;
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
  timeoutMs: number;
}) {
  return await callMeetingBrowserProxyOnNode({
    ...params,
    adapter: GOOGLE_MEET_BROWSER_NODE_ADAPTER,
  });
}

export const asBrowserTabs = asMeetingBrowserTabs;
export const readBrowserTab = readMeetingBrowserTab;
