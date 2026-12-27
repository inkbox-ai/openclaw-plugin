import { randomUUID } from "node:crypto";
import { persistentConversation } from "../conversation.js";
import { localDeliveryMode } from "./inbound-events.js";

type Input = { prompt?: string; systemPrompt?: string };
type Run = { sessionKey?: string; runId?: string };
type Pending = { placeholder: string; key: string; runId?: string; rendered?: boolean; failed?: boolean };

// Registration and inbound dispatch can load separate instances of the plugin.
const symbol = Symbol.for("inkbox.conversation.v1");
const shared = globalThis as typeof globalThis & { [symbol]?: Map<string, Pending> };
const pending = (shared[symbol] ??= new Map<string, Pending>());

// A run can make several model requests. Only the provider's request-local
// payload may contain the projection, never the reusable system prompt.
const requests = Symbol.for("inkbox.conversation.requests.v1");
type Renderers = Map<string, () => Promise<string>>;
const host = globalThis as typeof globalThis & { [requests]?: Renderers };
const renderers = (host[requests] ??= new Map());

export function registerBackground(
  key: string, marker: string, sessionKey: string,
  refresh: () => ReturnType<typeof takeBackground>,
) {
  const placeholder = `[Inkbox context ${randomUUID()}]`;
  const entry: Pending = { placeholder, key };
  pending.set(marker, entry);
  // OpenClaw can turn a rejected provider hook into an ordinary reply. Keep
  // the denial on this turn even when the host catches or retries the error.
  renderers.set(placeholder, async () => {
    try {
      if (!entry.runId || entry.failed || pending.get(marker) !== entry) throw new Error("Conversation unavailable.");
      const current = await refresh();
      if (entry.failed || pending.get(marker) !== entry || current?.session_key !== sessionKey)
        throw new Error("Conversation unavailable.");
      entry.rendered = true;
      return current.context;
    } catch (error) {
      entry.failed = true;
      throw error;
    }
  });
  return {
    get failed() { return entry.failed === true; },
    get rendered() { return entry.rendered === true; },
    release() {
      if (pending.get(marker) === entry) pending.delete(marker);
      renderers.delete(placeholder);
    },
  };
}

function match(event: Input, run: Run) {
  // After compaction OpenClaw can replace the prompt but keep the same live run.
  let found: Pending | undefined;
  for (const [marker, entry] of pending) {
    const marked = event.prompt?.includes(marker);
    const sameRun = run.runId && entry.key === run.sessionKey && entry.runId === run.runId;
    if (!marked && !sameRun) continue;
    if (found || entry.key !== run.sessionKey || (!marked && !entry.rendered)) return;
    found = entry;
  }
  return found;
}

export function conversationPrompt(event: Input, run: Run) {
  const entry = match(event, run);
  if (!entry || entry.failed || !run.runId || (entry.runId && entry.runId !== run.runId)) return;
  entry.runId = run.runId;
  return { appendSystemContext: entry.placeholder };
}

export function conversationGate(event: Input, run: Run) {
  const entry = match(event, run);
  // A scoped session cannot resume a turn after losing its transient binding.
  if (!entry && !run.sessionKey?.includes(":inkbox:direct:conversation:")) return;
  if (entry && !entry.failed && run.runId && entry.runId === run.runId && event.systemPrompt?.includes(entry.placeholder)) return;
  // Even an ambiguous prompt can produce a fallback for the dispatch that owns this run.
  if (run.runId) {
    for (const active of pending.values()) {
      if (active.key === run.sessionKey && active.runId === run.runId) active.failed = true;
    }
  }
  return { outcome: "block" as const, reason: "Conversation context unavailable." };
}

// Only a source reference may survive queueing and process restarts.
export async function prepareDelivery(
  event: Record<string, any>,
  identity: string,
  includeMemories = true,
) {
  if (!localDeliveryMode()) throw new Error("Expected a hosted delivery.");
  const { reference } = await persistentConversation(event, identity, includeMemories);
  const input = structuredClone(event);
  delete input.hosted_delivery.conversation;
  input._inkboxConversation = true;
  input._inkboxBackground = reference;
  return input;
}

export function hasConversationContext(raw: any): boolean {
  return Boolean(raw?._inkboxConversation || raw?._inkboxBackground);
}

export async function takeBackground(
  raw: any,
  identity: { id: string },
  includeMemories = true,
  task?: { taskId: string; messageId: string; contextId: string },
) {
  const reference = raw?._inkboxBackground;
  if (!localDeliveryMode() || (!reference && (!task || raw?._inkboxConversation)))
    throw new Error("Conversation source unavailable.");
  const sdk = "@inkbox/sdk/conversation";
  const { refreshConversation } = await import(sdk);
  const event = await refreshConversation(identity, process.env.INKBOX_HOSTED_ACTIVATION_ID, {
    reference,
    task,
  });
  if (event) return persistentConversation(event, identity.id, includeMemories);
}
