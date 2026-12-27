import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { conversationGate, conversationPrompt, registerBackground } from "../../src/inbound/conversation.js";
import { bindNativeOwner, guardRetiredNativeRun, settleNativeOwner, trackNativeOwner } from "../../src/native-owner.js";

const require = createRequire(import.meta.url);
const hostDist = dirname(dirname(require.resolve("openclaw/plugin-sdk/routing")));
const hostVersion = JSON.parse(readFileSync(join(hostDist, "..", "package.json"), "utf8")).version;
const modelKey = "openai/gpt-5.6-sol";

async function hostHooks() {
  const files = readdirSync(hostDist).filter((file) => file.startsWith("hook-runner-global-") && (file.endsWith(".js") || file.endsWith(".mjs")) && readFileSync(join(hostDist, file), "utf8").includes("function initializeGlobalHookRunner("));
  expect(files).toHaveLength(1);
  const exports = await import(pathToFileURL(join(hostDist, files[0])).href);
  const exported = (name: string) => { const value = Object.values(exports).find((value) => typeof value === "function" && value.name === name) as any; expect(value).toBeTypeOf("function"); return value; };
  const initialize = exported("initializeGlobalHookRunner"), current = exported("getGlobalHookRunner"), reset = exported("resetGlobalHookRunner");
  return { initialize, current, reset };
}

it("keeps tool ownership across attempts until the conversation dispatch ends", async () => {
  const { initialize, current, reset } = await hostHooks();
  const run = { sessionKey: "agent:main:inkbox:direct:conversation:scope", runId: "active" };
  let ended = 0, refreshes = 0;
  const owner = trackNativeOwner(run.sessionKey, async () => {}, async () => { ended++; }, true);
  const binding = registerBackground(run.sessionKey, owner.marker, "scope", async () => ({
    session_key: "scope", context: String(++refreshes),
  }));
  try {
    initialize({ hooks: [], plugins: [], trustedToolPolicies: [], typedHooks: [
      { pluginId: "inkbox", hookName: "before_prompt_build", handler: conversationPrompt },
      { pluginId: "inkbox", hookName: "before_agent_run", handler: (event: any, context: any) =>
        conversationGate(event, context) ?? bindNativeOwner(event, context) },
      { pluginId: "inkbox", hookName: "agent_end", handler: settleNativeOwner },
    ] });
    const runner = current();
    for (const prompt of [owner.marker, "Continue from the latest tool result."]) {
      const { appendSystemContext } = await runner.runBeforePromptBuild({ prompt }, run);
      const gate = await runner.runBeforeAgentRun({ prompt: owner.marker, systemPrompt: appendSystemContext }, run);
      expect(gate?.decision.outcome).not.toBe("block");
      expect(ended).toBe(0);
      await (globalThis as any)[Symbol.for("inkbox.conversation.requests.v1")].get(appendSystemContext)();
      await runner.runAgentEnd({ messages: [], success: refreshes === 2 }, run);
    }
    expect(refreshes).toBe(2);
  } finally { binding.release(); await owner.close(); reset(); }
  expect(ended).toBe(1);
});

it("does not treat a previous attempt as proof that a continuation ended", async () => {
  const run = { sessionKey: "conversation", runId: "unfinished" };
  let ended = false;
  const owner = trackNativeOwner(run.sessionKey, async () => {}, async () => { ended = true; }, true);
  try {
    await bindNativeOwner({ prompt: owner.marker }, run);
    await settleNativeOwner({}, run);
    await bindNativeOwner({ prompt: "Continue" }, run);
  } finally { await owner.close(); }
  expect(ended).toBe(false);
  expect(guardRetiredNativeRun({}, run)?.block).toBe(true);
});

it("passes stopped native ownership through the installed host's before-agent-run gate", async () => {
  const { initialize, current, reset } = await hostHooks();
  const owner = trackNativeOwner("stopped-session", async () => { throw new Error("source stopped"); }, async () => {});
  try {
    initialize({ hooks: [], plugins: [], trustedToolPolicies: [], typedHooks: [{ pluginId: "inkbox", hookName: "before_agent_run", handler: bindNativeOwner }] });
    const runner = current();
    const result = await runner.runBeforeAgentRun({ prompt: owner.marker }, { sessionKey: "stopped-session", runId: "stopped-run" });
    expect(result.decision.outcome).toBe("block");
    expect(result.decision.reason).toContain("no longer authorized");
    expect(guardRetiredNativeRun({}, { runId: "stopped-run" })?.block).toBe(true);
    expect(guardRetiredNativeRun({}, { runId: "different-run" })).toBeUndefined();
  } finally { owner.close(); reset(); }
});

it("explicitly selects the native runner in every real live fixture", () => {
  for (const name of ["channels", "a2a", "voice", "external-events"]) {
    const workflow = readFileSync(join(process.cwd(), `.github/workflows/live-${name}.yml`), "utf8");
    expect(workflow).toContain(`openclaw config set 'agents.defaults.models["${modelKey}"].agentRuntime.id' openclaw`);
  }
});

// The minimum May host predates the official-provider implicit Codex routing.
// A missing policy on a newer host is a compatibility failure, not a skip.
describe.skipIf(hostVersion === "2026.5.27")("actual host runner selection", () => {
  it("retains native provider metadata while explicitly selecting lifecycle-capable execution", async () => {
    const files = readdirSync(hostDist).filter((file) => file.startsWith("policy-") && (file.endsWith(".js") || file.endsWith(".mjs")) &&
      readFileSync(join(hostDist, file), "utf8").includes("function resolveAgentHarnessPolicy("));
    expect(files).toHaveLength(1);
    const exports = await import(pathToFileURL(join(hostDist, files[0])).href);
    const resolvePolicy = Object.values(exports).find((value) => typeof value === "function" && value.name === "resolveAgentHarnessPolicy") as (params: unknown) => { runtime: string };
    expect(resolvePolicy).toBeTypeOf("function");
    const route = { provider: "openai", modelId: "gpt-5.6-sol", modelApi: "openai-responses", modelBaseUrl: "https://api.openai.com/v1", env: {} };
    expect(resolvePolicy({ ...route, config: {} }).runtime).toBe("codex");
    expect(resolvePolicy({ ...route, config: { agents: { defaults: { models: { [modelKey]: { agentRuntime: { id: "openclaw" } } } } } } }).runtime).toBe("openclaw");
  });
});
