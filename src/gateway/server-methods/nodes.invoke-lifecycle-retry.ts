import { sleep } from "../../utils/sleep.js";
import type { NodeInvokeResult, NodeRegistry } from "../node-registry.js";
import {
  awaitNodeInvokeWithinDeadline,
  NODE_INVOKE_DEADLINE_EXPIRED,
} from "./nodes.invoke-deadline.js";

const NODE_LIFECYCLE_TRANSITION_RETRY_DELAYS_MS = [100, 250, 500, 1_000] as const;

function isNodeLifecycleTransitionError(error: NodeInvokeResult["error"]) {
  return (
    error?.code === "UNAVAILABLE" &&
    error.message === "UNAVAILABLE: node lifecycle transition in progress"
  );
}

export async function invokeWithNodeLifecycleTransitionRetry(params: {
  invoke: (request: Parameters<NodeRegistry["invoke"]>[0]) => Promise<NodeInvokeResult>;
  request: Parameters<NodeRegistry["invoke"]>[0] & { signal: AbortSignal };
  deadlineAtMs: number | undefined;
  timeoutMs: number | undefined;
  onExpired: () => void;
  isCurrent: () => Promise<boolean>;
  logger: { info: (message: string) => void };
  retryLogContext: string;
}): Promise<NodeInvokeResult | undefined> {
  for (let attempt = 0; ; attempt += 1) {
    const timeoutMs =
      params.deadlineAtMs === undefined
        ? params.timeoutMs
        : Math.max(0, params.deadlineAtMs - Date.now());
    if (params.deadlineAtMs !== undefined && timeoutMs === 0) {
      params.onExpired();
      return undefined;
    }
    const result = await params.invoke({ ...params.request, timeoutMs });
    const delayMs = NODE_LIFECYCLE_TRANSITION_RETRY_DELAYS_MS[attempt];
    if (result.ok || delayMs === undefined || !isNodeLifecycleTransitionError(result.error)) {
      return (await params.isCurrent()) ? result : undefined;
    }
    params.logger.info(
      `node invoke retrying after lifecycle transition ${params.retryLogContext} ` +
        `attempt=${attempt + 1} delayMs=${delayMs}`,
    );
    let retryDelay: void | typeof NODE_INVOKE_DEADLINE_EXPIRED;
    try {
      retryDelay = await awaitNodeInvokeWithinDeadline(
        () => sleep(delayMs, params.request.signal),
        params.deadlineAtMs,
      );
    } catch (error) {
      if (!(await params.isCurrent())) {
        return undefined;
      }
      if (params.request.signal.aborted) {
        return { ok: false, error: { code: "ABORTED", message: "node invoke cancelled" } };
      }
      throw error;
    }
    if (retryDelay === NODE_INVOKE_DEADLINE_EXPIRED) {
      params.onExpired();
      return undefined;
    }
    if (!(await params.isCurrent())) {
      return undefined;
    }
  }
}
