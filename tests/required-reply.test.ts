import { afterEach, describe, expect, it } from "vitest";
import {
  beginSilentSendCapture, bindSilentSendCaptureToRun, recordSilentSendModelStarted,
  recordSilentSendBeforeToolCall, recordSilentSendAfterToolCall, replyRequiredParams,
} from "../src/silent-send-capture.js";

const context = { sessionKey: "example-session", runId: "run-1" };
const params = { to: ["person@example.test"], bodyText: "hello", completeSilently: true };
const send = { toolName: "inkbox_send_email", toolCallId: "call", params };
const captures: ReturnType<typeof beginSilentSendCapture>[] = [];

function activate(requireReply?: boolean) {
  const capture = beginSilentSendCapture(context.sessionKey, { requireReply });
  captures.push(capture);
  capture.activate();
  bindSilentSendCaptureToRun({ prompt: capture.marker }, context);
  recordSilentSendModelStarted({}, context);
  return capture;
}

afterEach(() => { for (const capture of captures.splice(0)) capture.finish(); });

describe("required replies", () => {
  it.each(["inkbox_send_email", "inkbox_forward_email", "inkbox_send_sms", "inkbox_send_imessage", "inkbox_send_whatsapp"])(
    "keeps %s open and preserves the requested send", (toolName) => {
      const capture = activate(true);
      const event = { ...send, toolName };
      const effective = replyRequiredParams(event, context);
      expect(effective).toEqual({ ...params, completeSilently: false });
      expect(params.completeSilently).toBe(true);
      recordSilentSendBeforeToolCall({ ...event, params: effective }, context);
      recordSilentSendAfterToolCall({ ...event, params: effective, result: {} }, context);
      expect(capture.completedSilently()).toBe(false);
      expect(capture.transform({ text: "Done" })).toEqual({ text: "Done" });
    },
  );

  it("only changes a silent send inside the bound turn", () => {
    const capture = activate(true);
    expect(replyRequiredParams(send, { ...context, runId: "other" })).toBeUndefined();
    expect(replyRequiredParams({ ...send, runId: context.runId }, { ...context, runId: "other" })).toBeUndefined();
    expect(replyRequiredParams(send, { ...context, sessionKey: "other" })).toBeUndefined();
    expect(replyRequiredParams({ ...send, toolName: "exec" }, context)).toBeUndefined();
    expect(replyRequiredParams({ ...send, params: {} }, context)).toBeUndefined();
    expect(replyRequiredParams({ ...send, params: { completeSilently: false } }, context)).toBeUndefined();
    capture.finish();
    expect(replyRequiredParams(send, context)).toBeUndefined();
    activate();
    expect(replyRequiredParams(send, context)).toBeUndefined();
  });
});
