import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteMcp } from "@inkbox/sdk/remote-mcp";
import { expect, it, vi } from "vitest";
import { directReply } from "../src/terminal-reply.js";

it("withholds automatic replies after submission and confirms only a successful retry", async () => {
  const home = await mkdtemp(join(tmpdir(), "reply-"));
  try {
    const remote = new RemoteMcp({ apiKey: "synthetic", baseUrl: "https://example.test", identity: "fixture", journalPath: home });
    const source = "a".repeat(64);
    const journal = remote.terminalReplies();
    const send = (operation: string) => directReply(remote, source, home, { message_id: "parent" }, operation, async () => {});
    let outcome = "preflight";
    vi.spyOn(remote, "call").mockImplementation(async (_, __, options) => {
      await options.beforeExecute?.();
      if (outcome !== "preflight") await options.beforeSubmit?.();
      if (outcome === "timeout") throw new Error("timeout");
      return outcome === "accepted"
        ? { content: [], structuredContent: { direction: "outbound", id: "sent" } }
        : { content: [], isError: true };
    });
    await send("op");
    expect(journal.lookup(source)).toBeFalsy();
    outcome = "timeout";
    await expect(send("op")).rejects.toThrow("timeout");
    expect(journal.lookup(source)).toMatchObject({ state: "pending", submitted: true });
    outcome = "uncertain";
    await send("op");
    expect(journal.lookup(source)).toMatchObject({ state: "pending", submitted: true });
    outcome = "accepted";
    await send("op");
    expect(journal.lookup(source)).toMatchObject({ state: "accepted", acceptedId: "sent" });
    await expect(send("another")).rejects.toThrow();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
