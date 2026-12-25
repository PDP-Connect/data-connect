// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { __internal } from "../src/tools.ts";

const { toFetchToolResult } = __internal;

function fetched(data: Record<string, unknown>, meta: Record<string, unknown> = {}) {
  const body = { object: "record", stream: "events", id: "e1", data, meta };
  const response = { ok: true, status: 200, requestId: null, body } as unknown as Parameters<typeof toFetchToolResult>[0];
  const result = toFetchToolResult(response, "https://provider.test", "cin_a/events:e1");
  const shown = result.content[0] as { text: string };
  return JSON.parse(shown.text) as { metadata: Record<string, string>; text: string };
}

test("an opened calendar event shows when and where it is, and that it was cancelled", () => {
  const document = fetched({
    id: "e1",
    summary: "Dentist",
    start: "2026-05-02T09:00:00-07:00",
    end: null,
    location: "12 Main St",
    status: "cancelled",
    attendees: ["a@x.example"],
  });

  assert.equal(document.text, "Dentist", "the declared text stays as it is");
  assert.equal(
    document.metadata.other_fields,
    [
      "start: 2026-05-02T09:00:00-07:00",
      "location: 12 Main St",
      "status: cancelled",
      'attendees: ["a@x.example"]',
    ].join("\n")
  );
});

test("the other fields stay short, and those that do not fit are named", () => {
  const long = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`n_${i}`, "x\n".repeat(5000)]));
  const shown = fetched({ text: "Body", ...long, status: "open" }).metadata.other_fields ?? "";

  assert.ok(shown.length < 1300, `got ${shown.length} characters`);
  assert.ok(shown.includes("status: open"), "a short field after the long ones is still shown");
  assert.match(shown, /\nnot shown: n_6, .*n_11$/);
});

test("an amount that is already shown with its unit is not repeated without it", () => {
  const { metadata } = fetched(
    { summary: "Rent", amount: 1250, memo: "May" },
    { field_money: { amount: { currency: "USD", unit: "minor" } } }
  );
  assert.equal(metadata.money_amounts, "amount: 1250 (USD, minor units)");
  assert.equal(metadata.other_fields, "memo: May");
});
