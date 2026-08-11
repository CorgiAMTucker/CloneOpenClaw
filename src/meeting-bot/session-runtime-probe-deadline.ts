import { remainingMeetingBrowserDeadlineMs } from "./browser-deadline.js";
import {
  clearMeetingSessionProbeJoinDeadline,
  setMeetingSessionProbeJoinDeadline,
} from "./session-runtime-probes.js";

export async function withProbeDeadline<TSession extends object, TResult>(
  session: TSession,
  deadline: number | undefined,
  operation: (session: TSession) => Promise<TResult>,
): Promise<TResult> {
  if (deadline === undefined) {
    return await operation(session);
  }
  setMeetingSessionProbeJoinDeadline(session, deadline);
  try {
    const result = await operation(session);
    remainingMeetingBrowserDeadlineMs(deadline);
    return result;
  } finally {
    clearMeetingSessionProbeJoinDeadline(session);
  }
}
