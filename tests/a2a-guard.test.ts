import { expect, it } from "vitest";
import { requireGuardedReplies } from "../src/a2a-guard.js";

it("requires explicit SDK support for both A2A reply fields", async () => {
  const sdk = "@inkbox/sdk/conversation";
  const binding = await import(sdk).catch(() => undefined);
  if (binding?.supportsGuardedA2AReplies === true) {
    await expect(requireGuardedReplies()).resolves.toBeUndefined();
  } else {
    await expect(requireGuardedReplies()).rejects.toThrow(/Upgrade the SDK/);
  }
});
