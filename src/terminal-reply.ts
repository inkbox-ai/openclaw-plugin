import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { RemoteMcp, type RemoteToolResult } from "@inkbox/sdk/remote-mcp";
import type { InkboxRuntime } from "./client.js";
import type { NativeSource } from "./native-source.js";
import { statePaths } from "./state.js";

export function messageKey(id: string) {
  const value = id.toLowerCase();
  const compact = value.replace(/^urn:uuid:/, "").replace(/^\{(.+)\}$/, "$1");
  return /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(compact)
    ? compact.replaceAll("-", "") : value;
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const sourceKey = (source: NativeSource) => hash([source.replyChannel, source.replySourceId]);
export const journalPath = (source: NativeSource, home: string) => join(home, "remote-replies", hash([source.identityId, source.replyRoute]));
const equal = (actual: unknown, expected: string[], email = false) => Array.isArray(actual) && actual.every(value => typeof value === "string") &&
  JSON.stringify([...new Set(actual.map(value => email ? value.toLowerCase() : value))].sort()) === JSON.stringify([...new Set(expected.map(value => email ? value.toLowerCase() : value))].sort());

export async function terminalReceipt(runtime: InkboxRuntime, source: NativeSource, home = statePaths().dir): Promise<string | undefined | null> {
  if (!source.replyChannel || !source.replySourceId) return;
  try { await lstat(journalPath(source, home)); } catch (error: any) { if (error.code === "ENOENT") return; throw error; }
  const client = await runtime.getClient();
  const identity = await runtime.getIdentity();
  if (identity.id !== source.identityId) throw new Error("The reply identity changed.");
  const remote = new RemoteMcp({ apiKey: client._apiKey, baseUrl: client._baseUrl, identity: identity.id, journalPath: journalPath(source, home) });
  const record = remote.terminalReplies().lookup(sourceKey(source));
  if (record?.state === "accepted") return record.acceptedId ?? undefined;
  if (record?.state === "rejected" && record.operationId.startsWith("sender:")) return null;
  if (record?.state === "pending") throw new Error("The terminal reply is unconfirmed; automatic reply withheld.");
}

export async function terminalReply(remote: RemoteMcp, runtime: InkboxRuntime, source: NativeSource, text: string,
  validate: () => Promise<void>,
  call: (name: string, args: Record<string, unknown>, operation: string, journal: string, submit: () => Promise<void>) => Promise<RemoteToolResult>,
  home = statePaths().dir, audience: string = "all"): Promise<RemoteToolResult> {
  const senderOnly = audience === "sender";
  if (audience !== "all" && (!senderOnly || source.replyChannel !== "email"))
    throw new Error("Choose all or sender for email replies only");
  if (!source.replyChannel || !source.replySourceId || !source.replyRoute || !text.trim() || text.length > 12000) throw new Error("A final reply requires an admitted email or direct SMS source and bounded text.");
  await validate();
  const key = sourceKey(source), base = `terminal:${key}:${hash(senderOnly ? ["sender", text] : text).slice(0, 32)}`, path = journalPath(source, home);
  const journal = remote.terminalReplies({ journalPath: path }), prior = journal.lookup(key);
  const intent = senderOnly ? `sender:${base}` : base;
  // Renew an expired continuation only after a definite rejection.
  const operation = prior?.state === "rejected" ? `${intent}:retry:${hash(prior.operationId).slice(0,32)}`
    : prior?.state === "pending" && prior.operationId.startsWith(intent + ":retry:") ? prior.operationId : intent;
  if (prior?.state === "accepted") return { content: [{ type: "text", text: "An earlier reply was accepted. No new message was sent." }], structuredContent: { accepted_id: prior.acceptedId } };
  let name: string, args: Record<string, unknown>, to: string[], cc: string[] = [];
  if (source.replyChannel === "email") {
    const identity = await runtime.getIdentity(), original = await identity.getMessage(source.replySourceId);
    if (identity.id !== source.identityId || original.id !== source.replySourceId || original.direction !== "inbound" || !original.replyAllRecipients) throw new Error("The original reply destination is unavailable.");
    if (senderOnly && (original.replyAllRecipients.to.length !== 1 || !original.replyAllRecipients.to[0]?.trim())) throw new Error("The original reply address is unavailable");
    to = original.replyAllRecipients.to; cc = senderOnly ? [] : original.replyAllRecipients.cc;
    name = "inkbox_email_reply"; args = { message_id: source.replySourceId, reply_all: !senderOnly, approved_recipients: { to, cc, bcc: [] }, body_text: text, idempotency_key: operation };
  } else {
    to = [source.author]; name = "inkbox_text_send"; args = { to, text, idempotency_key: operation };
  }
  await validate();
  const digest = hash([name, args]);
  delete args.idempotency_key;
  const result = await attempt(journal, key, operation, digest, name, (reserve) =>
    call(name, args, operation, path, async () => {
      await validate();
      await reserve();
    }), source);
  if (result.isError) return result;
  const receipt = result.structuredContent;
  const accepted = source.replyChannel === "email"
    ? receipt && typeof receipt.id === "string" && receipt.direction === "outbound" && receipt.is_blocked !== true && equal(receipt.to_addresses, to, true) && equal(receipt.cc_addresses ?? [], cc, true) && equal(receipt.bcc_addresses ?? [], [], true)
    : receipt && typeof receipt.message_id === "string" && receipt.message_id.length > 0 && ["queued", "sent", "delivered"].includes(String(receipt.delivery_status)) && !receipt.error && equal(receipt.recipients, to);
  if (!accepted) throw new Error("The final reply outcome or destination is unconfirmed.");
  const id = String(source.replyChannel === "email" ? receipt!.id : receipt!.message_id);
  journal.accept(key, operation, id);
  await source.afterSend(operation, id, text);
  return result;
}

function emailRejected(result: RemoteToolResult): boolean {
  const meta = result._meta as { "inkbox/error"?: { code?: string } } | undefined;
  const code = meta?.["inkbox/error"]?.code;
  if (code === "forwarded_api_409") {
    // Other conflicts can mean a send is still in progress.
    const first = result.content[0] as { text?: string } | undefined;
    return typeof first?.text === "string" && first.text.startsWith(
      "Forwarded API request conflicted with current state (upstream_status=409): Reply recipients do not match the selected message."
    );
  }
  return !!code && ["invalid_arguments", "temporarily_unavailable", "mailbox_not_assigned", "mailbox_inactive",
    "forwarded_api_400", "forwarded_api_401", "forwarded_api_403", "forwarded_api_404",
    "forwarded_api_422", "forwarded_api_429"].includes(code);
}

async function attempt(
  journal: ReturnType<RemoteMcp["terminalReplies"]>, source: string, operation: string,
  digest: string, name: string, call: (reserve: () => Promise<void>) => Promise<RemoteToolResult>, owner?: NativeSource, ownerId = operation,
): Promise<RemoteToolResult> {
  let reserved = false;
  let previous = false;
  let result: RemoteToolResult;
  try {
    result = await call(async () => {
      previous = journal.lookup(source)?.state === "pending";
      if (journal.reserve(source, operation, digest).state === "accepted")
        throw new Error("An earlier reply was accepted. No new message was sent.");
      try {
        await owner?.beforeSend(ownerId, undefined, false, previous && name === "inkbox_email_reply");
      } catch (error) {
        if (!previous) journal.reject(source, operation);
        throw error;
      }
      reserved = true;
    });
  } catch (error) {
    if (reserved) journal.markSubmitted(source, operation);
    throw error;
  }
  // Pending reservations already prevent automatic delivery across a crash.
  if (reserved) {
    if (!previous && name === "inkbox_email_reply" && result.isError && emailRejected(result)) {
      await owner?.rejectEmail?.(ownerId);
      journal.reject(source, operation);
    } else {
      journal.markSubmitted(source, operation);
    }
  }
  return result;
}

export async function directReply(
  remote: RemoteMcp, source: string, path: string, args: Record<string, unknown>,
  operation: string, validate: () => Promise<void>, signal?: AbortSignal, owner?: NativeSource,
): Promise<RemoteToolResult> {
  const journal = remote.terminalReplies({ journalPath: path });
  const intent = args.reply_all === true ? operation : `sender:${hash(operation)}`;
  const result = await attempt(journal, source, intent, hash(args), "inkbox_email_reply", (reserve) =>
    remote.call("inkbox_email_reply", args, {
      callIdentity: operation, ...(signal ? { signal } : {}), beforeExecute: validate,
      beforeSubmit: async () => {
        await validate();
        await reserve();
      },
    }), owner, operation);
  const receipt = result.structuredContent;
  if (!result.isError && receipt?.direction === "outbound" && !receipt.is_blocked &&
      typeof receipt.id === "string" && receipt.id) {
    journal.accept(source, intent, receipt.id);
    await owner?.afterSend(operation, receipt.id, typeof args.body_text === "string" ? args.body_text : undefined);
  }
  return result;
}
