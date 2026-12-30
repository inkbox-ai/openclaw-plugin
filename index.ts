import { hostedEventModel } from "./src/hosted-model.js";
import { RemoteTools } from "./src/remote-tools.js";
import { recordInkboxReplyLifecycle } from "./src/reply-capture.js";
import { bindNativeSourceRun, guardNativeSourceTool, recordNativeSourceProgress } from "./src/native-source.js";
import { bindNativeOwner, settleNativeOwner, guardRetiredNativeRun } from "./src/native-owner.js";
import { bindSilentSendCaptureToRun, recordSilentSendModelStarted, replyRequiredParams, recordSilentSendBeforeToolCall, recordSilentSendAfterToolCall, reconcileSilentSendAgentEnd } from "./src/silent-send-capture.js";
import { conversationGate, conversationPrompt } from "./src/inbound/conversation.js";
import { bindNativeApprovalTurnToRun, markNativeConversationReset } from "./src/inbound/native-approvals.js";
import {
  defineChannelPluginEntry,
  type ChannelPlugin,
  type OpenClawPluginApi,
  type PluginRuntime,
} from "openclaw/plugin-sdk/channel-core";
import { createInkboxRuntime, type InkboxPluginConfig } from "./src/client.js";
import { inkboxPlugin } from "./src/channel.js";
import { registerInkboxPublicUrlInboundRoutes } from "./src/gateway.js";
import { listInkboxAccountIds, resolveInkboxAccount, resolveInkboxToolsConfig } from "./src/accounts.js";
import { registerSendEmail } from "./src/tools/send-email.js";
import { registerSendSms } from "./src/tools/send-sms.js";
import { registerWhatsAppTools } from "./src/tools/whatsapp.js";
import { registerSendIMessage } from "./src/tools/send-imessage.js";
import { registerForwardEmail } from "./src/tools/forward-email.js";
import { registerEmailReads } from "./src/tools/email-reads.js";
import { registerSmsReads } from "./src/tools/sms-reads.js";
import { registerIMessageReads } from "./src/tools/imessage-reads.js";
import { registerCallReads } from "./src/tools/call-reads.js";
import { registerContactTools } from "./src/tools/contacts.js";
import { registerNoteTools } from "./src/tools/notes.js";
import { registerContactRuleTools } from "./src/tools/contact-rules.js";
import { registerIdentityAccessTools } from "./src/tools/access.js";
import { registerVaultTools } from "./src/tools/vault.js";
import { registerSlackTools } from "./src/tools/slack.js";
import { registerWhoami } from "./src/tools/whoami.js";
import { registerA2ATools } from "./src/tools/a2a.js";
import { registerPlaceCall } from "./src/tools/place-call.js";
import { createVaultRuntime } from "./src/vault.js";
import { deriveConfiguredCallWebsocketUrl } from "./src/call-websocket.js";
import { registerInkboxHealthChecks } from "./src/health.js";
import {
  bindHostedSmsCaptureToRun,
  recordHostedModelCallEnded,
  recordHostedSmsAfterToolCall,
  recordHostedSmsBeforeToolCall,
} from "./src/hosted-call-tool-settlement.js";
import {
  bindA2AProgressActivityToRun,
  recordA2AProgressToolActivity,
} from "./src/a2a-progress-activity.js";
import { bindToolRunSession, releaseToolRunSession, routedToolContext } from "./src/tool-run-session.js";

type OpenClawChannelEntry = {
  id: string;
  name: string;
  description: string;
  configSchema: ChannelPlugin["configSchema"];
  register: (api: OpenClawPluginApi) => void;
  channelPlugin: ChannelPlugin;
  setChannelRuntime?: (runtime: PluginRuntime) => void;
};

// CLI registrar is lazy-imported via api.registerCli so we don't pay the
// commander/Inkbox SDK cost on every plugin load.

registerInkboxHealthChecks();

function registerInkboxCli(api: any): void {
  api.registerCli?.(
    async ({ program, config }: { program: any; config?: unknown }) => {
      const { registerInkboxCli } = await import("./src/cli.js");
      registerInkboxCli(program, {
        pluginConfig: api.pluginConfig,
        readCurrentConfig: () => api.runtime?.config?.current?.() ?? config,
      });
    },
    {
      descriptors: [
        {
          name: "inkbox",
          description: "Inkbox plugin commands (setup, doctor, whoami)",
          hasSubcommands: true,
        },
      ],
    },
  );
}

const remoteTools = new WeakMap<object, RemoteTools>();

function registerInkboxTools(api: any): void {
  const resolveCfg = () =>
    resolveInkboxToolsConfig({
      pluginConfig: api.pluginConfig,
      readCurrentConfig: () => api.runtime?.config?.current?.(),
    }) as Partial<InkboxPluginConfig>;
  const cfg = resolveCfg();
  if (!cfg.apiKey || !cfg.identity) {
    api.logger?.warn?.(
      "Inkbox plugin enabled but apiKey/identity missing; tools will return an error until configured. Set plugins.entries.inkbox.config or channels.inkbox.",
    );
  }

  const runtime = createInkboxRuntime(resolveCfg, api.logger);
  const remote = new RemoteTools(runtime, resolveCfg);
  remote.register(api);
  remoteTools.set(api, remote);
  api = remote.wrap(api);

  // Required outbound tools — registered without { optional: true } so they
  // light up as soon as the plugin is enabled. Recipient allowlist is
  // threaded through; when undefined, no filtering applies.
  registerWhatsAppTools(api, runtime, cfg.allowedRecipients);
  registerSendEmail(api, runtime, cfg.allowedRecipients);
  registerSendSms(api, runtime, cfg.allowedRecipients);
  registerSendIMessage(api, runtime, cfg.allowedRecipients, () => resolveCfg().imessageThreadedReplies === true);
  registerA2ATools(api, runtime, cfg.allowedRecipients);

  // Optional outbound tools — require explicit opt-in via tools.allow.
  registerForwardEmail(api, runtime, cfg.allowedRecipients);
  registerPlaceCall(api, runtime, cfg.allowedRecipients, () => {
    let currentCfg: unknown;
    try {
      currentCfg = api.runtime?.config?.current?.();
    } catch {
      currentCfg = undefined;
    }
    const account = resolveInkboxAccount({
      cfg: currentCfg,
      pluginConfig: api.pluginConfig,
    });
    const context = api.runtime?.channel?.runtimeContexts?.get?.({
      channelId: "inkbox",
      accountId: account.accountId,
      capability: "call-websocket",
    }) as { url?: string } | undefined;
    return context?.url ?? deriveConfiguredCallWebsocketUrl(account);
  }, () => {
    let currentCfg: unknown;
    try {
      currentCfg = api.runtime?.config?.current?.();
    } catch {
      currentCfg = undefined;
    }
    const account = resolveInkboxAccount({
      cfg: currentCfg,
      pluginConfig: api.pluginConfig,
    });
    return {
      voiceStack: account.config.voiceStack,
      voicemailDetection: account.config.voicemailDetection,
    };
  });

  // Read/lifecycle tools for email, SMS, and calls. Required tools light up
  // by default; optional ones (mark-read, raw text list/get) require opt-in.
  registerEmailReads(api, runtime);
  registerSmsReads(api, runtime);
  registerIMessageReads(api, runtime, () => resolveCfg().imessageThreadedReplies === true);
  registerCallReads(api, runtime);

  // Access-scoped contact + note tools. With an agent-scoped key the SDK
  // filters list/lookup/get to entries this identity has access to.
  registerContactTools(api, runtime);
  registerNoteTools(api, runtime);
  registerContactRuleTools(api, runtime);
  registerIdentityAccessTools(api, runtime);

  // Vault tools. All optional; user must opt in via tools.allow. Vault
  // unlock key is read once on first use from $INKBOX_OPENCLAW_VAULT_KEY (or a
  // custom env var when vault.keyEnvVar is configured).
  const vault = createVaultRuntime(runtime, {
    keyEnvVar: (cfg as any).vault?.keyEnvVar,
  });
  registerVaultTools(api, runtime, vault);

  // Diagnostic / introspection tools.
  registerWhoami(api, runtime);
  registerSlackTools(api, runtime, resolveCfg);
}


function registerHostedCallSettlementHooks(api: any): void {
  api.on("before_model_resolve", hostedEventModel);
  api.on("before_prompt_build", conversationPrompt);
  api.registerAgentEventSubscription({
    id: "inkbox-reply-outcomes",
    streams: ["lifecycle"],
    handle: recordInkboxReplyLifecycle,
  });
  if (api.registrationMode === "full") {
    api.registerHook(["command:new", "command:reset"], (event: any) => {
      markNativeConversationReset(api.runtime?.channel, listInkboxAccountIds(api.runtime?.config?.current?.()), event);
    }, { name: "inkbox-conversation-reset", description: "Clear captured group background context after an authorized session reset." });
  }
  api.on("message_sending", (event: any, context: any) => {
    if (context.channelId !== "inkbox") return;
    api.logger?.info?.(
      `Inkbox routed send shape: channel=inkbox chars=${typeof event.content === "string" ? event.content.length : 0}`,
    );
  });
  api.on("before_agent_run", async (event: any, context: any) => {
    const blocked = conversationGate(event, context);
    if (blocked) return blocked;
    bindToolRunSession(context);
    bindNativeSourceRun(event, context);
    const ownerDecision = await bindNativeOwner(event, context);
    if (ownerDecision) return ownerDecision;
    remoteTools.get(api)?.begin(context);
    bindNativeApprovalTurnToRun(api.runtime?.channel, listInkboxAccountIds(api.runtime?.config?.current?.()), event, context);
    bindHostedSmsCaptureToRun(event, context);
    bindSilentSendCaptureToRun(event, context);
    bindA2AProgressActivityToRun(event, context);
  });
  api.on("before_tool_call", async (event: any, hookContext: any) => {
    const context = routedToolContext(hookContext, event.toolCallId ?? hookContext.toolCallId);
    const sourceDecision = guardRetiredNativeRun(event, context) ?? guardNativeSourceTool(event, context);
    if (sourceDecision) return sourceDecision;
    const params = replyRequiredParams(event, context);
    if (params) event = { ...event, params };
    recordSilentSendBeforeToolCall(event, context);
    const decision = await recordHostedSmsBeforeToolCall(event, context);
    if (!decision?.block) {
      recordA2AProgressToolActivity(event, context);
      recordNativeSourceProgress(event, context);
      // Fixed metadata only: no recipients, bodies, or tool/error prose.
      if (["inkbox_send_sms", "inkbox_send_email", "message"].includes(event.toolName)) {
        const body = event.params?.text ?? event.params?.bodyText ?? event.params?.message;
        api.logger?.info?.(
          `Inkbox send tool shape: tool=${event.toolName} chars=${typeof body === "string" ? body.length : 0}`,
        );
      }
    }
    const policy = decision ?? await remoteTools.get(api)?.before(event, context);
    return policy ?? (params ? { params } : undefined);
  });
  api.on("model_call_started", recordSilentSendModelStarted);
  api.on("after_tool_call", recordSilentSendAfterToolCall);
  api.on("after_tool_call", (event: any, context: any) => recordNativeSourceProgress(event, context, true));
  api.on("agent_end", reconcileSilentSendAgentEnd);
  api.on("agent_end", (event: any, context: any) => {
    releaseToolRunSession(context);
    remoteTools.get(api)?.end(context);
    return settleNativeOwner(event, context);
  });
  api.on("after_tool_call", recordHostedSmsAfterToolCall);
  api.on("model_call_ended", recordHostedModelCallEnded);
}

const baseEntry: OpenClawChannelEntry = defineChannelPluginEntry({
  id: "inkbox",
  name: "Inkbox",
  description:
    "Adds Inkbox messaging and A2A tools (email, SMS, iMessage, voice) to OpenClaw",
  plugin: inkboxPlugin,
  registerCliMetadata: registerInkboxCli,
  registerFull(api: any) {
    registerInkboxTools(api);
    registerInkboxPublicUrlInboundRoutes(api);
  },
});

// Prepared model runs use discovery registries, not the active gateway's full
// registry. Keep hooks in every execution-capable registration mode. Wrapping
// the public entry works on the minimum host, before registerCapabilities existed.
const entry: OpenClawChannelEntry = {
  ...baseEntry,
  register(api) {
    baseEntry.register(api);
    if (["full", "discovery", "tool-discovery"].includes(api.registrationMode)) {
      registerHostedCallSettlementHooks(api);
    }
  },
};

export default entry;
