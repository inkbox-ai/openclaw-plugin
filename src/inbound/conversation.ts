import { randomUUID } from "node:crypto";
import { persistentConversation } from "../conversation.js";
import { localDeliveryMode } from "./inbound-events.js";

type Input = { prompt?: string; systemPrompt?: string };
type Run = { sessionKey?: string; runId?: string };
type Pending = { text: string; key: string; runId?: string };

// Registration and inbound dispatch can load separate instances of the plugin.
const symbol = Symbol.for("inkbox.conversation.v1");
const shared = globalThis as typeof globalThis & { [symbol]?: Map<string, Pending> };
const pending = (shared[symbol] ??= new Map<string, Pending>());

export function registerBackground(key: string, marker: string, text: string) {
  pending.set(marker, { text, key });
  return () => pending.delete(marker);
}

function match(event: Input, run: Run) {
  for (const [marker, entry] of pending) {
    if (entry.key === run.sessionKey && event.prompt?.includes(marker)) return entry;
  }
  return undefined;
}

export function conversationPrompt(event: Input, run: Run) {
  const entry = match(event, run);
  if (!entry || !run.runId || (entry.runId && entry.runId !== run.runId)) return;
  entry.runId = run.runId;
  return { appendSystemContext: entry.text };
}

export function conversationGate(event: Input, run: Run) {
  const entry = match(event, run);
  if (
    entry &&
    (!run.runId || entry.runId !== run.runId || !event.systemPrompt?.includes(entry.text))
  )
    return { outcome: "block" as const, reason: "Conversation context unavailable." };
}

// Only the opaque reference can reach a delayed delivery journal.
const backgrounds = new Map<string, string>();
export async function prepareDelivery(
  event: Record<string, any>,
  identity: string,
  includeMemories = true,
) {
  if (!localDeliveryMode()) throw new Error("Expected a hosted delivery.");
  const { context } = await persistentConversation(event, identity, includeMemories);
  const input = structuredClone(event);
  delete input.hosted_delivery.conversation;
  delete input._inkboxBackground;
  input._inkboxConversation = true;
  if (context) {
    const id = randomUUID();
    backgrounds.set(id, context);
    input._inkboxBackground = id;
    setTimeout(() => backgrounds.delete(id), 30 * 60_000).unref();
  }
  return input;
}

export function hasConversationContext(raw: any): boolean {
  // An empty, current projection also supersedes the ordinary snapshot.
  return Boolean(raw?._inkboxConversation &&
    (!raw._inkboxBackground || backgrounds.has(raw._inkboxBackground)));
}

export function takeBackground(raw: any) {
  const id = raw?._inkboxBackground;
  if (!id) return;
  const text = backgrounds.get(id);
  backgrounds.delete(id);
  // Delayed turns can outlive a snapshot. Keep the authorized live input and native session.
  return text;
}
