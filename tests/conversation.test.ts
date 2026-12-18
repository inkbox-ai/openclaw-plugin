import { hasConversationContext } from "../src/inbound/conversation.js";
import { test } from "vitest";
import { runIsolated } from "../src/conversation.js";
import assert from "node:assert/strict";

// Conversation delivery requires the optional SDK entry point.
const sdk = "@inkbox/sdk/conversation";
const conversationTest = await import(sdk).then(
  () => test,
  (error) => {
    if (
      error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED" ||
      /Missing ".\/conversation" specifier/.test(error.message)
    )
      return test.skip;
    throw error;
  },
);

const binding = {
  activation_id: "active",
  execution_id: "run",
  identity_id: "agent",
  organization_id: "org",
  scope_revision: "one",
};
const catalog = [
  "task_read",
  "task_reply",
  "reply",
  "private_reply",
  "schedule",
  "history",
  "inkbox_a2a_call",
  "inkbox_a2a_reply",
  "mcp",
  "recent_executions",
  "mcp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_bbbbbbbbbbbbbbbb",
];
function fixture() {
  const message = {
    id: "prior",
    revision: "rev",
    speaker: "Alex",
    at: "2026-01-01T00:00:00Z",
    text: "old",
    direction: "outbound",
  };
  return {
    id: "event",
    event_type: "imessage.received",
    data: {
      message: { id: "live", conversation_id: "thread", direction: "inbound", content: "hello" },
    },
    hosted_delivery: {
      version: 1,
      activation_id: "active",
      event_id: "event",
      starts_agent: true,
      conversation: {
        ...binding,
        version: 1,
        mode: "ephemeral",
        channel: "imessage",
        conversation_id: "thread",
        trigger_id: "event",
        live_ids: ["live", "fragment"],
        history: [
          message,
          { ...message, id: "fragment", text: "skip" },
          { ...message, id: "live", text: "skip" },
        ],
        truncated: false,
        facts: ["temporary"],
        memories: [],
        recent: [],
      },
    },
  };
}

test("only matching hosted scope may start a turn", async () => {
  let called = false;
  const fail = async () => {
    called = true;
  };
  for (const key of Object.keys(binding)) {
    await assert.rejects(
      runIsolated(fixture(), { ...binding, [key]: "other", broker: fail, run_turn: fail }),
    );
  }
  for (const patch of [
    { id: "swapped" },
    { event_type: "a2a.sent_task.updated" },
    { event_type: "chat" },
  ]) {
    await assert.rejects(
      runIsolated({ ...fixture(), ...patch }, { ...binding, broker: fail, run_turn: fail }),
    );
  }
  const quiet = fixture();
  quiet.hosted_delivery.starts_agent = false;
  await assert.rejects(runIsolated(quiet, { ...binding, broker: fail, run_turn: fail }));
  assert.equal(called, false);
});

conversationTest(
  "one live input, read-only history, selected tools",
  async () => {
    const ids = new Set();
    let turns = 0;
    let after!: () => Promise<unknown>;
    await runIsolated(fixture(), {
      ...binding,
      async broker(id, operation, args) {
        assert.match(id, /^[a-f0-9-]{36}$/);
        assert(!ids.has(id));
        ids.add(id);
        if (operation === "mcp" && !args.name) return { tools: catalog.map((name) => ({ name })) };
        return operation;
      },
      async run_turn(request, invoke) {
        turns++;
        assert.match(request.context, /Alex.*old/);
        assert.match(request.context, /temporary/);
        assert.doesNotMatch(request.context, /skip/);
        assert.deepEqual(request.live, {
          id: "event",
          event_type: "imessage.received",
          data: fixture().data,
        });
        assert.deepEqual(request.tools, [
          "reply",
          "private_reply",
          "history",
          catalog.at(-1),
        ]);
        await assert.rejects(invoke("bad", "inkbox_a2a_reply", {}));
        await assert.rejects(invoke("bad", "mcp", { name: "task_reply" }));
        await assert.rejects(
          invoke("bad", "private_reply", {
            source_message_id: "prior",
            text: "hello",
            channel: "sms",
          }),
        );
        await assert.rejects(invoke("bad", "schedule", {}));
        assert.equal(await invoke("other", catalog.at(-1)!, {}), "mcp");
        await assert.rejects(invoke("other", catalog.at(-1)!, {}));
        after = () => invoke("late", catalog.at(-1)!, {});
      },
    });
    assert.equal(turns, 1);
    assert.equal(ids.size, 2);
    await assert.rejects(after());
  },
);

conversationTest("incoming tasks allow only triggering task reads and worker replies", async () => {
  const event = fixture();
  event.event_type = "a2a.task.message";
  Object.assign(event.hosted_delivery.conversation, {
    channel: "a2a",
    conversation_id: "task",
    live_ids: ["retained"],
  });
  Object.assign(event.data, {
    task_id: "task",
    message_id: "external",
    state: "submitted",
    sender: { identity_id: "caller", organization_id: "caller-org" },
    context_id: "context",
    caller: { identity_id: "caller", organization_id: "caller-org" },
  });
  await runIsolated(event, {
    ...binding,
    async broker(_id, operation) {
      return operation === "mcp" ? { tools: catalog.map((name) => ({ name })) } : operation;
    },
    async run_turn(request, invoke) {
      assert.deepEqual(request.tools, ["task_read", "task_reply"]);
      const args = { task_id: "task", state: "working", text: "Checking" };
      await assert.rejects(invoke("x", "task_reply", { ...args, task_id: "sibling" }));
      await assert.rejects(invoke("x", "task_read", { task_id: "sibling" }));
      await assert.rejects(invoke("x", "task_reply", { ...args, state: "caller" }));
      await assert.rejects(invoke("x", "schedule", {}));
      assert.equal(await invoke("a", "task_reply", args), "task_reply");
    },
  });
});

import {
  prepareDelivery,
  takeBackground,
  registerBackground,
  conversationGate,
  conversationPrompt,
} from "../src/inbound/conversation.js";
import { dispatchInbound } from "../src/inbound/dispatch.js";
import { vi } from "vitest";

conversationTest(
  "dispatch strips the bundle before queueing and matches the request and run",
  async () => {
    vi.stubEnv("INKBOX_DELIVERY_MODE", "local");
    vi.stubEnv("INKBOX_HOSTED_ACTIVATION_ID", "active");
    const event = fixture();
    event.hosted_delivery.conversation.mode = "persistent";
    const submitted = vi.fn();
    try {
      const handlers = {
        prepareConversation: (body: any) => prepareDelivery(body, "agent"),
        onIMessage: submitted,
      };
      await dispatchInbound(event, handlers);
      assert.equal(submitted.mock.calls.length, 1);
      const input = submitted.mock.calls[0]![0];
      assert.doesNotMatch(JSON.stringify(input), /temporary|Alex/);
      const identity = { id: "agent", refreshHostedConversation: vi.fn(async () => event) };
      const background = (await takeBackground(input, identity))!;
      assert.deepEqual(identity.refreshHostedConversation.mock.calls[0], [{ activationId: "active", eventId: "event" }]);
      const release = registerBackground("session", "marker", background);
      const run = { sessionKey: "session", runId: "run" };
      const request = { prompt: "hello marker" };
      assert.equal(conversationGate(request, run)?.outcome, "block");
      assert.equal(conversationPrompt(request, { ...run, sessionKey: "other" }), undefined);
      assert.equal(conversationPrompt({ prompt: "other" }, run), undefined);
      const result = conversationPrompt(request, run)!;
      assert.match(result.appendSystemContext, /Alex.*old/);
      assert.equal(
        conversationGate({ ...request, systemPrompt: result.appendSystemContext }, run),
        undefined,
      );
      assert.equal(conversationPrompt(request, { ...run, runId: "other" }), undefined);
      release();
      assert.equal(conversationPrompt(request, run), undefined);
      await assert.rejects(dispatchInbound(fixture(), handlers));
      assert.equal(submitted.mock.calls.length, 1);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

conversationTest(
  "scheduled prompts stay with the owner",
  async () => {
    const event = fixture();
    const data = {
      schedule_id: "job",
      occurrence_id: "run",
      name: "Reminder",
      prompt: "Check",
      intended_due_at: "2026-01-01T00:00:00Z",
    };
    Object.assign(event, { event_type: "schedule.fired", data });
    Object.assign(event.hosted_delivery.conversation, {
      channel: "schedule",
      conversation_id: "job",
      live_ids: ["event"],
      history: [],
      facts: [],
    });
    let calls = 0;
    await assert.rejects(
      runIsolated(event, {
        ...binding,
        async broker() {
          calls++;
        },
        async run_turn() {
          calls++;
        },
      }),
    );
    assert.equal(calls, 0);
  },
);

conversationTest(
  "execution keys change with authorization and a small budget cannot replay history",
  async () => {
    const keys = new Set();
    for (const scope_revision of ["one", "two"]) {
      const event = fixture();
      event.hosted_delivery.conversation.scope_revision = scope_revision;
      await runIsolated(event, {
        ...binding,
        budget: 2,
        scope_revision,
        async broker() {
          return { tools: [] };
        },
        async run_turn(request) {
          keys.add(request.session_key);
          assert.doesNotMatch(request.context, /Alex|skip/);
          assert.deepEqual(request.tools, []);
        },
      });
    }
    assert.equal(keys.size, 2);
  },
);

conversationTest(
  "Inbound webhooks stay with the owner",
  async () => {
    const event = fixture();
    const data = {
      source: { id: "inbsrc_webhook" },
      handler: { type: "agent" },
      request: { body: "hello" },
      delivery_id: "run",
    };
    Object.assign(event, { event_type: "inbound.received", data });
    Object.assign(event.hosted_delivery.conversation, {
      channel: "inbound",
      conversation_id: "webhook",
      live_ids: ["event"],
      history: [],
      facts: [],
    });
    let count = 0;
    const host = {
      ...binding,
      async broker() {
        count++;
        return { tools: [{ name: "task_read" }] };
      },
      async run_turn() {
        count++;
      },
    };
    await assert.rejects(runIsolated(event, host));
    assert.equal(count, 0);
  },
);

conversationTest("a worker may only answer the caller on an active incoming task", async () => {
  const event = fixture();
  const caller = { identity_id: "peer", organization_id: "other" };
  const data = {
    caller,
    sender: caller,
    task_id: "task",
    context_id: "context",
    state: "submitted",
    message_id: "external",
  };
  Object.assign(event, { event_type: "a2a.task.created", data });
  Object.assign(event.hosted_delivery.conversation, {
    channel: "a2a",
    conversation_id: "task",
    live_ids: ["source"],
  });
  let turns = 0;
  for (const patch of [
    { sender: { ...caller, identity_id: "agent" } },
    { task_id: "wrong" },
    { state: "completed" },
  ])
    await assert.rejects(
      runIsolated(
        { ...event, data: { ...data, ...patch } },
        {
          ...binding,
          async broker() {
            turns++;
          },
          async run_turn() {
            turns++;
          },
        },
      ),
    );
  assert.equal(turns, 0);
  await runIsolated(event, {
    ...binding,
    async broker() {
      return { tools: [{ name: "task_reply" }] };
    },
    async run_turn(_request, invoke) {
      const args = { task_id: "task", state: "input_required", text: "Which date?" };
      await invoke("one", "task_reply", args);
      await assert.rejects(invoke("two", "task_reply", args));
    },
  });
});

conversationTest(
  "history search, attachments and replies require an exact offered tool",
  async () => {
    const seen: string[] = [];
    await runIsolated(fixture(), {
      ...binding,
      async broker(_id, name, args) {
        if (name === "mcp")
          return { tools: ["history", "reply", "attachment"].map((name) => ({ name })) };
        seen.push(name);
        return args;
      },
      async run_turn(_request, invoke) {
        const search = { channel: "email", query: "status", limit: 3 };
        assert.deepEqual(await invoke("first", "history", search), search);
        await invoke("groups", "history", { channel: "imessage", list_groups: true });
        await invoke("file", "attachment", {
          channel: "email",
          conversation_id: "message-thread",
          message_id: "prior",
        });
        const reply = { channel: "imessage", conversation_id: "thread", text: "ok" };
        await assert.rejects(invoke("bad", "reply", { ...reply, destination: "new" }));
        await assert.rejects(invoke("bad", "reply", { ...reply, cc: ["extra"] }));
        await assert.rejects(
          invoke("bad", "private_reply", {
            source_message_id: "live",
            channel: "email",
            text: "hello",
          }),
        );
        await invoke("answer", "reply", reply);
      },
    });
    assert.deepEqual(seen, ["history", "history", "attachment", "reply"]);
  },
);

conversationTest("calls require the matching reply tool to offer the channel", async () => {
  for (const offered of ["none", "reply", "private_reply"]) {
    const seen: string[] = [];
    await runIsolated(fixture(), {
      ...binding,
      async broker(_id, name, args) {
        if (name === "mcp")
          return {
            tools: ["reply", "private_reply"].map((tool) => ({
              name: tool,
              inputSchema: {
                properties: { channel: { enum: tool === offered ? ["call", "sms"] : ["sms"] } },
              },
            })),
          };
        seen.push(name);
        return args;
      },
      async run_turn(_request, invoke) {
        const direct = { channel: "call", destination: "example", text: "Check in" };
        const privateReply = { channel: "call", source_message_id: "live", text: "Check in" };
        await assert.rejects(invoke("bad", "reply", { ...direct, subject: "extra" }));
        await assert.rejects(
          invoke("bad", "reply", { channel: "call", conversation_id: "room", text: "hi" }),
        );
        await assert.rejects(
          invoke("bad", "private_reply", { ...privateReply, destination: "extra" }),
        );
        await assert.rejects(
          invoke("bad", "private_reply", { ...privateReply, source_message_id: "prior" }),
        );
        if (offered === "reply") await invoke("one", "reply", direct);
        else await assert.rejects(invoke("one", "reply", direct));
        if (offered === "private_reply") await invoke("two", "private_reply", privateReply);
        else await assert.rejects(invoke("two", "private_reply", privateReply));
      },
    });
    assert.deepEqual(seen, offered === "none" ? [] : [offered]);
  }
});


conversationTest("a delayed delivery refreshes its projection after restart and refuses revoked access", async () => {
  vi.stubEnv("INKBOX_DELIVERY_MODE", "local");
  vi.stubEnv("INKBOX_HOSTED_ACTIVATION_ID", "active");
  vi.useFakeTimers();
  try {
    const event = fixture();
    event.hosted_delivery.conversation.mode = "persistent";
    const input = await prepareDelivery(event, "agent");
    assert.equal(hasConversationContext(input), true);
    vi.advanceTimersByTime(31 * 60_000);
    const saved = JSON.parse(JSON.stringify(input));
    const identity = { id: "agent", refreshHostedConversation: vi.fn(async () => event) };
    event.hosted_delivery.conversation.facts = ["fresh"];
    assert.equal(hasConversationContext(saved), true);
    const background = (await takeBackground(saved, identity))!;
    assert.match(background, /fresh/);
    assert.doesNotMatch(background, /temporary/);
    identity.refreshHostedConversation.mockRejectedValueOnce(new Error("revoked"));
    await assert.rejects(takeBackground(saved, identity), /source unavailable/);
    assert.deepEqual(input.data, event.data);
    assert.doesNotMatch(JSON.stringify(input), /temporary|Alex/);
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});


conversationTest("a discovered task must recover the current caller's message before dispatch", async () => {
  vi.stubEnv("INKBOX_DELIVERY_MODE", "local");
  vi.stubEnv("INKBOX_HOSTED_ACTIVATION_ID", "active");
  try {
    const event = fixture();
    const task = { taskId: "task", messageId: "external", contextId: "context", replyIntentCommitted: false };
    const caller = { identity_id: "peer", organization_id: "other" };
    event.event_type = "a2a.task.message";
    Object.assign(event.data, {
      caller, sender: caller, task_id: task.taskId, context_id: task.contextId,
      message_id: task.messageId, state: "working",
    });
    Object.assign(event.hosted_delivery.conversation, {
      mode: "persistent", channel: "a2a", conversation_id: task.taskId, live_ids: ["source"],
    });
    const identity = { id: "agent", refreshHostedConversation: vi.fn(async () => event) };
    const refresh = () => takeBackground({}, identity, true, task);
    assert.match((await refresh())!, /temporary/);
    assert.deepEqual(identity.refreshHostedConversation.mock.calls[0], [{
      activationId: "active", taskId: "task", messageId: "external",
    }]);
    identity.refreshHostedConversation.mockRejectedValueOnce(new Error("unavailable"));
    await assert.rejects(refresh(), /source unavailable/);
    Object.assign(event.data, { message_id: "other" });
    await assert.rejects(refresh(), /source unavailable/);
  } finally {
    vi.unstubAllEnvs();
  }
});
