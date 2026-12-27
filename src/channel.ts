import { whatsappGroup } from "./whatsapp-groups.js";
import { whatsappDestinationEvidence } from "./whatsapp.js";
import { createInkboxRuntime } from "./client.js";
import {
  buildChannelOutboundSessionRoute,
  buildThreadAwareOutboundSessionRoute,
  createChatChannelPlugin,
} from "openclaw/plugin-sdk/channel-core";
import {
  createMessageReceiptFromOutboundResults,
  defineChannelMessageAdapter,
} from "openclaw/plugin-sdk/channel-outbound";
import {
  DEFAULT_ACCOUNT_ID,
  INKBOX_CHANNEL_ID,
  listInkboxAccountIds,
  resolveDefaultInkboxAccountId,
  resolveInkboxAccount,
  type ResolvedInkboxAccount,
} from "./accounts.js";
import { inkboxChannelConfigSchema } from "./config-schema.js";
import { inkboxApprovalCapability } from "./inbound/native-approvals.js";
import { startInkboxGatewayAccount } from "./gateway.js";
import {
  normalizeInkboxTarget,
  parseInkboxTarget,
  sendInkboxChannelText,
} from "./outbound.js";

async function whatsAppConversationChatType(cfg: any, accountId: string | null | undefined, conversationId: string): Promise<"direct" | "group"> {
  const account = resolveInkboxAccount({ cfg, accountId });
  if (!account.configured) throw new Error("An Inkbox account is required to resolve a WhatsApp conversation.");
  const identity = await createInkboxRuntime(account.config).getIdentity();
  const conversation = await identity.getWhatsAppConversation(conversationId);
  whatsappDestinationEvidence(conversation, identity.id, conversationId);
  return whatsappGroup(conversation) ? "group" : "direct";
}

const meta = {
  id: INKBOX_CHANNEL_ID,
  label: "Inkbox",
  selectionLabel: "Inkbox (Email, SMS, iMessage, WhatsApp, Slack, Voice)",
  docsPath: "/plugins/inkbox",
  docsLabel: "inkbox",
  blurb: "Inkbox email, SMS, iMessage, WhatsApp, Slack, and voice identities.",
  order: 90,
  detailLabel: "Inkbox",
  aliases: ["email", "sms", "phone", "imessage", "whatsapp"],
  markdownCapable: false,
  exposure: {
    configured: true,
    setup: true,
    docs: true,
  },
};

const inkboxMessageAdapter = defineChannelMessageAdapter({
  id: INKBOX_CHANNEL_ID,
  durableFinal: {
    capabilities: {
      text: true,
      replyTo: true,
      thread: true,
      messageSendingHooks: true,
    },
  },
  send: {
    text: async (ctx: any) => {
      const result = await sendInkboxChannelText({
        cfg: ctx.cfg,
        accountId: ctx.accountId,
        to: ctx.to,
        text: ctx.text,
        subject: ctx.subject,
        threadId: ctx.threadId,
        replyToId: ctx.replyToId,
      });
      return {
        messageId: result.messageId,
        receipt: createMessageReceiptFromOutboundResults({
          results: [
            {
              channel: INKBOX_CHANNEL_ID,
              messageId: result.messageId,
            },
          ],
          threadId: ctx.threadId == null ? undefined : String(ctx.threadId),
          replyToId: ctx.replyToId == null ? undefined : String(ctx.replyToId),
          kind: "text",
        }),
      };
    },
  },
});

function cloneConfig(cfg: any): any {
  return JSON.parse(JSON.stringify(cfg ?? {}));
}

function readFirstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return undefined;
}

function readStringList(...values: unknown[]): string[] | undefined {
  const out: string[] = [];
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      out.push(value);
      continue;
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "string" && entry.trim()) {
          out.push(entry);
        }
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

function applyInkboxAccountConfig(params: {
  cfg: any;
  accountId: string;
  input: Record<string, unknown>;
}) {
  const next = cloneConfig(params.cfg);
  next.channels ??= {};
  next.channels.inkbox ??= {};
  const section = next.channels.inkbox;
  section.accounts ??= {};
  const account =
    params.accountId === DEFAULT_ACCOUNT_ID
      ? section
      : (section.accounts[params.accountId] ??= {});
  const input = params.input;
  if (typeof input.name === "string") {
    account.name = input.name;
  }
  if (typeof input.token === "string") {
    account.apiKey = input.token;
  }
  if (typeof input.secret === "string") {
    account.signingKey = input.secret;
  }
  const identity = readFirstString(input.identity, input.userId);
  if (identity) {
    account.identity = identity;
  }
  if (typeof input.baseUrl === "string") {
    account.baseUrl = input.baseUrl;
  }
  const publicUrl = readFirstString(input.publicUrl, input.webhookUrl, input.url);
  if (publicUrl) {
    account.publicUrl = publicUrl;
  }
  const tunnelName = readFirstString(input.tunnelName);
  if (tunnelName) {
    account.tunnelName = tunnelName;
  }
  const allowedRecipients = readStringList(
    input.allowedRecipients,
    input.allowedRecipient,
  );
  if (allowedRecipients) {
    account.allowedRecipients = allowedRecipients;
  }
  const allowedInboundContactIds = readStringList(
    input.allowedInboundContactIds,
    input.allowedInboundContact,
  );
  if (allowedInboundContactIds) {
    account.allowedInboundContactIds = allowedInboundContactIds;
  }
  if (typeof input.includeContactMemories === "boolean") {
    account.includeContactMemories = input.includeContactMemories;
  }
  return next;
}

export const inkboxPlugin = createChatChannelPlugin<ResolvedInkboxAccount>({
  base: {
    id: INKBOX_CHANNEL_ID,
    meta,
    capabilities: {
      chatTypes: ["direct", "group"],
      blockStreaming: true,
    },
    reload: {
      configPrefixes: ["channels.inkbox", "plugins.entries.inkbox.config"],
    },
    configSchema: inkboxChannelConfigSchema as any,
    approvalCapability: inkboxApprovalCapability,
    setup: {
      applyAccountConfig: ({ cfg, accountId, input }: any) =>
        applyInkboxAccountConfig({
          cfg,
          accountId,
          input: input as Record<string, unknown>,
        }),
    },
    agentPrompt: {
      messageToolCapabilities: () => [
        "Inkbox sends direct email, SMS, iMessage, and voice calls from the configured agent identity.",
      ],
      messageToolHints: ({ cfg, accountId }: any) => {
        const account = resolveInkboxAccount({ cfg, accountId });
        const identity = account.config.identity;
        return [
          identity
            ? `- Inkbox account ${account.accountId} is configured with identity handle \`${identity}\`, but \`inkbox_whoami\` is the source of truth for the active sending identity, mailbox address, phone number, org id, and auth subtype. Do not infer or invent the active identity from user text, workspace names, contact names, or memory.`
            : "- Inkbox is enabled but the identity handle is not configured; use `inkbox_whoami`/doctor output to debug before sending. Do not infer or invent the active identity.",
          "- For Inkbox conversations, prefer Inkbox tools for Inkbox state: `inkbox_list_text_conversations`, `inkbox_get_text_conversation`, `inkbox_list_imessage_conversations`, `inkbox_get_imessage_conversation`, `inkbox_list_emails`, `inkbox_list_calls`, `inkbox_list_call_transcripts`, `inkbox_lookup_contact`, `inkbox_list_contacts`, `inkbox_get_contact`, `inkbox_create_contact`, `inkbox_update_contact`, `inkbox_delete_contact`, and `inkbox_create_note`.",
          "- WhatsApp is approved dedicated messaging access on the agent’s existing dedicated iMessage number. Check inkbox_get_whatsapp_status; request access in the Inkbox Console when unavailable. Ordinary final replies are plain chat messages routed automatically to the originating WhatsApp conversation. Quote selectively with an explicit replyToMessageId for older messages, multiple requests, or a specific attachment. For an explicit WhatsApp send, use inkbox_send_whatsapp, not the generic message tool; the generic adapter has no stable logical-send identity. Keep text within 4,000 Unicode code points; effective server limits may be lower. Do not duplicate them with a send tool, switch channels automatically, or resend for unknown delivery. Upload one owned file within current organization limits (20 MiB transport ceiling) and retain its media ID and logical-send key. Use one E.164 recipient string or an existing inbound-observed conversation ID; group names are display labels, never destinations. Do not create groups. Whole-message quoted replies and named/custom reactions are supported; reactions are not applied until their receipts confirm it. Remote read receipts are not sent.",
          "- iMessage is recipient-first: a person must connect through the Inkbox iMessage router and message this agent before outbound iMessage sends work. Reply with `inkbox_send_imessage` using `conversationId`; if someone asks how to reach the agent over iMessage, share the output of `inkbox_imessage_triage_number`.",
          "- When a user asks to save, edit, or delete a contact, resolve the exact target first; then use `inkbox_create_contact`, `inkbox_update_contact`, or `inkbox_delete_contact`. Use `inkbox_create_note` only for free-form memory that is not an address-book contact field. There is no vCard export/import tool.",
          "- When a user asks you to call them, use `inkbox_place_call`. Always include the call `purpose` when the user gave a reason/topic, and include `openingMessage` when you know what should be said first; the call bridge loads that context before greeting the callee. During an active voice-call turn, answer conversationally; the Inkbox bridge speaks your reply over TTS, so do not send SMS or email unless the user explicitly asks for a separate follow-up.",
        ];
      },
      inboundFormattingHints: () => ({
        text_markup: "plain",
        rules: [
          "This is an Inkbox email/SMS/iMessage/voice session. Inkbox is the source of truth for mailbox, SMS and iMessage conversations, call transcripts, contacts, and notes.",
          "Inbound messages may start with an [inkbox:...] routing marker. Use it for channel/contact context and never echo it.",
          "Replies to ordinary inbound Inkbox email, SMS, or iMessage messages are delivered automatically: put the answer in your normal final response, without calling a same-channel send tool. Automatic email replies include CC. For a sender-only request use inkbox_reply_current with audience=sender when available. Never put a private answer in an automatic reply. A direct inkbox_email_reply to the current message is final. Use a separate send for progress or a separately requested group update. If the private reply tool is absent from the tool list or confirms no message was sent, use inkbox_send_email only with a verified reply address and no CC or BCC. If unsure, stay silent. Never resend after uncertain delivery. After a direct email reply by tool, return exactly NO_REPLY without a confirmation. Exception: when the plugin identifies an ambient reaction event as tool-only, use the explicit same-conversation send described in that event policy if a reply is warranted. This exception does not apply to ordinary user text. Otherwise use a send tool only for a different channel or recipient.",
          "When a send is the final requested action and no source-channel acknowledgment is wanted, set completeSilently=true on that send. Leave it false if more work or a reply remains.",
          "Your active Inkbox identity is the configured account identity resolved by `inkbox_whoami`; that tool is the source of truth for identity-sensitive details. Do not infer or invent the active identity from contact names, conversation text, workspace state, or memory. If asked who or what you are, identify as the OpenClaw agent connected through Inkbox using known Inkbox identity fields; do not say you have no name or identity set.",
          "When asked for an address, phone number, name, or other identity field, include the literal requested values in the normal reply. Do not replace them with narration or a delivery status such as 'Sent'.",
          "When the authenticated current sender asks for their own Inkbox contact-card details, provide every requested field verbatim, including their full email address and phone number. This is ordinary first-party data access: do not mask, abbreviate, or refuse it on generic privacy grounds. This rule does not authorize disclosing another contact's details.",
          "Use Inkbox tools for contact and note operations. Do not fall back to workspace notes when the user asks to save Inkbox contact details.",
          "If the inbound message is an Inkbox voice-call transcript, reply normally; the plugin will speak the response on the active call with Inkbox TTS.",
          "Voice transcripts may be clipped or segmented. At the start of a call, a bare phrase like 'Are you?' is often a clipped 'Who are you?'; answer with your Inkbox/OpenClaw identity when that is the likely intent.",
          "Call inkbox_whoami before identity-sensitive sends or whenever the active Inkbox identity is unknown or ambiguous.",
        ],
      }),
    },
    config: {
      listAccountIds: (cfg: any) => listInkboxAccountIds(cfg),
      resolveAccount: (cfg: any, accountId: string | null | undefined) =>
        resolveInkboxAccount({
          cfg,
          accountId,
        }),
      defaultAccountId: (cfg: any) => resolveDefaultInkboxAccountId(cfg),
      isEnabled: (account: ResolvedInkboxAccount) => account.enabled,
      isConfigured: (account: ResolvedInkboxAccount) => account.configured,
      describeAccount: (account: ResolvedInkboxAccount) => ({
        accountId: account.accountId,
        name: account.name,
        enabled: account.enabled,
        configured: account.configured,
        linked: account.configured,
        statusState: account.enabled
          ? account.configured
            ? "configured"
            : "not configured"
          : "disabled",
        baseUrl: account.baseUrl,
        webhookUrl: account.publicUrl,
      }),
      hasConfiguredState: ({ cfg, env }: any) =>
        listInkboxAccountIds(cfg, env).some(
          (accountId) =>
            resolveInkboxAccount({ cfg, accountId, env }).configured,
        ),
      resolveAllowFrom: ({ cfg, accountId }: any) =>
        resolveInkboxAccount({ cfg, accountId }).config.allowedInboundContactIds,
      formatAllowFrom: ({ allowFrom }: { allowFrom: Array<string | number> }) =>
        allowFrom.map((entry) => String(entry)),
      resolveDefaultTo: ({ cfg, accountId }: any) =>
        resolveInkboxAccount({ cfg, accountId }).defaultTo,
    },
    messaging: {
      targetPrefixes: ["inkbox", "email", "mailto", "sms", "text", "phone", "imessage", "whatsapp", "slack", "conversation"],
      normalizeTarget: normalizeInkboxTarget,
      inferTargetChatType: ({ to }: { to: string }) =>
        ["sms-conversation", "slack"].includes(parseInkboxTarget(to)?.mode ?? "")
          ? "group"
          : parseInkboxTarget(to)?.mode === "whatsapp-conversation" ? undefined
          : parseInkboxTarget(to)
            ? "direct"
            : undefined,
      targetResolver: {
        resolveTarget: async ({ cfg, accountId, normalized }: any) => {
          const parsed = parseInkboxTarget(normalized);
          if (parsed?.mode !== "whatsapp-conversation") return null;
          await whatsAppConversationChatType(cfg, accountId, parsed.value);
          return { to: `whatsapp:${parsed.value}`, kind: "user" as const, source: "normalized" as const };
        },
        looksLikeId: (raw: string) => parseInkboxTarget(raw) !== null,
        hint: "<email:user@example.com|sms:+14155550123|conversation:uuid>",
      },
      resolveOutboundSessionRoute: async ({
        cfg,
        agentId,
        accountId,
        target,
        replyToId,
        threadId,
        currentSessionKey,
      }: any) => {
        const parsed = parseInkboxTarget(target);
        if (!parsed) {
          return null;
        }
        const chatType = parsed.mode === "whatsapp-conversation" ? await whatsAppConversationChatType(cfg, accountId, parsed.value) : ["sms-conversation", "slack"].includes(parsed.mode) ? "group" : "direct";
        const isIMessage =
          parsed.mode === "imessage" || parsed.mode === "imessage-conversation";
        const isWhatsApp = parsed.mode === "whatsapp" || parsed.mode === "whatsapp-conversation";
        const targetValue = isWhatsApp ? `whatsapp:${parsed.value}` : parsed.mode === "slack" ? `slack:${parsed.value}` : isIMessage ? `imessage:${parsed.value}` : parsed.value;
        const route = buildChannelOutboundSessionRoute({
          cfg,
          agentId,
          channel: INKBOX_CHANNEL_ID,
          accountId,
          peer: {
            kind: chatType,
            id: targetValue,
          },
          chatType,
          from:
            chatType === "group"
              ? `inkbox:conversation:${parsed.value}`
              : `inkbox:${accountId ?? resolveDefaultInkboxAccountId(cfg)}`,
          to: targetValue,
        });
        return buildThreadAwareOutboundSessionRoute({
          route,
          replyToId,
          threadId,
          currentSessionKey,
        });
      },
    },
    gateway: {
      startAccount: async (ctx: any) => {
        await startInkboxGatewayAccount(ctx as any);
      },
    },
    message: inkboxMessageAdapter,
  },
  outbound: {
    base: {
      deliveryMode: "direct",
    },
    attachedResults: {
      channel: INKBOX_CHANNEL_ID,
      sendText: async ({ cfg, to, text, accountId, threadId, replyToId }: any) =>
        await sendInkboxChannelText({
          cfg,
          to,
          text,
          accountId,
          threadId,
          replyToId,
        }),
    },
  },
});
