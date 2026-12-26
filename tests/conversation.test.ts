import { hasConversationContext } from "../src/inbound/conversation.js";
import { test } from "vitest";
import { persistentConversation, runIsolated } from "../src/conversation.js";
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
      const binding = registerBackground("session", "marker", background.session_key, () => takeBackground(input, identity));
      const run = { sessionKey: "session", runId: "run" };
      const request = { prompt: "hello marker" };
      assert.equal(conversationGate(request, run)?.outcome, "block");
      assert.equal(conversationPrompt(request, { ...run, sessionKey: "other" }), undefined);
      assert.equal(conversationPrompt({ prompt: "other" }, run), undefined);
      const result = conversationPrompt(request, run)!;
      assert.doesNotMatch(result.appendSystemContext, /Alex|temporary/);
      const render = (globalThis as any)[Symbol.for("inkbox.conversation.requests.v1")].get(result.appendSystemContext);
      Object.assign(event.hosted_delivery.conversation, { memories: ["first request only"] });
      assert.match(await render(), /first request only/);
      Object.assign(event.hosted_delivery.conversation, { memories: [] });
      assert.doesNotMatch(await render(), /first request only/);
      identity.refreshHostedConversation.mockRejectedValueOnce({ statusCode: 410 });
      await assert.rejects(render());
      assert.equal(binding.failed, true);
      assert.equal(binding.rendered, true);
      await assert.rejects(render());
      assert.equal(identity.refreshHostedConversation.mock.calls.length, 4);
      assert.equal(conversationGate({ ...request, systemPrompt: result.appendSystemContext }, run)?.outcome, "block");
      assert.equal(conversationPrompt(request, { ...run, runId: "other" }), undefined);
      binding.release();
      await assert.rejects(render());
      assert.equal(conversationPrompt(request, run), undefined);
      await assert.rejects(dispatchInbound(fixture(), handlers));
      assert.equal(submitted.mock.calls.length, 1);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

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
    const { context: background, session_key } = (await takeBackground(saved, identity))!;
    event.hosted_delivery.conversation.scope_revision = "narrowed";
    assert.notEqual((await takeBackground(saved, identity))!.session_key, session_key);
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
    assert.match((await refresh())!.context, /temporary/);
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


test("a compacted turn refreshes context only for the same active run", async () => {
  const sessionKey = "agent:main:inkbox:direct:conversation:scope";
  const run = { sessionKey, runId: "one" };
  const original = { prompt: "question [turn one]" };
  const continuation = { prompt: "Continue from the latest tool result." };
  const refresh = vi.fn(async () => ({ session_key: "scope", context: "fresh" }));
  const binding = registerBackground(sessionKey, "[turn one]", "scope", refresh);
  try {
    assert.equal(conversationPrompt(continuation, run), undefined);
    const initial = conversationPrompt(original, run)!;
    const systemPrompt = initial.appendSystemContext;
    assert.equal(conversationGate({ ...original, systemPrompt }, run), undefined);
    const render = (globalThis as any)[Symbol.for("inkbox.conversation.requests.v1")].get(systemPrompt);
    assert.equal(await render(), "fresh");

    const next = registerBackground(sessionKey, "[turn two]", "scope", refresh);
    try {
      const second = { prompt: "follow-up [turn two]" };
      assert.equal(conversationPrompt(second, run), undefined);
      assert.equal(conversationGate({ ...second, systemPrompt }, { ...run, runId: "unbound" })?.outcome, "block");
      assert.notEqual(conversationPrompt(second, { ...run, runId: "two" })!.appendSystemContext, systemPrompt);
      assert.deepEqual(conversationPrompt(continuation, run), initial);
    } finally {
      next.release();
    }
    for (const input of [original, continuation])
      assert.equal(conversationGate({ ...input, systemPrompt }, run), undefined);
    refresh.mockResolvedValueOnce({ session_key: "scope", context: "updated" });
    assert.equal(await render(), "updated");
    for (const other of [{ ...run, runId: "two" }, { sessionKey }, { ...run, sessionKey: sessionKey + "-other" }]) {
      assert.equal(conversationPrompt(continuation, other), undefined);
      assert.equal(conversationGate({ ...continuation, systemPrompt }, other)?.outcome, "block");
    }
    refresh.mockResolvedValueOnce({ session_key: "changed", context: "unavailable" });
    await assert.rejects(render());
    assert.equal(conversationPrompt(continuation, run), undefined);
    assert.equal(conversationGate({ ...continuation, systemPrompt }, run)?.outcome, "block");
  } finally {
    binding.release();
  }
  assert.equal(conversationPrompt(continuation, run), undefined);
  assert.equal(conversationGate(continuation, run)?.outcome, "block");
});

test("a scoped run needs its own live binding even with no history", () => {
  const run = { sessionKey: "agent:main:inkbox:direct:conversation:scope", runId: "live" };
  const request = { prompt: "marker" };
  const binding = registerBackground(run.sessionKey, "marker", "scope", async () => undefined);
  try {
    assert.equal(conversationGate(request, run)?.outcome, "block");
    const systemPrompt = conversationPrompt(request, run)!.appendSystemContext;
    assert.equal(conversationGate({ ...request, systemPrompt }, run), undefined);
    assert.equal(conversationGate({ prompt: "other" }, run)?.outcome, "block");
  } finally {
    binding.release();
  }
  assert.equal(conversationGate(request, run)?.outcome, "block");
});

conversationTest("rotate on newly visible sources without dropping identical text or changed revisions", async () => {
  vi.stubEnv("INKBOX_HOSTED_ACTIVATION_ID", "active");
  try {
    const event = fixture();
    const bundle = event.hosted_delivery.conversation;
    bundle.mode = "persistent";
    const prepare = () => persistentConversation(event, "agent");
    const first = await prepare();
    bundle.facts = ["new hint"];
    assert.equal((await prepare()).session_key, first.session_key);
    bundle.history.unshift({ ...bundle.history[0]!, id: "delivered" });
    const next = await prepare();
    assert.notEqual(next.session_key, first.session_key);
    assert.equal(next.context.split('"text":"old"').length, 3);
    bundle.history[0]!.revision = "edited";
    bundle.history[0]!.text = "corrected";
    assert.match((await prepare()).context, /corrected/);
    assert.notEqual((await prepare()).session_key, next.session_key);
    bundle.truncated = true;
    assert.notEqual((await prepare()).session_key, next.session_key);
  } finally {
    vi.unstubAllEnvs();
  }
});
