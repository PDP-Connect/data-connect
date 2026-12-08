// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { summarize } from "./timeline-summaries.ts";

test("a transactions record surfaces amount + merchant, not a bare timestamp", () => {
  const line = summarize("fabrikam_bank_demo", "transactions", {
    amount_cents: -1245,
    currency: "USD",
    merchant: "Bluebird Bakery",
    posted_at: "2026-04-22T13:42:00Z",
  });
  assert.ok(line.includes("-12.45"), line);
  assert.ok(!line.includes("$"), line);
  assert.ok(line.includes("Bluebird Bakery"), line);
  assert.ok(!line.includes("2026-04-22T13:42:00Z"), line);
});

test("a transaction amount follows the unit and currency its manifest declares", () => {
  // The shipped Chase manifest declares `amount` as `currency_minor_units` with `currency` as its currency field.
  // -1245 is integer cents: -$12.45, never -$1245.00. No connector is named in the summary code.
  const declared = { amount: { type: "currency_minor_units", currencyField: "currency" } };
  const line = summarize("chase", "transactions", {
    amount: -1245,
    currency: "USD",
    date: "2026-04-22",
    name: "Bluebird Bakery",
  }, declared);
  assert.ok(line.includes("-$12.45"), line);
  assert.ok(line.includes("Bluebird Bakery"), line);
  assert.ok(!line.includes("-$1245.00"), line);
});

test("a pay-statement record formats its cents amount", () => {
  const line = summarize("acme_payroll_demo", "pay_statements", {
    employer: "Northwind Studios",
    gross_pay_cents: 612_500,
    net_pay_cents: 438_120,
    period_end: "2026-03-31",
  });
  assert.ok(line.includes("6,125.00"), line);
  assert.ok(line.includes("Northwind Studios"), line);
  assert.ok(!line.startsWith("2026-"), line);
});

test("a tax-document record surfaces its document kind", () => {
  const line = summarize("acme_payroll_demo", "tax_documents", {
    document_kind: "W2",
    issued_at: "2026-01-31T00:00:00Z",
    year: 2025,
  });
  assert.ok(line.includes("W2"), line);
});

test("a clinical-visit record surfaces the provider name", () => {
  const line = summarize("northwind_health_demo", "clinical_visits", {
    provider_name: "Dr. Avery Hale",
    visit_at: "2026-02-14T15:30:00Z",
  });
  assert.ok(line.includes("Dr. Avery Hale"), line);
});

test("explicit per-stream summaries still win over the broadened fallback", () => {
  const line = summarize("gmail", "messages", {
    from: "alice@example.com",
    subject: "Lunch?",
  });
  assert.ok(line.includes("alice@example.com"), line);
  assert.ok(line.includes("Lunch?"), line);
});

test("a record with no human-identifying field degrades to a placeholder", () => {
  const line = summarize("opaque", "blobs", { checksum_sha: "deadbeef", id: "abc" });
  assert.equal(line, "(no summary)");
});

test("declared timeline thousandths and bare numbers do not use magnitude or currency guesses", () => {
  assert.equal(summarize("synthetic", "transactions", { amount: 4381200 }, { amount: "currency_milliunits" }), "4,381.20");
  assert.equal(summarize("synthetic", "transactions", { amount: 12001 }), "12,001.00");
});
