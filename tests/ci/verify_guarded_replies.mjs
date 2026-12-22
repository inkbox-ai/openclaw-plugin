// Run against the SDK resolved by the built plugin, including on a fresh install.
import { requireGuardedReplies } from "../../dist/src/a2a-guard.js";

await requireGuardedReplies();
const { refreshConversation } = await import("@inkbox/sdk/conversation");
if (typeof refreshConversation !== "function") {
  throw new Error("Managed A2A tasks require SDK conversation refresh support.");
}
console.log("Verified guarded A2A replies and conversation refresh.");
