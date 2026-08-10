import { MeetingPlatformAdapter } from "openclaw/plugin-sdk/meeting-runtime";
import { createMeetingChromeTransportForProbe } from "openclaw/plugin-sdk/meeting-runtime-probes";
import { ZOOM_MEETINGS_PLATFORM_ADAPTER } from "./zoom-meetings-platform-adapter.js";

const chromeTransport = createMeetingChromeTransportForProbe({
  browserNodeAdapter: ZOOM_MEETINGS_PLATFORM_ADAPTER,
  isRealtimeRouteReady: MeetingPlatformAdapter.isRealtimeRouteReady,
  isTalkBackMode: MeetingPlatformAdapter.isTalkBackMode,
  meetingLabel: "Zoom meeting",
  nodeCommandName: ZOOM_MEETINGS_PLATFORM_ADAPTER.nodeCommandName,
  platform: ZOOM_MEETINGS_PLATFORM_ADAPTER,
  preserveTrackedBrowserOnEngineFailure: true,
  runtime: MeetingPlatformAdapter.createChromeRuntimeBindings(),
});

export const assertZoomMeetingsAudioAvailable = chromeTransport.assertAudioDeviceAvailable;
export const launchZoomMeetingInChrome = chromeTransport.launchInChrome;
export const launchZoomMeetingOnNode = chromeTransport.launchOnNode;
export const leaveZoomMeetingInBrowser = chromeTransport.leaveInBrowser;
export const readZoomMeetingTranscript = chromeTransport.readTranscript;
export const recoverCurrentZoomMeetingTab = chromeTransport.recoverCurrentTab;
