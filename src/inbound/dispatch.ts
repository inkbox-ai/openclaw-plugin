import type {
  IMessageWebhookPayload,
  MailWebhookPayload,
  TextWebhookPayload,
  PhoneIncomingCallWebhookPayload,
  CallEndedWebhookPayload,
} from "@inkbox/sdk";
import { TRANSCRIPTION_FINISHED } from "../voice-notes.js";
import { WHATSAPP_EVENTS } from "../whatsapp.js";
import { inboundContactAllowed } from "../allowlist.js";
import { INBOUND_RECEIVED, localDeliveryMode } from "./inbound-events.js";

// Sync response Inkbox expects for an inbound call webhook.
export interface InboundCallDecision {
  action: "answer" | "reject";
  clientWebsocketUrl?: string;
}

// Resolve remote-party contact ids from a webhook payload. Mail events
// surface contacts per recipient bucket; we use the from-bucket for the
// allowlist decision. Text and call payloads have moved from singular
// `contact` to plural `contacts`, so tolerate both during rollout. Text/call
// keep the previous first-contact allowlist behavior.
export function resolveRemoteContactIds(
  parsed: any,
  kind: "slack" | "mail" | "text" | "imessage" | "whatsapp" | "call" | "call-ended",
): string[] {
  if (kind === "mail") {
    const contacts = parsed?.data?.contacts;
    if (!Array.isArray(contacts)) return [];
    const fromContact = contacts.find((c: any) => c?.bucket === "from");
    return typeof fromContact?.id === "string" ? [fromContact.id] : [];
  }
  if (kind === "text" || kind === "imessage" || kind === "whatsapp") {
    const contacts = parsed?.data?.contacts;
    if (Array.isArray(contacts)) {
      const first = contacts.find((c: any) => typeof c?.id === "string");
      return first ? [first.id] : [];
    }
    const contact = parsed?.data?.contact;
    return typeof contact?.id === "string" ? [contact.id] : [];
  }
  const contacts = kind === "call-ended" ? parsed?.data?.contacts : parsed?.contacts;
  if (Array.isArray(contacts)) {
    const first = contacts.find((c: any) => typeof c?.id === "string");
    return first ? [first.id] : [];
  }
  const contact = parsed?.contact;
  return typeof contact?.id === "string" ? [contact.id] : [];
}

export function anyInboundContactAllowed(contactIds: string[], allowedContactIds?: string[]): boolean {
  if (!allowedContactIds?.length) {
    return true;
  }
  return contactIds.some((id) => inboundContactAllowed(id, allowedContactIds));
}

function isExplicitOutboundCallEnded(parsed: any): boolean {
  return parsed?.data?.call?.direction === "outbound";
}

export interface InboundHandlers {
  prepareConversation?(event: Record<string, any>): Promise<Record<string, any>>;
  onTranscription?(event: Record<string, any>): Promise<void> | void;
  onWhatsApp?(event: Record<string, any>): Promise<void>;
  onSlack?(event: Record<string, any>): Promise<void>;
  onCompanion?(event: Record<string, any>): Promise<void>;
  // Mail events fire-and-forget. Six event_types: message.received/sent/
  // forwarded/delivered/bounced/failed. Most workflows only care about
  // message.received; the rest are telemetry.
  onMail?(event: MailWebhookPayload): Promise<void> | void;

  // Text events fire-and-forget. Five event_types: text.received/sent/
  // delivered/delivery_failed/delivery_unconfirmed.
  onText?(event: TextWebhookPayload): Promise<void> | void;

  // iMessage events fire-and-forget. imessage.received plus the outbound
  // delivery lifecycle (imessage.sent/delivered/delivery_failed); the
  // subscription is owned by the agent identity, not a phone number.
  onIMessage?(event: IMessageWebhookPayload): Promise<void> | void;
  onA2A?(event: Record<string, unknown>): Promise<void> | void;
  // `computer.*` lifecycle events for computers this identity owns.
  onComputer?(event: Record<string, any>): Promise<void> | void;
  onCallEnded?(event: CallEndedWebhookPayload): Promise<void> | void;
  // `inbound.received`: a request from an external service, routed by the
  // server. Delivered only in local delivery mode.
  onInboundEvent?(event: Record<string, any>): Promise<void> | void;

  // Inbound calls are synchronous — the HTTP response IS the routing decision.
  // Default if unspecified: reject. To answer, return clientWebsocketUrl
  // pointing at a WS endpoint that will bridge audio.
  onCall?(
    event: PhoneIncomingCallWebhookPayload,
  ): Promise<InboundCallDecision> | InboundCallDecision;

  // Externally-injected events: any payload that is not a known Inkbox event
  // shape (an unknown event_type, or a third-party webhook). No Inkbox contact
  // is behind these and there is no fixed schema. Only wired when the operator
  // opts in via `externalEvents`; `verified` says whether the sender's
  // signature checked out.
  onExternal?(
    payload: unknown,
    meta: { verified: boolean; requestId?: string },
  ): Promise<void> | void;
}

export interface DispatchResult {
  kind: "transcription" | "slack" | "mail" | "text" | "imessage" | "whatsapp" | "a2a" | "computer" | "call-ended" | "call" | "inbound" | "external";
  // Only populated for kind="call". The handler builds the response body
  // from this.
  callDecision?: InboundCallDecision;
}

// Whether a payload is a known Inkbox event shape (vs a forwarded external
// one). Mail / text / iMessage arrive as `{event_type: "<kind>.<...>"}`;
// the incoming-call webhook is a flat object carrying `remote_phone_number`.
// Everything else is external — an unknown event family or a forwarded
// third-party payload — and must never be guessed into the call path.
function isFlatCallPayload(parsed: unknown): boolean {
  return (
    Boolean(parsed) &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    "remote_phone_number" in (parsed as Record<string, unknown>)
  );
}

// Discriminate a parsed Inkbox webhook payload and route to the matching
// handler. Mail and text payloads share an envelope shape with `event_type`
// + `data`. Inbound calls are flat — no envelope — recognised by their
// `remote_phone_number` field. Anything else classifies as "external" and is
// delivered to onExternal (when wired) instead of being dropped or guessed
// into the call path.
//
// When allowedContactIds is set, events whose remote contact id isn't on the
// list are dropped: mail/text become silent no-ops, calls return a reject
// decision. Events with no resolvable contact id are also dropped. External
// events have no Inkbox contact, so the allowlist does not apply — their
// gate is the explicit onExternal opt-in.
export async function dispatchInbound(
  parsed: unknown,
  handlers: InboundHandlers,
  allowedContactIds?: string[],
  meta?: { requestId?: string },
): Promise<DispatchResult> {
  if (
    parsed &&
    typeof parsed === "object" &&
    "event_type" in parsed &&
    typeof (parsed as { event_type: unknown }).event_type === "string"
  ) {
    const delivery = (parsed as any).hosted_delivery;
    if (delivery && typeof delivery === "object" && "conversation" in delivery && handlers.prepareConversation) {
      const live = await handlers.prepareConversation(parsed as Record<string, any>);
      return dispatchInbound(live, handlers, allowedContactIds, meta);
    }
    const eventType = (parsed as { event_type: string }).event_type;
    if (eventType === TRANSCRIPTION_FINISHED) {
      await handlers.onTranscription?.(parsed);
      return { kind: "transcription" };
    }
    if (eventType.startsWith("whatsapp.")) {
      if (!(WHATSAPP_EVENTS as readonly string[]).includes(eventType)) return { kind: "whatsapp" };
      if (!("companion" in parsed && parsed.companion != null && eventType === "whatsapp.received") && ["whatsapp.received", "whatsapp.reaction_received"].includes(eventType) && !anyInboundContactAllowed(resolveRemoteContactIds(parsed, "whatsapp"), allowedContactIds)) return { kind: "whatsapp" };
      await handlers.onWhatsApp?.(parsed as Record<string, any>);
      return { kind: "whatsapp" };
    }
    if (eventType.startsWith("slack.")) {
      await handlers.onSlack?.(parsed as Record<string, any>);
      return { kind: "slack" };
    }
    if ("companion" in parsed && parsed.companion != null && ["message.received", "text.received", "imessage.received"].includes(eventType)) {
      if (!handlers.onCompanion) throw new Error("Companion mode requires a compatible receiver.");
      const kind = eventType === "message.received" ? "mail" : eventType === "text.received" ? "text" : "imessage";
      await handlers.onCompanion(parsed);
      return { kind };
    }
    if (eventType.startsWith("message.")) {
      const contactIds = resolveRemoteContactIds(parsed, "mail");
      if (!anyInboundContactAllowed(contactIds, allowedContactIds)) {
        return { kind: "mail" };
      }
      await handlers.onMail?.(parsed as MailWebhookPayload);
      return { kind: "mail" };
    }
    if (eventType.startsWith("text.")) {
      const contactIds = resolveRemoteContactIds(parsed, "text");
      if (!anyInboundContactAllowed(contactIds, allowedContactIds)) {
        return { kind: "text" };
      }
      await handlers.onText?.(parsed as TextWebhookPayload);
      return { kind: "text" };
    }
    if (eventType.startsWith("imessage.")) {
      const contactIds = resolveRemoteContactIds(parsed, "imessage");
      if (!anyInboundContactAllowed(contactIds, allowedContactIds)) {
        return { kind: "imessage" };
      }
      await handlers.onIMessage?.(parsed as IMessageWebhookPayload);
      return { kind: "imessage" };
    }
    if (eventType.startsWith("a2a.")) {
      await handlers.onA2A?.(parsed as Record<string, unknown>);
      return { kind: "a2a" };
    }
    if (eventType.startsWith("computer.")) {
      await handlers.onComputer?.(parsed as Record<string, any>);
      return { kind: "computer" };
    }
    if (eventType === INBOUND_RECEIVED) {
      if (localDeliveryMode()) await handlers.onInboundEvent?.(parsed as Record<string, any>);
      return { kind: "inbound" };
    }
    if (eventType === "call.ended") {
      const contactIds = resolveRemoteContactIds(parsed, "call-ended");
      // Outbound calls were already authorized by allowedRecipients when
      // placed. Missing/unknown direction remains fail-safe as inbound.
      if (
        !isExplicitOutboundCallEnded(parsed) &&
        !anyInboundContactAllowed(contactIds, allowedContactIds)
      ) {
        return { kind: "call-ended" };
      }
      await handlers.onCallEnded?.(parsed as CallEndedWebhookPayload);
      return { kind: "call-ended" };
    }
    // Enveloped but not a known Inkbox event family — a forwarded external
    // event that happened to arrive signed (e.g. a CI escalation).
    await handlers.onExternal?.(parsed, { verified: true, requestId: meta?.requestId });
    return { kind: "external" };
  }
  if (!isFlatCallPayload(parsed)) {
    await handlers.onExternal?.(parsed, { verified: true, requestId: meta?.requestId });
    return { kind: "external" };
  }
  // Flat call payload. Check allowlist before consulting the handler so
  // disallowed callers always get a reject regardless of handler logic.
  const contactIds = resolveRemoteContactIds(parsed, "call");
  if (!anyInboundContactAllowed(contactIds, allowedContactIds)) {
    return { kind: "call", callDecision: { action: "reject" } };
  }
  const decision =
    (await handlers.onCall?.(parsed as PhoneIncomingCallWebhookPayload)) ?? {
      action: "reject" as const,
    };
  return { kind: "call", callDecision: decision };
}
