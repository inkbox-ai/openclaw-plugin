import { expect, test } from "vitest";
import { bindHostedEventModel, hostedEventModel } from "../src/hosted-model.js";

test("resumed events use the applied model only for their own dispatch", () => {
  const sessionKey = "agent:main:inkbox:mail";
  const resolve = () => hostedEventModel({ prompt: "/model other" }, { sessionKey });
  const release = bindHostedEventModel(sessionKey, "claude-sonnet-5-6");
  try {
    expect(resolve()).toEqual({ providerOverride: "inkbox", modelOverride: "claude-sonnet-5-6" });
    expect(hostedEventModel({}, { sessionKey: "agent:main:managed:chat" })).toBeUndefined();
    expect(() => bindHostedEventModel(sessionKey, "other")).toThrow();
  } finally { release(); }
  expect(resolve()).toBeUndefined();
  const next = bindHostedEventModel(sessionKey, "or-google-gemini-4-neon");
  release(); // A late cleanup must not unbind the next event.
  try { expect(resolve()?.modelOverride).toBe("or-google-gemini-4-neon"); }
  finally { next(); }
  expect(() => bindHostedEventModel(sessionKey, "google/gemini-4-neon")).toThrow();
});
