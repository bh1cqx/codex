import assert from "node:assert/strict";
import test from "node:test";
import { conversationBlock } from "../../src/agents_web/daemon.js";

const message = "this conversation cannot be continued";
const provider = {
  message,
  type: "invalid_request_error",
  param: null,
  code: "conversation_blocked",
};

test("recognizes a blocked response and preserves actual provider details", () => {
  const raw = JSON.stringify({ error: provider });
  for (const input of [
    message,
    raw,
    { message: "HTTP 400: " + raw + ", request ended" },
    { code: "conversation_blocked", message },
    { message: "Request failed", additionalDetails: raw },
  ]) {
    assert.deepEqual(conversationBlock(input), { detail: "", field: "" });
  }
  const data = {
    ...provider,
    param: "input[2]",
    message: "A previously included item is unavailable.",
  };
  assert.deepEqual(
    conversationBlock({ message: "Request failed", data: { error: data } }),
    { detail: data.message, field: "input[2]" },
  );
  assert.deepEqual(
    conversationBlock({
      message: raw,
      additionalDetails: "Review the earlier attachment.",
    }),
    { detail: "Review the earlier attachment.", field: "" },
  );
});

test("keeps other request errors and malformed envelopes on the ordinary error path", () => {
  for (const error of [
    null,
    "Request failed",
    "A message mentions conversation_blocked",
    {
      message:
        '{"error":{"code":"different_error","message":"conversation_blocked"}}',
    },
    { message: "HTTP 400: {malformed conversation_blocked" },
    { codexErrorInfo: "badRequest" },
  ]) {
    assert.equal(conversationBlock(error), null);
  }
});
