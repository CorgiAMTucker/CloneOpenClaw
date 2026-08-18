import type { ResponseOutputItem } from "openai/resources/responses/responses.js";
import {
  readResponsesToolCallItemIdentity,
  type ResponsesToolCallIdentity,
  type ResponsesToolCallState,
} from "../providers/openai-responses-tool-call-tracker.js";
import type { AssistantMessage, ToolCall } from "../types.js";
import {
  resolveCompletedResponsesToolCall,
  resolveResponsesToolCallId,
  type ResponsesEventSink,
} from "./openai-responses-stream-terminal-internal.js";

type StreamingResponsesToolCallState = ResponsesToolCallState & {
  block: ToolCall & { partialJson?: string };
  contentIndex: number;
};

type ToolCallTracker = {
  resolve(
    event: object,
    identity?: ResponsesToolCallIdentity,
  ): StreamingResponsesToolCallState | undefined;
  forget(toolCall: StreamingResponsesToolCallState): void;
  hasActive(): boolean;
  hasExactlyActive(expected: Iterable<StreamingResponsesToolCallState>): boolean;
};

type CompletedToolCall = Extract<ResponseOutputItem, { type: "function_call" }>;
type PreparedToolCall = {
  item: CompletedToolCall;
  streamingToolCall: StreamingResponsesToolCallState | undefined;
  validated: Pick<ToolCall, "name" | "arguments">;
};

export function createResponsesToolCallFinalizer(params: {
  tracker: ToolCallTracker;
  output: AssistantMessage;
  stream: ResponsesEventSink;
  forgetOutputSlot: (toolCall: StreamingResponsesToolCallState) => void;
  isFinalized: (item: CompletedToolCall, outputIndex: number) => boolean;
  setContentIndex: (item: CompletedToolCall, contentIndex: number) => void;
}) {
  const prepare = (event: object, item: CompletedToolCall): PreparedToolCall | undefined => {
    const streamingToolCall = params.tracker.resolve(
      event,
      readResponsesToolCallItemIdentity(item),
    );
    if (!streamingToolCall && params.tracker.hasActive()) {
      return undefined;
    }
    const streamedArguments = streamingToolCall?.block.partialJson ?? "";
    const completedArguments = typeof item.arguments === "string" ? item.arguments : undefined;
    if (streamingToolCall && !streamingToolCall.argumentStreamReliable && !completedArguments) {
      return undefined;
    }
    const finalArguments =
      completedArguments !== undefined && (completedArguments.length > 0 || !streamedArguments)
        ? completedArguments
        : streamedArguments;
    const validated = resolveCompletedResponsesToolCall(item, {
      name: streamingToolCall?.block.name,
      arguments: finalArguments,
    });
    return { item, streamingToolCall, validated };
  };

  const finalize = (prepared: PreparedToolCall): void => {
    const { item, streamingToolCall, validated } = prepared;
    let toolCall: ToolCall;
    let contentIndex: number;
    if (streamingToolCall) {
      const block = streamingToolCall.block;
      block.id = resolveResponsesToolCallId(item, block.id);
      block.name = validated.name;
      block.arguments = validated.arguments;
      delete block.partialJson;
      toolCall = block;
      contentIndex = streamingToolCall.contentIndex;
      params.tracker.forget(streamingToolCall);
      params.forgetOutputSlot(streamingToolCall);
    } else {
      toolCall = {
        type: "toolCall",
        id: resolveResponsesToolCallId(item),
        name: validated.name,
        arguments: validated.arguments,
      };
      params.output.content.push(toolCall);
      contentIndex = params.output.content.length - 1;
      params.stream.push({ type: "toolcall_start", contentIndex, partial: params.output });
    }
    params.stream.push({
      type: "toolcall_end",
      contentIndex,
      toolCall,
      partial: params.output,
    });
    params.setContentIndex(item, contentIndex);
  };

  return {
    finalizeEvent(event: object, item: CompletedToolCall): void {
      const prepared = prepare(event, item);
      if (prepared) {
        finalize(prepared);
      }
    },
    recoverTerminal(items: ResponseOutputItem[]): void {
      const candidates = items.flatMap((item, outputIndex) =>
        item.type === "function_call" && !params.isFinalized(item, outputIndex)
          ? [{ item, outputIndex }]
          : [],
      );
      const prepared: Array<
        PreparedToolCall & { streamingToolCall: StreamingResponsesToolCallState }
      > = [];
      for (const { item, outputIndex } of candidates) {
        const candidate = prepare({ output_index: outputIndex }, item);
        if (candidate?.streamingToolCall) {
          prepared.push({ ...candidate, streamingToolCall: candidate.streamingToolCall });
        }
      }
      if (
        prepared.length !== candidates.length ||
        !params.tracker.hasExactlyActive(prepared.map((call) => call.streamingToolCall))
      ) {
        throw new Error("Responses stream completed with unresolved tool calls");
      }
      for (const call of prepared) {
        finalize(call);
      }
    },
  };
}
