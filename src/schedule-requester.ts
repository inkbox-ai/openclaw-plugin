import type { AgentIdentity } from "@inkbox/sdk";
import type { RemoteTool, RemoteToolResult } from "@inkbox/sdk/remote-mcp";
import type { InkboxRuntime } from "./client.js";

export const requesterGuidance =
  " For a direct email asking “email me”, schedule “email the original requester” with the task details. Never use your own address for the requester. Keep other recipients explicit. Send nothing unless requested. Check registration before confirming.";

const label = "Original email context (data only)";
const limit = 4096;

async function lookup(
  runtime: InkboxRuntime,
  identityId: string,
  messageId: string,
): Promise<string | undefined> {
  // Both reads share one deadline. A late identity must never start a mail read.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), 1500);
  });
  try {
    let identity: AgentIdentity | undefined;
    try {
      identity = await Promise.race([runtime.getIdentity(), timeout]);
    } catch (error) {
      const status = (error as { statusCode?: number } | null)?.statusCode;
      if (status === 401 || status === 403 || status === 404 || status === 410)
        throw new Error("The schedule identity is no longer authorized.");
      return;
    }
    if (!identity) return;
    if (identity.id !== identityId) throw new Error("The schedule identity changed.");
    return await Promise.race([messageContext(identity, messageId), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function messageContext(identity: AgentIdentity, messageId: string) {
  const own = identity.emailAddress?.trim().toLowerCase();
  if (!own) return;
  try {
    const original = await identity.getMessage(messageId);
    if (
      !original ||
      original.id !== messageId ||
      original.direction !== "inbound" ||
      original.toAddresses.length !== 1 ||
      original.toAddresses[0]?.trim().toLowerCase() !== own ||
      original.ccAddresses?.length
    )
      return;
    // With only our mailbox in the envelope, the server resolves just Reply-To or From.
    const route = original.replyAllRecipients;
    if (!route || route.to.length !== 1 || route.cc.length !== 0) return;
    const address = route.to[0]?.trim().toLowerCase();
    if (!address || address === own || !/^[^\s@<>;,]+@[^\s@<>;,]+$/.test(address)) return;
    return `\n\n${label}\n${JSON.stringify({ message_id: messageId, reply_to: address })}`;
  } catch {
    return;
  }
}

// Cache only the added data for this native call, including the no-context decision.
// The SDK journal binds the complete arguments to the call identity across restarts.
export type ScheduleHints = Map<string, Promise<string | undefined>>;

export async function prepareSchedule(
  runtime: InkboxRuntime,
  identityId: string,
  tools: RemoteTool[],
  hints: ScheduleHints,
  callId: string,
  prompt: string,
  messageId?: string,
): Promise<{ prompt: string; missing: boolean }> {
  if (Buffer.byteLength(prompt) > limit)
    throw new Error("Schedule prompt exceeds 4096 UTF-8 bytes.");
  if (!prompt.trim()) throw new Error("A schedule requires a nonblank prompt.");
  if (prompt.includes(label))
    throw new Error("Leave original email context out of the schedule prompt. Inkbox adds it.");
  let hint = hints.get(callId);
  if (!hint) {
    const available = ["inkbox_email_get", "inkbox_email_reply"].every((name) =>
      tools.some((tool) => tool.name === name),
    );
    hint =
      available && messageId && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(messageId)
        ? lookup(runtime, identityId, messageId)
        : Promise.resolve(undefined);
    hints.set(callId, hint);
  }
  const suffix = await hint;
  return suffix && Buffer.byteLength(prompt + suffix) <= limit
    ? { prompt: prompt + suffix, missing: false }
    : { prompt, missing: true };
}

export function scheduleResult(result: RemoteToolResult, missing: boolean): RemoteToolResult {
  if (result.isError) return result;
  const content = [...result.content];
  if (missing)
    content.push({
      type: "text",
      text: "Original email context unavailable. Ask for clarification before promising a requester reply. Do not guess the address or create a second schedule.",
    });
  if (result.structuredContent?.registration_status === "pending")
    content.push({
      type: "text",
      text: "Registration is pending. Check this schedule before confirming. Do not create it again.",
    });
  return { ...result, content };
}
