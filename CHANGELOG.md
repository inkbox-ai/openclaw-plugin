# Changelog

## 0.2.37 (unreleased)

Require Inkbox SDK 0.7.67 for consistent SMS consent errors and model selection.

## 0.2.36 (unreleased)

- Keep the original reply address for reminders scheduled from a direct email. Respect the selected model when an event resumes.

## 0.2.35 (unreleased)

- Choose sender-only delivery for final email replies with `inkbox_reply_current`. The default remains reply-all.
- A direct reply to the current email counts as the final answer. Use a separate send for progress updates.
- Retry a corrected email after a confirmed rejection. An uncertain send still suppresses automatic follow-ups.

## 0.2.34 (unreleased)

### Fixed

- Keep conversations going when OpenClaw summarizes a long turn after tool use.

## 0.2.33 (unreleased)

### Added

- Keep hosted conversation history separate from the live request and support scoped replies in isolated turns.

### Fixed

- Avoid reporting a webhook failure when a successful send intentionally ends the turn without a text reply.

## 0.2.32 (unreleased)

### Fixed

- Mark inbound turns that end in a rejected encrypted history replay as failed and keep the technical error out of the reply.

## 0.2.31 (unreleased)

### Fixed

- Keep the turn open after a send when the host requires a reply.

## 0.2.30 (unreleased)

### Added

- Add `INKBOX_REMOTE_TOOLS_EXCLUDE`, a comma-separated list of remote Inkbox tool names to hide. `inkbox_remote_tools` leaves listed tools out, and `inkbox_remote_call` and the contact compatibility tools refuse them. Unset or empty keeps the full catalog.
- When `INKBOX_HOSTED_MODE=1`, list `inkbox_schedule_create`, `inkbox_schedules_list`, `inkbox_schedule_update` and `inkbox_schedule_delete` as tools, so the agent can manage its own schedules without looking them up through `inkbox_remote_tools`.
- When `INKBOX_HOSTED_MODE=1`, Inkbox tools in a run started by an inbound message or event run without asking, since no one can answer an approval prompt there. Runs under a chat tool policy keep that policy, including Ask.

### Changed

- When Inkbox refuses a model call for an account reason (`included_credits_unavailable`, `included_credits_exhausted`, `spending_limit_reached`, `model_capacity_reserved`, `customer_model_key_rejected` or `customer_credits_exhausted`), the correspondent gets the matching message from the Inkbox SDK, saying the agent can't reply and what its owner needs to do, instead of the generic apology. This applies to plain and Companion turns. These refusals now settle as `model_auth_failed` for a rejected key and `model_quota_exceeded` for every other reason. Other model failures keep the generic apology, and error text is never sent.
- An inbound A2A task whose model call Inkbox refused for one of those account reasons fails with the matching SDK message instead of the generic reason. Other failures keep the generic reason.
- Require Inkbox SDK 0.7.54.

### Fixed

- A remote iMessage send with `conversation_id` reaches the conversation's members, not `recipient`, so it is refused while `allowedRecipients` is set, like other sends whose recipients cannot be checked.
- Inbound calls answered on the call WebSocket now honor `allowedInboundContactIds`. When the allowlist is set, an inbound call is closed before it is answered unless the caller resolves to a listed contact, and a caller with no contact is not answered. Calls the agent places, and deployments without the allowlist, are unchanged. Thanks to Jay Joshi for the report that led to this fix.

## 0.2.29 (unreleased)

- Handle `computer.created`, `computer.started`, `computer.stopped`, `computer.paused`, `computer.resumed`, `computer.failed` and `computer.deleted` events, delivered by a webhook subscription or as a hosted agent trigger. Each computer has its own session, keyed on `data.computer_id`, so repeat events for one computer share history and never join a contact's conversation. The turn names the event, computer ID, state and failure category; the agent's text reply is not sent anywhere. Webhook subscriptions are unchanged. A redelivered computer event with the same `id` is not run again.

## 0.2.28 (unreleased)

- Report a hosted Companion delivery whose native run ended because the model provider refused or could not serve it as `{ state: "failed", code }` from the delivery state, with `code` one of `model_quota_exceeded`, `model_auth_failed` or `model_unavailable`. The code is kept with the settled job, including its archived terminal receipt, so it survives a restart. Plain email, text and iMessage turns report the same way. When the provider refused the turn, the correspondent receives one short apology instead of the provider's error text. Run failures that cannot be classified keep their existing outcome and reply.

## 0.2.27 (unreleased)

- Use the matching native run's terminal outcome for automatic A2A replies. Runtime failures no longer complete tasks with an error banner; handled tool warnings preserve a successfully generated answer. A task whose message starts no run of its own (blocked, observe-only, or steered into another task's active run) now fails instead of staying `working`.
- Fall back to a generic progress update when the progress writer fails.
- Credential skill: on an Inkbox-hosted agent, direct users to save the vault unlock key as a Secret in the identity's Env vars tab instead of exporting it in a shell.
- Recognize Inkbox sends made through the host's deferred-tool wrapper in direct conversations on the main session. Hosts that report the nested call under a per-peer session key no longer cause a duplicate reply on the source channel or a post-call SMS correction attempt.

## 0.2.26 (unreleased)

- Wait for Slack voice-note transcripts like other channels: match `message.transcription_finished` by `data.message_id`, read the retained Slack message once after 60 seconds, and move the completion event onto the Slack webhook subscription so upgrades keep one subscription per event.
- Treat a Slack message delivered again under a different event id as the same request.

## 0.2.25 (unreleased)

- Add local delivery mode (`INKBOX_DELIVERY_MODE=local`): no tunnel, public route, or subscription changes; signature verification is unchanged and identities without a tunnel are supported.
- Handle `inbound.received` in local mode with the source's `agent` or `script` handler. Deliveries are written to a durable queue before they are acknowledged, deduplicated by `delivery_id` (a replay runs again), and resume after a restart. A failing script runs at most 5 times (retries after 10 s, 30 s, 2 min, 10 min); an agent turn runs at most once: a failed or interrupted turn is reported, never repeated, and a failed turn on script output does not run the script again. A script run counts toward the limit before it starts, so a restart never adds a sixth run. Failures are reported with the `delivery_id` and at most 2,000 characters of error text; the report is retried with capped backoff while the plugin runs and on every start until a 2xx, a 409 (stale delivery) or any other 4xx except 408 and 429. Script output is capped at 64 KiB of stdout (marked `(truncated)` when cut) and a 4 KiB stderr tail. Stopping an account closes its inbound queue: running scripts are killed and running turns aborted before the account can start again. The event requires a valid Inkbox signature.
- Each inbound source has its own session, keyed on the source ID. The queue holds at most 100 unfinished deliveries and 64 MiB; a delivery that does not fit is answered with 503 so the sender retries it later. Scripts and turns for one source run one at a time, so a turn's 30-minute limit never includes waiting behind another; a turn that does not finish within 30 minutes is aborted and reported. A queued record that cannot be read is kept and loaded again later, and a redelivery of it is answered with 503 until it loads; only a malformed record is discarded. A malformed event, including one without a source ID, is answered with 400 before it is acknowledged.
- Each agent turn for an `inbound.received` event gets the event on disk under `~/.inkbox/inbound/events/<delivery_id>/`, so a replay gets its own directory: `body` (the request body as received, base64 decoded to bytes, or the script's output) and `request.json` (event and delivery IDs, method, query, headers, raw content type, body encoding and size, and signature status), in a 0700 directory with 0600 files. The message gives the source, signature status, received time, media type (parameters dropped; `unknown` when malformed), request body size and the directory's absolute path. The body always follows an untrusted-data label and is inline only when it is UTF-8 and at most 4 KiB; a larger or binary body is pointed to instead. Event directories older than 7 days are deleted at startup and hourly after that. If the files cannot be written, the message says so and includes the body inline, capped at 64 KiB.
- The session bridge exposes `activity()` with the number of queued, running, or script-retrying inbound events; pending failure reports are not counted.
- The session bridge exposes `inboundAdmits(event)` so a host that acknowledges deliveries itself can refuse a new `inbound.received` delivery while the queue is full. With the `externalAdmission` option, a delivery the host already acknowledged is always queued.
- A rejected transcription-notification registration is logged as a warning and no longer stops the channel from starting.
- Require `@inkbox/sdk` 0.7.41 or later.

## 0.2.24 (unreleased)

- Wait for voice-note transcription completion before waking the agent, with a 60-second wait and one bounded message poll before the original-attachment fallback.
- Register transcription completion notifications automatically and label transcripts separately from sender text.

## 0.2.23

### Changed
- Keep confirmed explicit sends silent when the host produces a missing-reply notice, while preserving unrelated errors and attachments.
- Require Inkbox SDK 0.7.39 for durable messaging and remote tool handling.

## 0.2.22

- Make managed diagnostics use a recent runtime health report instead of terminal signing-key or ordinary webhook settings. Keep standalone checks and report unavailable runtime evidence.

## 0.2.21

- Accept empty MCP continuation input requests through the pinned SDK revision.

- Keep contact and terminal-reply MCP arguments within the advertised schema while retaining durable operation identity and retry receipts.

All notable changes to the Inkbox OpenClaw plugin are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [SemVer](https://semver.org/).

## 0.2.20

- Deduplicate incoming message and call-completion retries by event ID even when each delivery has a new request ID.

## [0.2.19]

### Added

- Discover current remote Inkbox tools with complete schemas and structured results through native approval hooks.
- Preserve call identity and continuation state across retries; retain local setup for admin and unclaimed credentials.
- Reply to the current email or direct SMS with a source-bound final-reply helper and durable acceptance evidence.
- Expose per-event completion evidence for integrations, including merged message bursts.

### Changed

- Require SDK 0.7.38; source development installs its pinned revision with pnpm.
- Preserve the active remote-tool turn and approvals when the native host loads tools lazily.

## [Unreleased]

### Added

- Reply in inbound-observed WhatsApp groups without group creation, with native/typed mention attention, name-only mention rendering, media, reactions and explicit quotes.
- Extend canonical Companion history and current activation checks to WhatsApp groups, retaining native silence and source-scoped permissions.
- Retain saved attachment replies and uploaded media through preflight retries without repeating model work; preserve uncertain sends and settle definitive rejections.
- Test the published WhatsApp SDK against both the supported and current native host.

- Approved dedicated direct-message WhatsApp messaging, fifteen native tools for explicit quoted replies, paginated threads and named/custom reactions, signed incoming events, source-bound durable replies, owned attachments, and status-only delivery notifications.
- Require the published SDK 0.7.29 release.
- Present accessible inline-reply author, bounded text and attachment labels in ordinary and Companion messages, including quiet context. Optional parent-read failures retain the current message with an explicit unavailable marker and parent ID.

- Deliver local Slack attachments through the SDK with source-owned durable outcomes and file-operation inspection.
- Add Slack mrkdwn guidance and conservative formatting repair outside code blocks.
- Show native tool progress in source-bound task streams when the SDK/workspace supports them, with one edited-message fallback and non-replaying uncertainty recovery.
- Cover Stop followed by another message, late tool callbacks, attachment ownership, and restart recovery.
- Native task-stream methods remain negotiated with the server.

- A resumable, non-interactive `openclaw inkbox bootstrap` command for existing identities, hosted Voice AI, explicit signing-key rotation, and gateway service startup.
- A native three-option phone call voice-stack setup flow for Inkbox Voice AI, OpenAI Realtime API, and Inkbox TTS/STT.
- Durable `call.ended` processing for hosted calls, including full transcript retrieval, post-call action reconciliation, replay after restart, and suppression of obsolete text replies.

### Changed

- Mask generated webhook secrets in workflow output.

- Send ordinary WhatsApp replies without a quote by default, retaining explicit quotes and saved retry targets.
- Pass refreshed WhatsApp image and audio attachments into native media processing, including captionless messages, and deliver native file replies with retained send receipts.

- Preserve WhatsApp source ownership for case-variant conversation IDs while keeping retained request selectors and quotes exact across recovery.
- Bound WhatsApp delivery context without interrupting saved-answer checkpoints, and keep uncertain sends fenced with accurate recovery guidance.
- Updated compatible transitive HTTP and development dependencies to patched versions.
- Outbound calls now use a configured voicemail-detection policy. Hosted calls send `mode=hosted_agent` with a task reason, omit media WebSocket context, and inherit the saved authority default.
- Inbound call routing and lifecycle subscriptions now follow the selected stack.
- CI runs on Blacksmith and uses Node.js 24 for compatibility checks against the latest OpenClaw release.
- Delivery-failure recovery now requires one safe retry only for the first retryable failure. If that retry also fails, another safe retry is optional and `[SILENT]` is available; terminal failures stop immediately, while unknown failures require a safety review. The existing three-send hard cap is unchanged.
- Hosted-call SMS follow-ups now use the call record's authoritative remote number, require tool-confirmed success, and allow one corrected retry after a recoverable content or policy rejection without falsely reporting terminal failures as complete.
- Contact-rule tools are now read-only because agent-scoped identities cannot change mailbox or phone rules; make rule changes in the Inkbox Console.

## [0.2.16]

### Added

- Opt-in Slack setup, signed events, six tools, channel-wide Companion history, exact-thread native controls, and destination-specific working indicators.
- Opt-in source-targeted iMessage replies, durable noninterrupting follow-ups, bounded text bursts, and native thread reads.
- Durable native run ownership and exact-run terminal fencing so uncertain sends remain unreplayed without permanently blocking safe later work.
- Optional individual generic Vault secret retrieval, with login TOTP seed redaction.
- Native doctor checks for channel capability/readiness and content-free durable queue uncertainty.

### Changed

- Pin published Inkbox TypeScript SDK 0.7.14.
- Verify exact native iMessage source/backend support before targeted sends; source-owned Stop cancels captured pending followers without affecting later requests.
- List Vault metadata while locked, refresh identity access and plaintext/code reads, and default lazy unlock to `INKBOX_OPENCLAW_VAULT_KEY` (custom variables remain supported).
- Preserve existing voice, A2A, hosted-call SMS settlement, native approvals, and feature-off messaging behavior.
- Keep concurrent approval answers single-use across supported OpenClaw versions and preserve concurrent delivery-status updates.
- Retain native iMessage failed-output status and the original accepted route across callback-first delivery and restart; keep unmatched notices quiet and preserve accepted sends if optional metadata persistence fails.
- Recognize current native Code Mode child-call ownership when honoring an accepted, explicitly silent cross-channel send.
- Keep explicitly separate sends independent of source-answer receipts; preserve enabled cross-channel reads without expanding iMessage Companion history.
- Avoid unengaged ordinary Slack threads, bind controls to the current actor, and recheck saved-answer authority after safe connection reads.
- Preserve Slack setup settings when initial verification fails and check doctor readiness against the published SDK surface.
- Move completed ordinary receipts to a durable indexed archive without expiring replay or callback proof; retain active and uncertain work in the journal.
- Retain approval-send outcomes after a stopped turn, preserve crossed send outcomes while stopping unsent reply blocks, keep approval uncertainty separate from model answers, resume unsent saved answers after restart, and require mentions in group DMs when configured.

## [0.2.15]

### Added

- Companion mode initialization with complete bounded history, durable inbound jobs, isolated conversation sessions, and canonical group replies.
- Restart recovery that pauses uncertain host submissions instead of repeating them.

### Changed

- Pin published Inkbox SDK 0.7.6 for per-message admission metadata and reply-all.
- Keep group SMS, iMessage, reactions, and recovery in the originating conversation, with raw local controls and sender-bound native approvals.
- Add Auto/Mention group replies and Safe/Relaxed Companion responses to setup and account settings, including current email To addressing and durable background context.
- Checkpoint completed replies before delivery, retry known pre-submission failures, and retain uncertain submissions or sends for inspection.
- Use canonical reply-all for automatic email without rebuilding recipients.
- Deliver native approval prompts immediately and accept the prompted group sender’s eligible reply while the original host turn is waiting; keep execution bound to its original run and conversation.
- Hydrate incomplete Companion email bodies, retain compact quiet-group context with explicit retention notices, and keep local sponsor checks independent of live contact-service availability.
- Preserve unseen ordinary group context across local diagnostics and rejected host dispatches; clear it only after actual model consumption or a confirmed native reset.
- Make health registration idempotent across host plugin-discovery module reloads.
- Preserve exact-run send completion, hosted SMS settlement, A2A task/progress evidence, and outbound call context across host module graphs.

## [0.2.7] - 2026-07-29

### Added

- Inbound email, SMS, iMessage, reactions, and calls now include memories from the matched contact as safely delimited background context. Set `channels.inkbox.includeContactMemories` to `false` to opt out for an account.
- Dedicated-outbound iMessage group chats, matching the Hermes bridge. A group
  is one shared context, so the conversation keys the chat rather than the
  sender and every participant lands in the same session; the prompt carries the
  participant list, `reply_mode=conversation_id`, and the same reply-only-when-
  addressed policy the group SMS path uses. `to` now accepts 1-8 recipients, and
  opening a group requires a dedicated outbound iMessage line.

## [0.2.6] - 2026-07-28

### Added

- Setup now finishes by bringing the gateway up. It detects the host gateway
  service and offers to restart a running one, launch an installed-but-stopped
  one, or install and launch a service when none exists — each defaulting to
  yes. The wizard writes `channels.inkbox` straight to the config file, so a
  gateway that was already running kept serving the old settings until someone
  restarted it by hand.

### Changed

- Dropped the mid-flow restart hint from the iMessage walkthrough and the
  unconditional `openclaw gateway run` sign-off; the closing step covers both.
- The post-install and post-start liveness checks poll instead of probing once,
  and an unconfirmed start or install no longer tells the operator to launch a
  gateway that may already be up.
- Setup closes on a status banner naming the Inkbox identity and the health
  command when the gateway ends up live, instead of a to-do list with nothing
  left to do.

## [0.2.5] - 2026-07-27

### Added

- The plugin now identifies itself and its version to the API as a `User-Agent` prefix (`inkbox-openclaw/<version> inkbox-typescript/<sdk version>`), using the SDK's existing `userAgentPrefix` option. The version is read from `package.json` at runtime so the token cannot drift.

### Added

- Identity-bound A2A 1.0 tools for sending, checking, waiting on, and replying
  to remote tasks. A2A writes use the existing outbound recipient allowlist.
- Durable inbound A2A task serving with isolated context sessions, restart
  recovery, cancellation, and context-gated complete, ask, and fail intents.
- Filterable, cursor-paginated A2A task and message history for both requester
  and worker identities.

### Changed

- Version realigned to 0.2.5, the shared number across the Inkbox plugin fleet, so a version answers "which fleet release is this" rather than a per-repo count.
- Raised the Inkbox SDK dependency floor to 0.5.6 for the plugin and live CI.
- Removed contact access tools because contacts are organization-wide. Note access tools remain identity-scoped.

### Fixed

- Inbound email turns use the full body carried on `message.received` instead of the 200-char snippet, so the agent no longer sees long emails cut off mid-sentence. A body too large to ship whole arrives with a notice giving the character counts and the message id to fetch for the remainder. Payloads carrying no body (replays, events predating the field) still fall back to the snippet.

## [0.2.2] - 2026-07-10

### Added

- Outbound delivery-failure feedback loop: undelivered outbound messages (SMS/iMessage/email) now wake the agent to fix and resend, across both the synchronous send-rejection surface and the asynchronous delivery-failure webhooks (`text.delivery_failed` / `imessage.delivery_failed` / `message.bounced` / `message.failed`). Hard-capped at 3 sends per logical reply via a shared budget that resets on a fresh inbound, a delivered receipt, or a 30-minute TTL; webhook replays are deduped. Raises the `@inkbox/sdk` floor to 0.4.20.
- Realtime voice: direct read-only contact tools (`inkbox_lookup_contact`, `inkbox_list_contacts`) are exposed straight to the realtime model, so common "who is this?" / "what email is on file?" questions answer in one SDK round-trip instead of a full `consult_agent` loop. Results are dispatched off the audio pump and trimmed for speech (≤5 cards, ≤3 emails/phones each, notes clipped to 200 chars); writes still route through `consult_agent`/post-call actions. A single-source `MAIN_AGENT_CAPABILITIES` map now renders the spoken consult capability list so it can't drift, plus guardrails routing quick contact questions to the direct tools and forbidding recital of third-party details to unrecognized callers. Mirrors the Hermes plugin (hermes-agent-plugin#33); first step toward realtime/contact parity across the fleet (#29-equivalent).

### Fixed

- Realtime voice: an in-call `consult_agent` (which runs the full main agent loop off the audio path) is now bounded by a 300s timeout backstop. If the agent loop never returns, the bridge submits a graceful spoken fallback ("couldn't get an answer right now… follow up after the call") as the tool result instead of leaving the model waiting on dead air. Mirrors the Hermes plugin's `consult_timeout_s` (hermes-agent-plugin#4); addresses the long-running-tool-call-blocks-mid-call class of issues (#9).

## [0.2.1] - 2026-07-03

### Added

- Shared iMessage-line calling: `inkbox_place_call` accepts `origination` (`dedicated_number` / `shared_imessage_number`), auto-resolves it to the only available line or — when both lines exist — to the current conversation's channel, echoes it in the result, and turns the shared-line `no_shared_connection` rejection into a plain-language error with the dedicated-number fallback spelled out.
- `inkbox_whoami` now reports a `lines` block labelling the dedicated phone line vs the shared iMessage line (the shared line's number is managed by Inkbox and never shown).
- Realtime voice instructions name the two lines when iMessage is enabled, so the spoken agent describes its dedicated number vs the shared iMessage line correctly and never states a number for the shared line.
- External webhook injection (default off, `channels.inkbox.externalEvents`): a webhook-provider registry classifies inbound requests by signature header before auth (Inkbox HMAC, GitHub `X-Hub-Signature-256`, secrets via `INKBOX_WEBHOOK_SECRET_<NAME>`), and unknown-but-opted-in events wake the agent on a fresh per-event thread with a verified/unverified directive instead of being dropped. Verified registered providers deliver regardless of the flag — configuring that source's secret is its opt-in; the flag gates only unverified/unknown senders and Inkbox-signed payloads with no known event shape.
- Setup wizard: standalone dedicated-number step decoupled from identity creation — prints "Already provisioned" when a number exists and falls back to an Inkbox paid-tiers pricing pointer (plus the raw error) when provisioning is refused.

### Changed

- Inbound-call config is identity-scoped: the gateway and setup wizard call `identity.setIncomingCallAction(...)` (one row covers the dedicated number and the shared iMessage line, so shared-line-only identities can take calls too), keeping the number-scoped `phoneNumbers.update` only as a legacy-SDK fallback; health checks and `inkbox_whoami` read the config via `identity.getIncomingCallAction()`.
- Setup wizard walks channels iMessage-first (its intro notes voice calls ride the same shared line), then the dedicated-number step, and offers realtime calling whenever the identity has a number or iMessage enabled.
- `@inkbox/sdk` pin gained an upper bound: `>=0.4.15 <1.0.0` (manifest and CI installs).

## [0.2.0] - 2026-06-10

### Added

- Full iMessage support (requires `@inkbox/sdk >= 0.4.7`):
  - Setup-wizard step that enables iMessage on the identity and walks the user through connecting an iPhone via the Inkbox iMessage router (polls for the first inbound message, replies with a welcome, marks the thread read).
  - Identity-owned `imessage.*` webhook subscription (inbound, the outbound delivery lifecycle, and tapback reactions; lifecycle events are logged without waking the agent).
  - Inbound tapbacks dispatched as agent turns with a reply-or-`[SILENT]` response policy; a typing indicator pulses while the agent composes an iMessage reply (and on inbound `question` tapbacks).
  - Inbound iMessage routed into the same contact-keyed session as email/SMS/voice, tagged `[inkbox:imessage …]`, with replies targeting the conversation id and `imessage:<conversation-id>` outbound targets for agent-initiated sends.
  - Inbound iMessage fragment batching sharing the SMS `sms.batchDelayMs` settings.
  - Tools: `inkbox_send_imessage`, `inkbox_list_imessage_conversations`, `inkbox_get_imessage_conversation`, plus optional `inkbox_imessage_triage_number`, `inkbox_list_imessage_assignments`, `inkbox_send_imessage_reaction`, and `inkbox_mark_imessage_conversation_read`.
  - Bundled `inkbox-imessage-responder` skill covering the connect model, recipient-first rule, released-connection handling, and tapback etiquette.
- Inbound HTTP `publicUrl` override path (skip the Inkbox tunnel when OpenClaw is already publicly reachable).
- `inkbox_place_call` outbound voice tool (caller provides `clientWebsocketUrl` until the in-plugin audio bridge lands).
- `inkbox-outreach-sequence` skill covering multi-step outreach over email + SMS.
- Interactive `openclaw inkbox setup` flow using Inkbox signup, identity discovery/creation, phone provisioning, SMS START opt-in polling, and signing-key handling.
- Structured `openclaw doctor` health checks under `inkbox/*`.
- Mail/phone contact-rule tools plus contact/note identity-access grant tools.
- Realtime phone-call tools for editing/deleting queued post-call actions and two-step hangup.

### Fixed

- The `inkbox-email-triage` skill no longer tells the agent to answer the inbound email it is currently handling via `inkbox_send_email` — that produced a double reply (the tool-sent answer plus the plugin's automatic delivery of the agent's final message into the same thread). The skill now explains the automatic threaded reply, reserves `inkbox_send_email` for new mail / other recipients / queue triage, and documents `[SILENT]` for email.

### Changed

- Migrated to `@inkbox/sdk` 0.4.15's identity-centered phone API: call lookups no longer pass a phone-number id (`calls.get(callId)`), and the SDK pin moved from `>=0.4.10 <0.4.15` to `>=0.4.15`.
- npm package name changed to `@inkbox/inkbox` so the unscoped package name matches the OpenClaw manifest id `inkbox`.
- README and project docs now call out OpenClaw itself as a prerequisite, with links to the OpenClaw homepage/install docs and the installer/npm commands.
- `inkbox_whoami` now includes the useful readiness fields that were previously split into `inkbox_rate_status`; the redundant `inkbox_rate_status` tool was removed.
- `inkbox-onboarding` was re-scoped as `inkbox-troubleshooting`.
- `inkbox-call-handler` was split into `inkbox-outbound-calling` and `inkbox-call-review`, with active voice-reply rules carried in the call turn itself.

## [0.1.0] - 2026-05-20

Initial scaffold and feature-complete agent-scoped tool surface, minus channel-plugin promotion and interactive setup wizard.

### Added

  - Tool plugin entry (`index.ts`) registering 30 agent tools:
  - Outbound: `inkbox_send_email`, `inkbox_send_sms`, `inkbox_forward_email` (opt).
  - Email reads: `inkbox_list_unread_emails`, `inkbox_list_emails`, `inkbox_get_email`, `inkbox_get_email_thread`, `inkbox_mark_emails_read` (opt).
  - SMS reads: `inkbox_list_text_conversations`, `inkbox_get_text_conversation`, `inkbox_list_texts` (opt), `inkbox_get_text` (opt), `inkbox_mark_text_read` (opt), `inkbox_mark_text_conversation_read` (opt).
  - Call reads: `inkbox_list_calls`, `inkbox_list_call_transcripts`.
  - Contacts: `inkbox_lookup_contact`, `inkbox_get_contact`, `inkbox_list_contacts`, `inkbox_create_contact`, `inkbox_update_contact`, `inkbox_delete_contact`.
  - Notes: `inkbox_list_notes`, `inkbox_get_note`, `inkbox_create_note`, `inkbox_update_note` (opt), `inkbox_delete_note` (opt).
  - Vault: `inkbox_credentials_list` (opt), `inkbox_credentials_get_login` (opt), `inkbox_credentials_get_api_key` (opt), `inkbox_credentials_get_ssh_key` (opt), `inkbox_totp_code` (opt).
  - Diagnostic: `inkbox_whoami` (opt).
- Inbound webhook delivery via Inkbox tunnel (`@inkbox/sdk/tunnels/connect`) with HMAC-SHA256 verification, request-id dedup with in-flight suppression, 10k committed-id cap, 5-minute TTL, and event discrimination across mail/text/call payload shapes.
- CLI subcommand group `openclaw inkbox {doctor,whoami,setup}` (interactive setup still a stub).
- Outbound recipient allowlist and inbound contact-id allowlist.
- Lazy Inkbox SDK client with first-call `whoami()` preflight that warns on non-agent-scoped keys.
- Six bundled skills (`inkbox-onboarding`, `inkbox-email-triage`, `inkbox-sms-responder`, `inkbox-call-handler`, `inkbox-contact-lookup`, `inkbox-credential-use`) — each with a tailored "raw Inkbox docs" fallback section pointing at `inkbox.ai/llms.txt` and `inkbox.ai/docs/all.md`.
- `PLAN.md` — 8-phase build roadmap and reference appendices.

### Notes

- This release is **agent-scoped only**. Admin-scoped operations (`createIdentity`, filter-mode flips, contact/note grant management, SMS opt-in writes) are deliberately not exposed.
