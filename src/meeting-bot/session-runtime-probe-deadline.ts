import {
  remainingMeetingBrowserDeadlineMs,
  waitForMeetingBrowserDeadline,
} from "./browser-deadline.js";
import {
  clearMeetingSessionProbeJoinDeadline,
  setMeetingSessionProbeJoinDeadline,
} from "./session-runtime-probes.js";

export async function withProbeDeadline<TSession extends object, TResult>(
  session: TSession,
  deadline: number | undefined,
  operation: (session: TSession) => Promise<TResult>,
  options: { onExpiredSettlement?: () => Promise<void> | void } = {},
): Promise<TResult> {
  if (deadline === undefined) {
    return await operation(session);
  }
  const lease = setMeetingSessionProbeJoinDeadline(session, deadline);
  try {
    let settled = false;
    const pending = operation(session);
    const markSettled = () => {
      settled = true;
    };
    void pending.then(markSettled, markSettled);
    try {
      const result = await waitForMeetingBrowserDeadline(() => pending, deadline);
      remainingMeetingBrowserDeadlineMs(deadline);
      return result;
    } catch (error) {
      if (!settled && options.onExpiredSettlement) {
        void pending
          .then(
            () => options.onExpiredSettlement?.(),
            () => options.onExpiredSettlement?.(),
          )
          .catch(() => {});
      }
      throw error;
    }
  } finally {
    clearMeetingSessionProbeJoinDeadline(session, lease);
  }
}
