// The hosted owner and hooks can be loaded in different module graphs.
// Event sessions can outlive a change to the applied default. Bind the
// current choice only while dispatching that session, never on the transcript.
const registry = Symbol.for("inkbox.hosted-event-models.v1");
const state = globalThis as typeof globalThis & { [registry]?: Map<string, string> };
const models = state[registry] ??= new Map<string, string>();

export function bindHostedEventModel(sessionKey: string, model: string): () => void {
  if (!sessionKey || !/^[A-Za-z0-9_.-]{1,64}$/.test(model) || models.has(sessionKey))
    throw new Error("Invalid hosted event model binding.");
  models.set(sessionKey, model);
  let released = false;
  return () => {
    if (!released) models.delete(sessionKey);
    released = true;
  };
}

export function hostedEventModel(_event: unknown, context: { sessionKey?: string }) {
  const model = context.sessionKey && models.get(context.sessionKey);
  if (model) return { providerOverride: "inkbox", modelOverride: model };
}
