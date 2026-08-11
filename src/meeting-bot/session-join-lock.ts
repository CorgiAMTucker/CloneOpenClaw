import { waitForMeetingBrowserDeadline } from "./browser-deadline.js";

/** Serializes adoption and departure for one physical browser meeting. */
export class MeetingSessionJoinLock {
  readonly #tails = new Map<string, Promise<void>>();

  async run<T>(key: string, operation: () => Promise<T>, deadline?: number): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    let operationPromise: Promise<T> | undefined;
    let released = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.#tails.set(key, tail);
    const releaseOnce = () => {
      if (!released) {
        released = true;
        release?.();
      }
    };
    const startOperation = (): Promise<T> => {
      try {
        const pending = operation();
        operationPromise = pending;
        // A caller deadline only bounds its wait. Keep the keyed tail until
        // the underlying browser operation has actually settled.
        void pending.then(releaseOnce, releaseOnce);
        return pending;
      } catch (error) {
        releaseOnce();
        throw error;
      }
    };
    try {
      await waitForMeetingBrowserDeadline(() => previous, deadline);
      return await waitForMeetingBrowserDeadline(startOperation, deadline);
    } finally {
      if (!operationPromise) {
        releaseOnce();
      }
      void tail.then(() => {
        if (this.#tails.get(key) === tail) {
          this.#tails.delete(key);
        }
      });
    }
  }
}
