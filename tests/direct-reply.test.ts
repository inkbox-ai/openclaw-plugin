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
      if (outcome === "uncertain") return { content: [], isError: true, _meta: { "inkbox/error": { code: "invalid_arguments" } } };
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

it.each([
  ["forwarded_api_409", "Forwarded API request conflicted with current state (upstream_status=409): Reply recipients do not match the selected message.", true],
  ["forwarded_api_409", "idempotency_in_progress", false],
  ["invalid_arguments", "Invalid reply", true],
  ["forwarded_api_429", "Rate limited", true],
  ["forwarded_api_503", "Unavailable", false],
] as const)("allows corrections only after a definite rejection (%s, %s)", async (code, text, retryable) => {
  const home = await mkdtemp(join(tmpdir(), "reply-"));
  try {
    const remote = new RemoteMcp({ apiKey: "synthetic", baseUrl: "https://example.test", identity: "fixture", journalPath: home });
    const source = "a".repeat(64);
    const journal = remote.terminalReplies();
    const owner = { beforeSend: vi.fn(), afterSend: vi.fn(), rejectEmail: vi.fn() };
    const send = (operation: string) => directReply(remote, source, home, { message_id: "parent", body_text: operation }, operation, async () => {}, undefined, owner as any);
    let submissions = 0;
    vi.spyOn(remote, "call").mockImplementation(async (_, __, options) => {
      await options.beforeSubmit?.();
      expect(journal.lookup(source)?.state).toBe("pending");
      submissions++;
      if (submissions === 1) return {isError: true, content: [{type: "text", text}], _meta: {"inkbox/error": {code}}};
      return {content: [], structuredContent: { direction: "outbound", id: "sent" }};
    });
    await send("first");
    if (retryable) {
      expect(journal.lookup(source)?.state).toBe("rejected");
      await send("corrected");
      expect(journal.lookup(source)?.acceptedId).toBe("sent");
      await expect(send("duplicate")).rejects.toThrow();
      expect(submissions).toBe(2);
      expect(owner.beforeSend).toHaveBeenCalledTimes(2);
      expect(owner.rejectEmail).toHaveBeenCalledWith("first");
      expect(owner.afterSend).toHaveBeenCalledOnce();
    } else {
      await expect(send("corrected")).rejects.toThrow(/pending/);
      expect(submissions).toBe(1);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
