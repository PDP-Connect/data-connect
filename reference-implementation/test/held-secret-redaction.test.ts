// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { redactTypedValuesInMessage, typedAnswerValues } from "../runtime/held-secret-redaction.ts";

const TYPED = "open sesame";
const said = `refused for ${TYPED}`;
const hidden = "refused for [REDACTED]";

function redacted(message: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(message);
  redactTypedValuesInMessage(copy, [TYPED]);
  return copy;
}

test("a typed value is hidden in every text of a message, also in a member this server does not know", () => {
  const attachment = { kind: "url", ref: TYPED };
  assert.deepEqual(
    redacted({
      attachments: [{ ...attachment, availability: said, label: said, role: said, status: said, title: said }],
      later_member: { deep: [said] },
      message: said,
      provider_budget: { circuit: { note: said, reason: "success" }, object: "provider_budget_circuit_transition" },
      reason: said,
      type: "ASSISTANCE",
    }),
    {
      attachments: [{ ...attachment, availability: hidden, label: hidden, role: hidden, status: hidden, title: hidden }],
      later_member: { deep: [hidden] },
      message: hidden,
      provider_budget: { circuit: { note: hidden, reason: "success" }, object: "provider_budget_circuit_transition" },
      reason: hidden,
      type: "ASSISTANCE",
    }
  );
});

test("names, keys and positions stay as they are sent, because the run is accounted by them", () => {
  const gap = {
    detail_locator: { path: TYPED },
    gap_id: TYPED,
    last_error: { class: TYPED, message: said },
    record_key: TYPED,
    status: "pending",
    stream: TYPED,
    type: "DETAIL_GAP",
  };
  assert.deepEqual(redacted(gap), { ...gap, last_error: { class: TYPED, message: hidden } });
  const coverage = { hydrated_keys: [TYPED], required_keys: [TYPED], state_stream: TYPED, type: "DETAIL_COVERAGE" };
  assert.deepEqual(redacted(coverage), coverage);
  const record = { data: { note: TYPED }, key: TYPED, stream: "items", type: "RECORD" };
  assert.deepEqual(redacted(record), record);
});

test("a prefilled value that holds a typed one is left out of the next question, and other ones stay", () => {
  const schema = (value: object) => ({ properties: value, type: "object" });
  assert.deepEqual(
    redacted({
      schema: schema({
        account: { default: "main", title: said, type: "string" },
        // A field may itself be called `default`.
        default: { default: said, type: "string" },
        password: { default: TYPED, type: "string" },
        servers: { default: [TYPED], type: "array" },
      }),
      type: "INTERACTION",
    }).schema,
    schema({
      account: { default: "main", title: hidden, type: "string" },
      default: { type: "string" },
      password: { type: "string" },
      servers: { type: "array" },
    })
  );
});

test("a choice that the question offers is not a typed value, in each way a schema can offer it", () => {
  const properties = {
    by_any: { anyOf: [{ const: "text message" }, { enum: ["phone call"] }] },
    by_const: { const: "accept" },
    by_enum: { enum: ["text message"] },
    by_one: { oneOf: [{ const: "text message", title: "Text" }, { const: "app" }] },
    free: { type: "string" },
    other: { oneOf: [{ const: "app" }, { type: "string" }] },
  };
  const chosen = { by_any: "phone call", by_const: "accept", by_enum: "text message", by_one: "app" };
  assert.deepEqual(typedAnswerValues(chosen, { properties }), []);
  assert.deepEqual(new Set(typedAnswerValues({ free: TYPED, other: "mine" }, { properties })), new Set([TYPED, "mine"]));
});
