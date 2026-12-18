type Fields = Record<string, any>;
type Invoke = (callId: string, name: string, args: Fields) => Promise<unknown>;
type Binding = {
  activation_id: string;
  identity_id: string;
  organization_id: string;
  execution_id: string;
  scope_revision: string;
  budget?: number;
  broker: Invoke;
  run_turn(
    request: { session_key: string; live: Fields; context: string; tools: string[] },
    invoke: Invoke,
  ): Promise<void>;
};

// Load only for conversation deliveries. Earlier SDKs can still process ordinary events.
const sdk = "@inkbox/sdk/conversation";

export async function persistentConversation(
  event: Fields,
  identity: string,
  includeMemories = true,
): Promise<{ task: boolean; session_key: string; context: string; reference: string }> {
  const activation = process.env.INKBOX_HOSTED_ACTIVATION_ID;
  if (!activation) throw new Error("Expected a hosted delivery.");
  const { preparePersistentConversation } = await import(sdk);
  return preparePersistentConversation(event, identity, activation, includeMemories);
}

export async function runIsolated(envelope: Fields, binding: Binding): Promise<void> {
  const { runIsolatedConversation } = await import(sdk);
  return runIsolatedConversation(envelope, binding);
}
