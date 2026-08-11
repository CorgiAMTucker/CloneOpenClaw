import { waitForMeetingBrowserDeadline } from "./browser-deadline.js";

/** Serializes adoption and departure for one physical browser meeting. */
export class MeetingSessionJoinLock {
  readonly #tails = new Map<string, Promise<void>>();

  async run<T>(key: string, operation: () => Promise<T>, deadline?: number): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.#tails.set(key, tail);
    try {
      await waitForMeetingBrowserDeadline(() => previous, deadline);
      return await waitForMeetingBrowserDeadline(operation, deadline);
    } finally {
      release?.();
      void tail.then(() => {
        if (this.#tails.get(key) === tail) {
          this.#tails.delete(key);
        }
      });
    }
  }
}
