import { requireGuardedReplies } from "./a2a-guard.js";

const STOPPED_STATES = new Set([
  "input_required", "auth_required", "completed", "failed", "canceled", "rejected",
]);

/** Fixed diagnostic fields only: never include the exception message or path. */
export function a2aFailureShape(stage: "dispatch" | "admission" | "terminal", error: unknown): string {
  const names = new Set(["Error", "TypeError", "RangeError", "AbortError"]);
  const name = error instanceof Error && names.has(error.name) ? error.name : "other";
  let frame = "unknown:0";
  if (error instanceof Error) {
    const header = `${error.name}: ${error.message}`;
    const stack = error.stack?.startsWith(header) ? error.stack.slice(header.length) : "";
    for (const line of stack.split("\n")) {
      if (!/^\s*at\s/.test(line)) continue;
      const host = line.match(/\/openclaw\/dist\/(?:plugin-sdk\/)?([A-Za-z0-9_.-]+\.(?:js|mjs)):(\d+):\d+/);
      const plugin = line.match(/\/src\/(?:inbound\/)?(session|a2a|a2a-registry)\.(ts|js):(\d+):\d+/);
      if (host) frame = `${host[1]}:${host[2]}`;
      else if (plugin) frame = `${plugin[1]}.${plugin[2]}:${plugin[3]}`;
      else continue;
      break;
    }
  }
  return `A2A failure shape: stage=${stage} name=${name} frame=${frame}`;
}

/** Fail a still-active task once; ambiguous reads/sends remain recoverable. */
export async function settleCaughtA2AFailure(params: {
  identity: {
    a2aTask: (id: string) => Promise<{ state: unknown }>;
    a2aReply: (id: string, reply: { intent: "fail"; text: string; expectedCallerMessageId: string }) => Promise<unknown>;
  };
  taskId: string;
  messageId: string;
  isCurrentCaller?: (task: { state: unknown }) => boolean;
  signal: AbortSignal;
  replyIntentCommitted?: boolean;
  replyIntentAttempted?: boolean;
  beforeFail: () => Promise<void>;
  /** Replaces the generic reason, e.g. with the Inkbox reply for a refused model call. */
  text?: string;
}): Promise<"finalized" | "preserved"> {
  if (params.signal.aborted) return "preserved";
  if (params.replyIntentCommitted) return "finalized";
  if (params.replyIntentAttempted) return "preserved";
  const task = await params.identity.a2aTask(params.taskId);
  if (params.signal.aborted) return "preserved";
  const state = String(task.state);
  if (STOPPED_STATES.has(state)) return "finalized";
  if (state !== "submitted" && state !== "working") return "preserved";
  if (params.isCurrentCaller && !params.isCurrentCaller(task)) return "finalized";
  await requireGuardedReplies();
  await params.beforeFail();
  if (params.signal.aborted) return "preserved";
  // Do not replay this mutation after a transport error: it may be accepted.
  await params.identity.a2aReply(params.taskId, {
    intent: "fail",
    expectedCallerMessageId: params.messageId,
    text: params.text ?? "The worker could not finish this task because its execution failed.",
  });
  return "finalized";
}

export function handoffRefusal(error: unknown) {
  const api = error as { statusCode?: number; detail?: { error?: string } | string } | null;
  const status = api?.statusCode;
  const code = typeof api?.detail === "object" ? api.detail?.error : api?.detail;
  if (code === "a2a_message_limit_reached" || code === "A2A task message limit reached") return "message_limit";
  if (code === "a2a_outbound_quota_exceeded" || code === "a2a_support_quota_exceeded") return "quota";
  if (status && status >= 400 && status < 500 && ![408, 425, 429].includes(status)) return "refused";
  return undefined;
}
