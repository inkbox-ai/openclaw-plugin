import { modelRefusalReply } from "@inkbox/sdk";
import { classifyModelFailure, type ModelFailureCode } from "./model-failure.js";
import { isInkboxSilentReply } from "./silent-reply.js";

type NativeOutcome = { runId?: string; failed?: boolean; error?: string };
// Dispatch and plugin registration can use separate host module graphs.
const registry = Symbol.for("inkbox.reply-outcomes.v1");
const state = globalThis as typeof globalThis & { [registry]?: Set<NativeOutcome> };
const outcomes = state[registry] ??= new Set<NativeOutcome>();

export function recordInkboxReplyLifecycle(event: {
  runId: string; stream: string; data?: Record<string, unknown>;
}): void {
  if (event.stream !== "lifecycle") return;
  for (const outcome of outcomes) {
    if (outcome.runId !== event.runId) continue;
    const { phase, aborted, stopReason } = event.data ?? {};
    if (phase === "start") { outcome.failed = undefined; outcome.error = undefined; }
    if (phase === "error") {
      outcome.failed = true;
      outcome.error = typeof event.data?.error === "string" ? event.data.error : undefined;
    }
    if (phase === "end") outcome.failed = aborted === true || stopReason === "error" || stopReason === "aborted";
  }
}

/** Follow the terminal outcome of the native run a dispatch starts. */
export function trackNativeRunOutcome() {
  const outcome: NativeOutcome = {};
  outcomes.add(outcome);
  return {
    onAgentRunStart(runId: string): void {
      if (outcome.runId === runId) return;
      Object.assign(outcome, { runId, failed: undefined, error: undefined });
    },
    /** The provider failure that ended the run, when it can be classified. */
    failureCode(): ModelFailureCode | undefined {
      return outcome.failed ? classifyModelFailure(outcome.error) : undefined;
    },
    /** The error text the run failed with, for finding a refusal reason; never sent. */
    error(): string | undefined {
      return outcome.failed ? outcome.error : undefined;
    },
    release(): void { outcomes.delete(outcome); },
  };
}

/** Capture an auxiliary agent answer without claiming delivery to a conversation. */
export function createInkboxTextReplyCapture() {
  const texts: string[] = [];
  const errors: string[] = [];
  let sawError = false;
  let native: NativeOutcome | undefined;
  return {
    trackNativeRun(): () => void {
      const outcome: NativeOutcome = {};
      native = outcome;
      outcomes.add(outcome);
      return () => { outcomes.delete(outcome); };
    },
    onAgentRunStart(runId: string): void {
      if (native && native.runId !== runId) {
        native.runId = runId;
        native.failed = undefined;
      }
    },
    transformReplyPayload(payload: { text?: string; isError?: boolean }): null {
      if (payload.isError) sawError = true;
      const text = typeof payload.text === "string" ? payload.text.trim() : "";
      if (text && payload.isError) errors.push(text);
      if (text && !payload.isError && !isInkboxSilentReply(text)) texts.push(text);
      // The host classifies this as intentional channel transformation, so a
      // captured answer does not cause a second "nothing delivered" fallback.
      return null;
    },
    hasError(): boolean {
      // A tool warning is recoverable only when the run completed with an answer.
      // Without an observed run (blocked, observe-only, or steered into another run) this task gets no answer.
      return native ? native.failed !== false || (sawError && texts.length === 0) : sawError;
    },
    // Best-effort callers such as progress updates drop text only for a known failure.
    failed(): boolean { return native?.failed === true || (sawError && texts.length === 0); },
    lastText(): string { return texts.at(-1) ?? ""; },
    /** The Inkbox reply when the run's model call was refused for an account reason; never the error text. */
    refusalReply(): string | undefined {
      for (const text of [native?.error, ...errors]) {
        const reply = text ? modelRefusalReply(text) : null;
        if (reply) return reply;
      }
      return undefined;
    },
  };
}
