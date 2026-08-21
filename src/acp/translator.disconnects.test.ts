/** Tests disconnect reconciliation terminal-reply recovery and settlement. */
import { createInMemorySessionStore } from "@openclaw/acp-core/session";
import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "../gateway/client.js";
import { createInMemoryAcpEventLedger } from "./event-ledger.js";
import { AcpGatewayAgent } from "./translator.js";
import { createChatEvent, promptAgent } from "./translator.prompt-harness.test-support.js";
import { createAcpConnection, createAcpGateway } from "./translator.test-helpers.js";

describe("acp translator disconnect reconciliation", () => {
  it("replays only the terminal suffix when a prefix already streamed before the disconnect", async () => {
    const sessionId = "session-1";
    const sessionKey = "agent:main:main";
    const sessionStore = createInMemorySessionStore();
    sessionStore.createSession({ sessionId, sessionKey, cwd: "/tmp" });
    const eventLedger = createInMemoryAcpEventLedger();
    await eventLedger.startSession({ sessionId, sessionKey, cwd: "/tmp", complete: true });
    const connection = createAcpConnection();
    const sessionUpdate = connection["__sessionUpdateMock"];
    let runId: string | undefined;
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "chat.send") {
        runId = params?.idempotencyKey as string | undefined;
        return {};
      }
      if (method === "agent.wait") {
        return {
          status: "ok",
          terminalReply: { disposition: "visible", text: "final answer" },
        };
      }
      return {};
    }) as GatewayClient["request"];
    const agent = new AcpGatewayAgent(connection, createAcpGateway(request), {
      eventLedger,
      sessionStore,
    });
    const promptPromise = promptAgent(agent, sessionId);

    await vi.waitFor(() => {
      expect(runId).toBeTypeOf("string");
    });
    await agent.handleGatewayEvent(
      createChatEvent({
        runId,
        sessionKey,
        seq: 1,
        state: "delta",
        message: { content: [{ type: "text", text: "final" }] },
      }),
    );

    agent.handleGatewayDisconnect("1006: connection lost");
    agent.handleGatewayReconnect();

    await expect(promptPromise).resolves.toEqual({ stopReason: "end_turn" });
    expect(sessionUpdate).toHaveBeenCalledWith({
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: " answer" },
      },
    });
    expect(sessionUpdate).not.toHaveBeenCalledWith({
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "final answer" },
      },
    });
    const replay = await eventLedger.readReplay({ sessionId, sessionKey });
    expect(
      replay.events.some(
        (event) =>
          event.update.sessionUpdate === "agent_message_chunk" &&
          event.update.content.type === "text" &&
          event.update.content.text === " answer",
      ),
    ).toBe(true);
  });

  it("settles the prompt when recovered update delivery fails", async () => {
    const sessionId = "session-1";
    const sessionKey = "agent:main:main";
    const sessionStore = createInMemorySessionStore();
    sessionStore.createSession({ sessionId, sessionKey, cwd: "/tmp" });
    const eventLedger = createInMemoryAcpEventLedger();
    await eventLedger.startSession({ sessionId, sessionKey, cwd: "/tmp", complete: true });
    const connection = createAcpConnection();
    connection.sessionUpdate = vi.fn(async () => {
      throw new Error("client gone");
    }) as typeof connection.sessionUpdate;
    const request = vi.fn(async (method: string) => {
      if (method === "chat.send") {
        return {};
      }
      if (method === "agent.wait") {
        return {
          status: "ok",
          terminalReply: { disposition: "visible", text: "final answer" },
        };
      }
      return {};
    }) as GatewayClient["request"];
    const agent = new AcpGatewayAgent(connection, createAcpGateway(request), {
      eventLedger,
      sessionStore,
    });
    const promptPromise = promptAgent(agent, sessionId);

    await vi.waitFor(() => {
      expect(request).toHaveBeenCalledWith("chat.send", expect.objectContaining({ sessionKey }), {
        timeoutMs: null,
      });
    });

    agent.handleGatewayDisconnect("1006: connection lost");
    agent.handleGatewayReconnect();

    await expect(promptPromise).resolves.toEqual({ stopReason: "end_turn" });
    const replay = await eventLedger.readReplay({ sessionId, sessionKey });
    expect(
      replay.events.some(
        (event) =>
          event.update.sessionUpdate === "agent_message_chunk" &&
          event.update.content.type === "text" &&
          event.update.content.text === "final answer",
      ),
    ).toBe(true);
  });
});
