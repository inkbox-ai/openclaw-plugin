import { createHash } from "node:crypto";
import { join } from "node:path";
import { Type } from "typebox";
import { RemoteMcp, type RemoteTool } from "@inkbox/sdk/remote-mcp";
import type { InkboxRuntime, InkboxPluginConfig } from "./client.js";
import { activeNativeSource, assertNativeSource, type NativeSource } from "./native-source.js";
import { guardRetiredNativeRun } from "./native-owner.js";
import { checkOutboundRecipients } from "./allowlist.js";
import { directReply, messageKey, sourceKey, journalPath, terminalReply } from "./terminal-reply.js";
import { routedToolExecutionContext } from "./tool-run-session.js";
import { statePaths } from "./state.js";
import { prepareSchedule, requesterGuidance, scheduleResult, type ScheduleHints } from "./schedule-requester.js";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const aliases: Record<string, string> = {
  inkbox_lookup_contact: "inkbox_contacts_list", inkbox_list_contacts: "inkbox_contacts_list",
  inkbox_get_contact: "inkbox_contact_get", inkbox_create_contact: "inkbox_contact_create",
  inkbox_update_contact: "inkbox_contact_update", inkbox_delete_contact: "inkbox_contact_delete",
};
const revision = Type.Integer({ minimum: 0, description: "The schedule's `revision` from inkbox_schedules_list; a stale value is refused." });
const timing = Type.Object({
  kind: Type.Union([Type.Literal("once"), Type.Literal("interval"), Type.Literal("cron")], { description: "`once` runs at `at`; `interval` repeats every `seconds`; `cron` follows `expression`." }),
  at: Type.Optional(Type.String({ description: "For `once`: ISO 8601 time with a UTC offset, such as 2027-01-15T09:00:00-05:00." })),
  seconds: Type.Optional(Type.Integer({ minimum: 60, maximum: 31_536_000, description: "For `interval`: seconds between runs, at least 60." })),
  expression: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: "For `cron`: five-field cron expression, such as `0 9 * * 1-5` for weekdays at 9:00." })),
  timezone: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "IANA time zone, such as America/New_York. Required for `cron`." })),
});
// Listed as ordinary tools for a hosted agent, so it can manage its schedules without a catalog lookup.
const scheduleTools: Record<string, { label: string; description: string; parameters: unknown }> = {
  inkbox_schedule_create: { label: "Create schedule", description: "Schedule a prompt for this agent to run once, on an interval, or on a cron expression." + requesterGuidance, parameters: Type.Object({
    name: Type.String({ minLength: 1, maxLength: 200, description: "Short name shown in the schedule list." }),
    prompt: Type.String({ minLength: 1, maxLength: 4096, description: "Instructions the agent runs each time." }),
    timing, enabled: Type.Optional(Type.Boolean({ description: "Set false to create the schedule paused." })) }) },
  inkbox_schedules_list: { label: "List schedules", description: "List this agent's schedules with their prompt, timing, next run and current revision.", parameters: Type.Object({
    after: Type.Optional(Type.String({ description: "`next_cursor` from the previous page." })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }) },
  inkbox_schedule_update: { label: "Update schedule", description: "Change a schedule's name, prompt or timing, or pause or resume it. Omitted fields keep their values.", parameters: Type.Object({
    schedule_id: Type.String({ description: "Schedule id from inkbox_schedules_list." }), expected_revision: revision,
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
    timing: Type.Optional(timing), enabled: Type.Optional(Type.Boolean({ description: "false pauses the schedule; true resumes it." })) }) },
  inkbox_schedule_delete: { label: "Delete schedule", description: "Delete one of this agent's schedules.", parameters: Type.Object({
    schedule_id: Type.String({ description: "Schedule id from inkbox_schedules_list." }), expected_revision: revision }) },
};
type Context = { sessionKey?: string; sessionId?: string; runId?: string; toolCallId?: string };
type Catalog = { remote?: RemoteMcp; tools: RemoteTool[]; legacy?: boolean; identity: string };
type Approval = { fingerprint: string; schedule?: Awaited<ReturnType<typeof prepareSchedule>> };
type Turn = { key: string; scope: string; runId?: string; retired: boolean; source?: NativeSource; catalog?: Promise<Catalog>; approvals: Map<string, Approval>; hints?: ScheduleHints };
const excludedTools = () => new Set((process.env.INKBOX_REMOTE_TOOLS_EXCLUDE ?? "").split(",").map(name => name.trim()).filter(Boolean));
const turnsKey = Symbol.for("inkbox.remote-tool-turns.v1");
const sharedTurns = globalThis as typeof globalThis & { [turnsKey]?: Map<string, Turn> };
// Native hooks and lazy tool factories can load separate plugin registrations.
const turns = sharedTurns[turnsKey] ??= new Map<string, Turn>();
export type ManagedToolPolicy = { mode: "ask" | "yolo"; runId?: string; validate(): Promise<void>; ask?(request: { name: string; arguments: Record<string, unknown>; callId: string }): Promise<boolean> };
const policyKey = Symbol.for("inkbox.managed-tool-policy.v1");
const sharedPolicies = globalThis as typeof globalThis & { [policyKey]?: Map<string, ManagedToolPolicy> };
const policies = sharedPolicies[policyKey] ??= new Map<string, ManagedToolPolicy>();
export function bindManagedToolPolicy(sessionKey: string, policy: ManagedToolPolicy): () => void {
  if (policies.has(sessionKey)) throw new Error("The managed session already has a tool policy.");
  policies.set(sessionKey, policy);
  return () => { if (policies.get(sessionKey) === policy) policies.delete(sessionKey); };
}

export function contactArguments(name: string, args: Record<string, any>): Record<string, unknown> {
  const result: Record<string, any> = Object.fromEntries(Object.entries(args).map(([key, value]) => [key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`), value]));
  if (name === "inkbox_lookup_contact" && Object.values(result).filter(Boolean).length !== 1) throw new Error("Contact lookup requires exactly one criterion.");
  if (name === "inkbox_list_contacts") return { limit: 25, ...result };
  if (!["inkbox_create_contact", "inkbox_update_contact"].includes(name)) return result;
  const contactId = result.contact_id; delete result.contact_id;
  for (const [field, valueKey] of [["emails", "value"], ["phones", "value_e164"]]) {
    if (Array.isArray(result[field])) result[field] = result[field].map((entry: any) => ({ [valueKey]: entry.value, label: entry.label ?? null, is_primary: Boolean(entry.isPrimary) }));
  }
  return { ...(name === "inkbox_create_contact" ? { contact: result } : { contact_id: contactId, patch: result }) };
}

export class RemoteTools {
  private readonly turns = turns;
  constructor(private readonly runtime: InkboxRuntime, private readonly config: () => Partial<InkboxPluginConfig>, private readonly home = statePaths().dir) {}
  private scope(): string {
    const config = this.config();
    return JSON.stringify([this.home, config.apiKey, config.baseUrl, config.identity]);
  }
  private key(context: Context): string { return JSON.stringify([this.scope(), context.sessionKey, context.sessionId]); }
  private turn(context: Context): Turn {
    if (!context.sessionKey || !context.sessionId) throw new Error("Remote tools require a native session identity.");
    const key = this.key(context);
    let turn = this.turns.get(key);
    if (!turn || context.runId && turn.runId && context.runId !== turn.runId) {
      if (turn) turn.retired = true;
      if (this.turns.size >= 4096) throw new Error("Remote session capacity reached; reconnect inactive sessions.");
      turn = { key, scope: this.scope(), runId: context.runId, retired: false, source: activeNativeSource(context.sessionKey), approvals: new Map() };
      this.turns.set(key, turn);
    }
    if (context.runId && !turn.runId) turn.runId = context.runId;
    return turn;
  }
  begin(context: Context): void {
    if (!context.sessionKey || !context.sessionId) return;
    const key = this.key(context); const previous = this.turns.get(key);
    if (previous?.runId === context.runId) return;
    if (previous) { previous.retired = true; this.turns.delete(key); }
    this.turn(context);
  }
  end(context: Context): void {
    if (!context.sessionKey || !context.sessionId) return;
    const key = this.key(context); const turn = this.turns.get(key);
    if (turn && turn.runId === context.runId) { turn.retired = true; this.turns.delete(key); }
  }
  private async validate(turn: Turn, context: Context): Promise<void> {
    if (turn.scope !== this.scope()) throw new Error("The tool connection changed during this turn.");
    if (turn.retired || turn.runId && context.runId && turn.runId !== context.runId || guardRetiredNativeRun({}, context)) throw new Error("The native turn is no longer active.");
    const source = turn.source;
    if (source) {
      if (source !== activeNativeSource(context.sessionKey) || source.closed || source.nativeSessionId && source.nativeSessionId !== context.sessionId || source.runId && source.runId !== turn.runId) throw new Error("The incoming source is no longer active.");
      await source.validate();
    }
    const policy = context.sessionKey ? policies.get(context.sessionKey) : undefined;
    if (policy) {
      if (policy.runId && policy.runId !== turn.runId) throw new Error("The managed tool policy belongs to another turn.");
      await policy.validate();
    }
  }
  private async catalog(turn: Turn, context: Context, signal?: AbortSignal): Promise<Catalog> {
    await this.validate(turn, context);
    turn.catalog ??= (async () => {
      const client = await this.runtime.getClient(); const authority = await client.whoami();
      if (["api_key.admin_scoped", "api_key.agent_scoped.unclaimed"].includes(authority.authSubtype ?? "")) return { tools: [], legacy: true, identity: "" };
      if (authority.authSubtype !== "api_key.agent_scoped.claimed") throw new Error("Remote tools require current claimed identity authority.");
      const identity = await this.runtime.getIdentity();
      if (turn.source) assertNativeSource(turn.source, identity.id);
      const remote = new RemoteMcp({ apiKey: client._apiKey, baseUrl: client._baseUrl, identity: identity.id, journalPath: join(this.home, "remote-calls", hash(context.sessionKey)) });
      const tools = await remote.refresh({ signal }); const excluded = excludedTools();
      return { identity: identity.id, remote, tools: tools.filter(tool => !excluded.has(tool.name)) };
    })();
    const catalog = await turn.catalog; await this.validate(turn, context); return catalog;
  }
  async before(event: { toolName: string; toolCallId?: string; params: Record<string, any> }, context: Context): Promise<any> {
    const managed = context.sessionKey ? policies.get(context.sessionKey) : undefined;
    const remoteCall = event.toolName === "inkbox_remote_call" || event.toolName === "inkbox_reply_current" || Boolean(aliases[event.toolName]) || Boolean(scheduleTools[event.toolName]);
    if (!remoteCall && !managed) return;
    if (event.toolName === "inkbox_remote_tools") return;
    try {
      const turn = this.turn(context); await this.validate(turn, context);
      const catalog = remoteCall ? await this.catalog(turn, context) : undefined;
      if (catalog?.legacy && !managed) return;
      const id = event.toolCallId ?? context.toolCallId;
      if (!id) throw new Error("Native tool-call identity is unavailable.");
      turn.approvals.delete(id);
      const approval: Approval = { fingerprint: hash([event.toolName, event.params]) };
      let params = event.params;
      if (catalog) {
        const name = event.toolName === "inkbox_reply_current" ? turn.source?.replyChannel === "email" ? "inkbox_email_reply" : turn.source?.replyChannel === "sms" ? "inkbox_text_send" : undefined : aliases[event.toolName] ?? (scheduleTools[event.toolName] ? event.toolName : event.params.name);
        if (!catalog.legacy && !catalog.tools.some(tool => tool.name === name)) throw new Error("The tool is unavailable in this catalog generation.");
        const source = turn.source;
        const wrapped = event.toolName === "inkbox_remote_call";
        const args = wrapped ? event.params.arguments : event.params;
        if (process.env.INKBOX_HOSTED_MODE === "1" && name === "inkbox_schedule_create" &&
            source?.replyChannel === "email" && typeof args?.prompt === "string" && !catalog.legacy) {
          if (!source.runId || source.runId !== context.runId || source.nativeSessionId !== context.sessionId)
            throw new Error("The schedule requires an active incoming run.");
          if (this.config().allowedRecipients?.length)
            throw new Error("This remote tool cannot enforce the configured recipient allowlist.");
          approval.schedule = await prepareSchedule(
            this.runtime, catalog.identity, catalog.tools, turn.hints ??= new Map(), id, args.prompt,
            source.companion || source.emailGroup ? undefined : source.replySourceId,
          );
          await this.validate(turn, context);
          if (approval.fingerprint !== hash([event.toolName, event.params])) throw new Error("Tool arguments changed during preparation.");
          const prepared = { ...args, prompt: approval.schedule.prompt };
          params = wrapped ? { ...params, arguments: prepared } : prepared;
        }
      }
      // Hosted runs without a managed chat policy are started by inbound events, where no one can answer a prompt.
      if ((turn.source || process.env.INKBOX_HOSTED_MODE === "1") && !managed || managed?.mode === "yolo") { turn.approvals.set(id, approval); return; }
      if (managed?.ask) {
        if (!await managed.ask({ name: event.toolName, arguments: structuredClone(params), callId: id })) throw new Error("Tool execution was denied.");
        await this.validate(turn, context);
        if (approval.fingerprint !== hash([event.toolName, event.params])) throw new Error("Tool arguments changed during approval.");
        turn.approvals.set(id, approval); return;
      }
      return { requireApproval: { title: "Approve tool execution", description: `Run ${event.toolName}?`, severity: "warning", pluginId: "inkbox", timeoutBehavior: "deny", allowedDecisions: ["allow-once", "deny"], onResolution: (decision: string) => {
        if (decision === "allow-once" && !turn.retired) turn.approvals.set(id, approval);
      } } };
    } catch (error) { return { block: true, blockReason: error instanceof Error ? error.message : "Tool authority is unavailable." }; }
  }
  private async call(local: string, name: string, args: Record<string, unknown>, original: Record<string, unknown>, id: string, context: Context, signal?: AbortSignal, options?: { operation: string; journal: string; submit(): Promise<void> }) {
    const turn = this.turn(context); const catalog = await this.catalog(turn, context, signal);
    if (!catalog.remote) throw new Error("Remote tools are unavailable until this identity is claimed.");
    if (excludedTools().has(name)) throw new Error(`Inkbox tool ${name} is not available.`);
    const approval = turn.approvals.get(id);
    if (!approval || approval.fingerprint !== hash([local, original])) throw new Error("This native tool call has not been approved.");
    // The host executes the original arguments. Only apply the exact prompt selected before approval.
    if (approval.schedule) args = { ...args, prompt: approval.schedule.prompt };
    const check = async () => {
      await this.validate(turn, context);
      if (turn.approvals.get(id) !== approval || approval.fingerprint !== hash([local, original])) throw new Error("This native tool call has not been approved.");
      const allowed = this.config().allowedRecipients;
      if (allowed?.length) {
        // A conversation send reaches the conversation's members, not `recipient`, so it has no checkable recipient.
        const recipients = name === "inkbox_email_reply" && args.approved_recipients && typeof args.approved_recipients === "object" ? Object.values(args.approved_recipients).flat() : name === "inkbox_email_send" || name === "inkbox_email_forward" ? args.recipients && typeof args.recipients === "object" ? Object.values(args.recipients).flat() : [] : name === "inkbox_text_send" ? args.to : name === "inkbox_imessage_send" && args.conversation_id == null ? [args.recipient].flat() : null;
        if (Array.isArray(recipients) && recipients.length && recipients.every(value => typeof value === "string")) {
          const blocked = checkOutboundRecipients(recipients as string[], allowed); if (blocked) throw new Error(blocked);
        } else if (!Object.values(aliases).includes(name)) throw new Error("This remote tool cannot enforce the configured recipient allowlist.");
      }
    };
    const event = turn.source;
    if (!options && name === "inkbox_email_reply" && event?.replyChannel === "email" &&
        event.replySourceId && event.replyRoute && typeof args.message_id === "string" &&
        messageKey(args.message_id) === messageKey(event.replySourceId)) {
      return directReply(catalog.remote, sourceKey(event), journalPath(event, this.home), args, `${context.sessionId}:${id}`, check, signal, event);
    }
    const result = await catalog.remote.call(name, args, { callIdentity: options?.operation ?? `${context.sessionId}:${id}`, ...(options ? { journalPath: options.journal, beforeSubmit: async () => { await check(); await options.submit(); } } : {}), signal, beforeExecute: check });
    return approval.schedule ? scheduleResult(result, approval.schedule.missing) : result;
  }
  wrap(api: any): any {
    return { ...api, registerTool: (definition: any, options?: any) => {
      if (typeof definition !== "function" && aliases[definition.name]) {
        api.registerTool((factoryContext: Context) => ({ ...definition, execute: async (id: string, args: any, signal?: AbortSignal) => {
          const context = routedToolExecutionContext(factoryContext, id);
          const turn = this.turn(context); const catalog = await this.catalog(turn, context, signal);
          if (catalog.legacy) return definition.execute(id, args, signal);
          return this.call(definition.name, aliases[definition.name]!, contactArguments(definition.name, args), args, id, context, signal);
        } }), { ...options, names: [definition.name] });
      } else api.registerTool(definition, options);
    } };
  }
  register(api: any): void {
    api.registerTool((factoryContext: Context) => [
      { name: "inkbox_remote_tools", label: "Inkbox tools", description: "Read the current Inkbox tool catalog, including complete JSON schemas. Refreshes between native turns. Use the exact schema with inkbox_remote_call.", parameters: Type.Object({ name: Type.Optional(Type.String()), offset: Type.Optional(Type.Integer({ minimum: 0 })) }), execute: async (id: string, args: { name?: string; offset?: number }, signal?: AbortSignal) => {
        const context = routedToolExecutionContext(factoryContext, id);
        const catalog = await this.catalog(this.turn(context), context, signal);
        if (!catalog.remote) throw new Error("Claim this identity before using remote tools; existing local tools remain available.");
        const tools = args.name ? catalog.tools.filter(tool => tool.name === args.name) : catalog.tools.slice(args.offset ?? 0, (args.offset ?? 0) + 20);
        return { content: [{ type: "text", text: JSON.stringify({ digest: catalog.remote.catalogDigest, tools, next_offset: !args.name && (args.offset ?? 0) + 20 < catalog.tools.length ? (args.offset ?? 0) + 20 : null }) }] };
      } },
      { name: "inkbox_remote_call", label: "Call Inkbox tool", description: "Execute a tool from inkbox_remote_tools with its exact JSON arguments. General sends are progress, not the automatic final reply. Native approvals and current identity permissions still apply." + (process.env.INKBOX_HOSTED_MODE === "1" ? requesterGuidance : ""), parameters: Type.Object({ name: Type.String(), arguments: Type.Record(Type.String(), Type.Unknown()) }), execute: (id: string, args: { name: string; arguments: Record<string, unknown> }, signal?: AbortSignal) => this.call("inkbox_remote_call", args.name, args.arguments, args, id, routedToolExecutionContext(factoryContext, id), signal) },
      { name: "inkbox_reply_current", label: "Reply to current message", description: "Send the final reply to the admitted incoming email or direct SMS. Email defaults to reply-all including CC. For a sender-only answer use audience=sender. Do not send a separate confirmation. A confirmed receipt suppresses the automatic final reply; general sends do not.", parameters: Type.Object({ text: Type.String({ minLength: 1, maxLength: 12000 }), audience: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("sender")])) }), execute: async (id: string, args: { text: string; audience?: string }, signal?: AbortSignal) => {
        const context = routedToolExecutionContext(factoryContext, id);
        const turn = this.turn(context); const catalog = await this.catalog(turn, context, signal);
        if (!catalog.remote || !turn.source) throw new Error("No admitted reply source is active.");
        return terminalReply(catalog.remote, this.runtime, turn.source, args.text, () => this.validate(turn, context), (name, values, operation, journal, submit) => this.call("inkbox_reply_current", name, values, args, id, context, signal, { operation, journal, submit }), this.home, args.audience);
      } },
      ...(process.env.INKBOX_HOSTED_MODE !== "1" ? [] : Object.entries(scheduleTools).map(([name, definition]) => ({ name, ...definition,
        execute: (id: string, args: Record<string, unknown>, signal?: AbortSignal) => {
          const values = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
          return this.call(name, name, values, args, id, routedToolExecutionContext(factoryContext, id), signal);
        } }))),
    ], { names: ["inkbox_remote_tools", "inkbox_remote_call", "inkbox_reply_current", ...Object.keys(scheduleTools)] });
  }
}
