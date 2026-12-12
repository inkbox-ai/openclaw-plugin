type Context = { sessionKey?: string; sessionId?: string; runId?: string; toolCallId?: string };
type Run = { sessionKey: string; sessionId: string; policyKeys?: Map<string, string> };

// Hooks may load in separate host module graphs; keep run bindings process-wide.
const registry = Symbol.for("inkbox.tool-run-sessions.v1");
const state = globalThis as typeof globalThis & { [registry]?: Map<string, Run> };
const runs = state[registry] ??= new Map<string, Run>();
const MAX_RUNS = 1024;

/** Record the routed session key the host reports when a run starts. */
export function bindToolRunSession(context: Context): void {
  if (!context.runId || !context.sessionKey || !context.sessionId?.trim()) return;
  runs.delete(context.runId);
  runs.set(context.runId, { sessionKey: context.sessionKey, sessionId: context.sessionId });
  if (runs.size > MAX_RUNS) runs.delete(runs.keys().next().value!);
}

// Hosts can report deferred (Tool Search) child tools under the run's policy
// session key. Restore the routed key only for the exact bound run and session.
export function routedToolContext<T extends Context>(context: T, callId = context.toolCallId): T {
  const run = context.runId ? runs.get(context.runId) : undefined;
  if (!run || run.sessionKey === context.sessionKey || run.sessionId !== context.sessionId) return context;
  if (callId && context.sessionKey) {
    const keys = run.policyKeys ??= new Map();
    if (keys.has(callId) && keys.get(callId) !== context.sessionKey) throw new Error("Conflicting native tool session.");
    keys.set(callId, context.sessionKey);
  }
  return { ...context, sessionKey: run.sessionKey };
}

// The tool factory gets the policy key and native session ID, but no run ID.
export function routedToolExecutionContext(context: Context, callId: string): Context {
  if (!context.sessionKey || !context.sessionId) return context;
  let match: Context | undefined;
  for (const [runId, run] of runs) {
    if (context.runId && context.runId !== runId) continue;
    if (run.sessionId !== context.sessionId || run.policyKeys?.get(callId) !== context.sessionKey) continue;
    if (match) throw new Error("Ambiguous native tool call.");
    match = { ...context, sessionKey: run.sessionKey, runId };
  }
  return match ?? context;
}

export function releaseToolRunSession(context: Context): void {
  if (context.runId && runs.get(context.runId)?.sessionKey === context.sessionKey) runs.delete(context.runId);
}
