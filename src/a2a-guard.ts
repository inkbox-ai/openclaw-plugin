const sdk = "@inkbox/sdk/conversation";
export const upgradeMessage =
  "Inbound A2A tasks require caller guards and stable progress IDs. Upgrade the SDK to @inkbox/sdk 0.7.63 or later before serving tasks.";

export async function requireGuardedReplies() {
  const binding = await import(sdk).catch(() => undefined);
  if (binding?.supportsGuardedA2AReplies !== true) throw new Error(upgradeMessage);
}
