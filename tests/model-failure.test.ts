import { describe, expect, it } from "vitest";
import { classifyModelFailure } from "../src/model-failure.js";
import { recordInkboxReplyLifecycle, trackNativeRunOutcome } from "../src/reply-capture.js";

describe("classifyModelFailure", () => {
  it.each([
    ["⚠️ API provider returned a billing error, your API key has run out of credits or has an insufficient balance.", "model_quota_exceeded"],
    ["429 You exceeded your current quota, please check your plan and billing details.", "model_quota_exceeded"],
    ["HTTP 402: Payment Required", "model_quota_exceeded"],
    ['{"error":{"code":"payment_required"}}', "model_quota_exceeded"],
    ["HTTP 401 authentication_error: invalid x-api-key", "model_auth_failed"],
    ["HTTP 403 permission_error: model access denied", "model_auth_failed"],
    ["Authentication failed at the provider. Re-authenticate and verify your provider credentials and account access.", "model_auth_failed"],
    ["⚠️ API rate limit reached. Please try again later.", "model_unavailable"],
    ["The AI service is temporarily overloaded. Please try again in a moment.", "model_unavailable"],
    ["⚠️ Selected model is at capacity. Try a different model, or wait and retry.", "model_unavailable"],
    ["LLM request failed: network connection was interrupted.", "model_unavailable"],
    ["HTTP 503: upstream connect error", "model_unavailable"],
  ])("classifies %s", (error, code) => {
    expect(classifyModelFailure(error)).toBe(code);
  });

  it.each([
    undefined,
    "",
    "Context overflow: prompt too large for the model. Try /reset (or /new) to start a fresh session, or use a larger-context model.",
    "Message ordering conflict - please try again. If this persists, use /new to start a fresh session.",
    "LLM request failed with an unknown error.",
    "The billing webhook returned 400.",
  ])("leaves %j unclassified", (error) => {
    expect(classifyModelFailure(error)).toBeUndefined();
  });
});

describe("trackNativeRunOutcome", () => {
  it("classifies only the tracked run's terminal error", () => {
    const run = trackNativeRunOutcome();
    try {
      run.onAgentRunStart("tracked");
      recordInkboxReplyLifecycle({ runId: "other", stream: "lifecycle", data: { phase: "error", error: "HTTP 401 unauthorized" } });
      expect(run.failureCode()).toBeUndefined();
      recordInkboxReplyLifecycle({ runId: "tracked", stream: "lifecycle", data: { phase: "error", error: "HTTP 429 rate_limit_error" } });
      expect(run.failureCode()).toBe("model_unavailable");
      recordInkboxReplyLifecycle({ runId: "tracked", stream: "lifecycle", data: { phase: "start" } });
      recordInkboxReplyLifecycle({ runId: "tracked", stream: "lifecycle", data: { phase: "end" } });
      expect(run.failureCode()).toBeUndefined();
    } finally {
      run.release();
    }
  });
});
