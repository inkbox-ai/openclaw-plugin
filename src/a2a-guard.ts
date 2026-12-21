const sdk = "@inkbox/sdk/conversation";
export const upgradeMessage =
  "Inbound A2A tasks require an @inkbox/sdk version with caller guards and stable progress IDs. Upgrade the SDK before serving tasks.";

export async function requireGuardedReplies() {
  const binding = await import(sdk).catch(() => undefined);
  if (binding?.supportsGuardedA2AReplies !== true) throw new Error(upgradeMessage);
}
