import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTranscriptsConfig } from "openclaw/plugin-sdk/transcripts";
import type { GoogleMeetMode } from "../config.js";

export function shouldCaptureGoogleMeetCaptions(
  mode: GoogleMeetMode,
  fullConfig?: OpenClawConfig,
): boolean {
  return (
    mode === "transcribe" || !fullConfig || resolveTranscriptsConfig(fullConfig.transcripts).enabled
  );
}
