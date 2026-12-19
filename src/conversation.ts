import { createHash } from "node:crypto";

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
  const { preparePersistentConversation, prepareConversation } = await import(sdk);
  const prepared = preparePersistentConversation(event, identity, activation, includeMemories);
  // The host can't attest individual native entries. When the snapshot advances
  // (including an earlier input or sent reply), start a clean transcript and
  // supply the authorized window once. Never discard an item based on its text.
  const bundle = event.hosted_delivery.conversation;
  const window = prepareConversation(bundle);
  const sources = window.history.map((item: { id: string; revision: string }) => [item.id, item.revision]);
  const generation = window.truncated ? bundle.trigger_id : sources;
  const session_key = createHash("sha256")
    .update(JSON.stringify([prepared.session_key, generation]))
    .digest("hex");
  return { ...prepared, session_key };
}

export async function runIsolated(envelope: Fields, binding: Binding): Promise<void> {
  const { runIsolatedConversation } = await import(sdk);
  return runIsolatedConversation(envelope, binding);
}
