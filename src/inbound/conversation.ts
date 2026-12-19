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
  if (entry.text) return { appendSystemContext: entry.text };
}

export function conversationGate(event: Input, run: Run) {
  const entry = match(event, run);
  // A scoped session cannot resume a turn after losing its transient binding.
  if (!entry && run.sessionKey?.includes(":inkbox:direct:conversation:"))
    return { outcome: "block" as const, reason: "Conversation context unavailable." };
  if (
    entry &&
    (!run.runId || entry.runId !== run.runId || (entry.text && !event.systemPrompt?.includes(entry.text)))
  )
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
