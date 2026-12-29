// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { buildRecordPreview } from "./record-preview.ts";
import { formatDeclaredAmount, formatRecordFieldValue } from "./record-format.ts";
import { personDate, personTime } from "../time/date-words.ts";

test("a message preview does not split an emoji cluster at its text limit", () => {
  const prefix = "a".repeat(218);
  const body = prefix + "👩‍🔬" + " rest";
  const preview = buildRecordPreview("message", { body }, null, { body: "secondary" });
  assert.equal(preview?.body, prefix + "…");
});

test("an undeclared currency type is still a neutral number in the requested locale", () => {
  const preview = buildRecordPreview("money", { amount: 12345.5 }, null, { amount: "amount" }, [], "de-DE");
  assert.equal(preview?.amount, "12.345,5");
});

test("written event clock uses the requested hour convention", () => {
  const preview = buildRecordPreview("event", { title: "Lunch", clock: "2024-03-02T15:30:00" }, null, { title: "primary-title", clock: "event-time" }, [], "de-DE");
  assert.equal(preview?.eventTime, "15:30");
});

test("declared units and calendar days preserve their meaning across locales", () => {
  const minor = { type: "currency_minor_units", currencyField: "code" };
  assert.equal(formatDeclaredAmount(-12345, minor, { code: "KWD" }, "de-DE")?.text, new Intl.NumberFormat("de-DE", { style: "currency", currency: "KWD", minimumFractionDigits: 3, maximumFractionDigits: 3 }).format(-12.345));
  assert.equal(formatDeclaredAmount(1234, minor, { code: "JPY" }, "ja-JP")?.text, "￥1,234");
  assert.equal(formatRecordFieldValue(0, "count", undefined, "integer"), null);
  assert.equal(formatRecordFieldValue("12345", "count", undefined, "integer"), null);
  assert.equal(formatRecordFieldValue(false, "enabled", undefined, "boolean"), null);
  assert.equal(formatRecordFieldValue(["one"], "labels", undefined)?.text, "one");
  const now = Date.UTC(2026, 11, 28);
  assert.equal(personDate("1969-12-31", "America/Los_Angeles", "en-US", now), "Dec\u00a031,\u00a01969");
  assert.equal(personTime("1969-12-31", "Asia/Kolkata", "de-DE"), "");
  assert.equal(personTime("1969-12-31T12:00:00Z", "Asia/Kolkata", "de-DE"), "17:30");
  assert.equal(personTime("1969-12-31T12:00:00Z", "America/Los_Angeles", "en-US"), "4:00\u00a0AM");
  assert.equal(personTime("1969-12-31T12:00:00Z", "Asia/Kolkata", "ar-EG"), new Intl.DateTimeFormat("ar-EG", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" }).format(Date.parse("1969-12-31T12:00:00Z")).replace(/ /g, "\u00a0"));
});
