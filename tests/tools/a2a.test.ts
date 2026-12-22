import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../src/a2a-guard.js", async (original) => ({
  ...await original<typeof import("../../src/a2a-guard.js")>(),
  requireGuardedReplies: vi.fn(async () => {}),
}));

import {
  clearActiveA2ATurn,
  setActiveA2ATurn,
  type ActiveA2ATurn,
} from "../../src/a2a-context.js";
import type { InkboxRuntime } from "../../src/client.js";
import { registerA2ATools } from "../../src/tools/a2a.js";

interface RegisteredTool {
  name: string;
  execute: (id: string, params: any) => Promise<any>;
}

function createApi(): {
  api: any;
  tools: Map<string, RegisteredTool>;
  contextualTools: (sessionKey: string) => Map<string, RegisteredTool>;
} {
  const tools = new Map<string, RegisteredTool>();
  const contextualFactories: Array<
    (context: { sessionKey: string }) => RegisteredTool[]
  > = [];
  return {
    api: {
      registerTool: (
        definition:
          | RegisteredTool
          | ((context: { sessionKey: string }) => RegisteredTool[]),
      ) => {
        if (typeof definition === "function") {
          contextualFactories.push(definition);
        } else {
          tools.set(definition.name, definition);
        }
      },
    },
    tools,
    contextualTools(sessionKey: string) {
      return new Map(
        contextualFactories
          .flatMap((factory) => factory({ sessionKey }))
          .map((tool) => [tool.name, tool]),
      );
    },
  };
}

function createRuntime() {
  const a2a = {
    fetchCard: vi.fn(async (url: string) => ({ rpcUrl: `${url}/rpc` })),
    send: vi.fn(async () => ({
      kind: "task",
      task: { id: "task-1", contextId: "context-1" },
    })),
    getTask: vi.fn(async () => ({
      id: "task-1",
      status: { state: "TASK_STATE_WORKING" },
    })),
    wait: vi.fn(async () => ({
      id: "task-1",
      status: { state: "TASK_STATE_COMPLETED" },
    })),
    close: vi.fn(),
  };
  const identity = {
    id: "identity-1",
    a2aClient: vi.fn(async () => a2a),
    a2aTasks: vi.fn(async (options: unknown) => ({
      items: [{ id: "task-1", options }],
      nextCursor: "task-next",
    })),
    a2aMessages: vi.fn(async (options: unknown) => ({
      items: [{ id: "message-1", options }],
      nextCursor: "message-next",
    })),
    a2aReply: vi.fn(async () => ({ id: "task-1", state: "completed" })),
  };
  const runtime: InkboxRuntime = {
    getIdentity: async () =>
      identity as any,
    getClient: async () => ({}) as any,
  };
  return { a2a, identity, runtime };
}

describe("registerA2ATools", () => {
  beforeEach(() => {
    process.env.INKBOX_OPENCLAW_HOME =
      `${process.env.TMPDIR ?? "/tmp"}/openclaw-a2a-${crypto.randomUUID()}`;
  });

  it("sends a task and closes the A2A client", async () => {
    const { api, contextualTools } = createApi();
    const { a2a, runtime } = createRuntime();
    registerA2ATools(api, runtime);

    const result = await contextualTools("session-1")
      .get("inkbox_a2a_call")!
      .execute("turn-1", {
      cardUrl: "https://target.example/card",
      text: "Investigate.",
      messageId: "msg-1",
    });

    expect(a2a.send).toHaveBeenCalledWith(
      { rpcUrl: "https://target.example/card/rpc" },
      expect.objectContaining({ text: "Investigate.", messageId: "msg-1" }),
    );
    expect(result.content[0].text).toContain("task-1");
    expect(a2a.close).toHaveBeenCalledTimes(1);
  });

  it("only exposes inbound intent against the matching A2A session", async () => {
    const { api, contextualTools } = createApi();
    const { runtime } = createRuntime();
    registerA2ATools(api, runtime);
    const context: ActiveA2ATurn = {
      taskId: "task-1",
      contextId: "context-1",
      messageId: "message-1",
      replyIntentCommitted: false,
    };
    setActiveA2ATurn("a2a:identity-1:context-1", context);

    try {
      const wrongSession = await contextualTools("other-session")
        .get("inkbox_a2a_complete")!
        .execute("turn-1", { text: "Done." });
      expect(wrongSession.isError).toBe(true);
      expect(context.replyIntentCommitted).toBe(false);

      const result = await contextualTools("a2a:identity-1:context-1")
        .get("inkbox_a2a_complete")!
        .execute("turn-1", { text: "Done." });
      expect(result.isError).not.toBe(true);
      expect(context.replyIntentCommitted).toBe(true);
    } finally {
      clearActiveA2ATurn("a2a:identity-1:context-1", context);
    }
  });

  it("retains active task intent across prepared-tool module graphs", async () => {
    const { api, contextualTools } = createApi();
    const { identity, runtime } = createRuntime();
    const sessionKey = "a2a:identity-1:graph-context";
    const context: ActiveA2ATurn = { taskId: "graph-task", contextId: "graph-context", messageId: "graph-message", replyIntentCommitted: false };
    setActiveA2ATurn(sessionKey, context);
    vi.resetModules();
    const reloaded = await import("../../src/tools/a2a.js");
    expect(reloaded.registerA2ATools).not.toBe(registerA2ATools);
    reloaded.registerA2ATools(api, runtime);
    try {
      const wrong = await contextualTools("another-session").get("inkbox_a2a_ask_caller")!.execute("graph-call", { text: "Access code?" });
      expect(wrong.isError).toBe(true);
      expect(identity.a2aReply).not.toHaveBeenCalled();
      const asked = await contextualTools(sessionKey).get("inkbox_a2a_ask_caller")!.execute("graph-call", { text: "Access code?" });
      expect(asked.isError).not.toBe(true);
      expect(identity.a2aReply).toHaveBeenCalledWith("graph-task", { intent: "ask_caller", expectedCallerMessageId: "graph-message", text: "Access code?" });
      expect(context.replyIntentCommitted).toBe(true);
    } finally { clearActiveA2ATurn(sessionKey, context); }
    identity.a2aReply.mockClear();
    const closed = await contextualTools(sessionKey).get("inkbox_a2a_complete")!.execute("late-call", { text: "Done" });
    expect(closed.isError).toBe(true);
    expect(identity.a2aReply).not.toHaveBeenCalled();
  });

  it("drains worker progress before committing an inbound terminal intent", async () => {
    const { api, contextualTools } = createApi();
    const { identity, runtime } = createRuntime();
    registerA2ATools(api, runtime);
    let releaseProgress!: () => void;
    const beforeReplyIntent = vi.fn(() => new Promise<void>((resolve) => {
      releaseProgress = resolve;
    }));
    const context: ActiveA2ATurn = {
      taskId: "task-1",
      contextId: "context-1",
      messageId: "message-1",
      replyIntentCommitted: false,
      beforeReplyIntent,
    };
    setActiveA2ATurn("a2a:identity-1:context-1", context);

    try {
      const completion = contextualTools("a2a:identity-1:context-1")
        .get("inkbox_a2a_complete")!
        .execute("turn-1", { text: "Done." });
      await vi.waitFor(() => expect(beforeReplyIntent).toHaveBeenCalledTimes(1));
      expect(identity.a2aReply).not.toHaveBeenCalled();

      releaseProgress();
      await completion;
      expect(identity.a2aReply).toHaveBeenCalledWith("task-1", {
        intent: "complete",
        expectedCallerMessageId: "message-1",
        text: "Done.",
      });
    } finally {
      releaseProgress?.();
      clearActiveA2ATurn("a2a:identity-1:context-1", context);
    }
  });

  it("waits for a remote task", async () => {
    const { api, contextualTools } = createApi();
    const { a2a, runtime } = createRuntime();
    registerA2ATools(api, runtime);

    const result = await contextualTools("session-1")
      .get("inkbox_a2a_check")!
      .execute("turn-1", {
      cardUrl: "https://target.example/card",
      taskId: "task-1",
      wait: true,
    });

    expect(a2a.wait).toHaveBeenCalledWith(
      { rpcUrl: "https://target.example/card/rpc" },
      "task-1",
    );
    expect(result.content[0].text).toContain("TASK_STATE_COMPLETED");
  });

  it("lists filtered task and message history with cursors", async () => {
    const { api, contextualTools } = createApi();
    const { identity, runtime } = createRuntime();
    registerA2ATools(api, runtime);
    const tools = contextualTools("session-1");

    const tasks = await tools.get("inkbox_list_a2a_tasks")!.execute("turn-1", {
      direction: "both",
      requesterHandle: "requester",
      workerHandle: "worker",
      state: "completed",
      contextId: "context-1",
      query: "summary",
      since: "2026-07-01T00:00:00Z",
      cursor: "task-cursor",
      limit: 3,
    });
    const messages = await tools
      .get("inkbox_list_a2a_messages")!
      .execute("turn-1", {
        direction: "outbound",
        requesterHandle: "requester",
        workerHandle: "worker",
        taskId: "task-1",
        contextId: "context-1",
        role: "agent",
        query: "done",
        since: "2026-07-01T00:00:00Z",
        cursor: "message-cursor",
        limit: 4,
      });

    expect(tasks.content[0].text).toContain("task-next");
    expect(messages.content[0].text).toContain("message-next");
    expect(identity.a2aTasks).toHaveBeenCalledWith({
      direction: "both",
      requesterHandle: "requester",
      workerHandle: "worker",
      state: "completed",
      contextId: "context-1",
      q: "summary",
      since: "2026-07-01T00:00:00Z",
      cursor: "task-cursor",
      limit: 3,
    });
    expect(identity.a2aMessages).toHaveBeenCalledWith({
      direction: "outbound",
      requesterHandle: "requester",
      workerHandle: "worker",
      taskId: "task-1",
      contextId: "context-1",
      role: "agent",
      q: "done",
      since: "2026-07-01T00:00:00Z",
      cursor: "message-cursor",
      limit: 4,
    });
  });

  it("blocks A2A writes outside the outbound allowlist", async () => {
    const { api, contextualTools } = createApi();
    const { a2a, runtime } = createRuntime();
    registerA2ATools(api, runtime, ["https://allowed.example/card"]);

    const result = await contextualTools("session-1")
      .get("inkbox_a2a_reply")!
      .execute("turn-1", {
      cardUrl: "https://blocked.example/card",
      taskId: "task-1",
      text: "More context.",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not on the outbound allowlist");
    expect(a2a.send).not.toHaveBeenCalled();
  });
});
