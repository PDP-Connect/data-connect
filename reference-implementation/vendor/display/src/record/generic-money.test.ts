// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { deriveDeclaredFieldTypes } from "./record-format.ts";
import { buildRecordPreview } from "./record-preview.ts";

function manifestTypes(connector: string, streamName: string) {
  const input = JSON.parse(readFileSync(new URL(
    `../../../../test/fixtures/shipped-manifests/connectors/${connector}/manifest.json`, import.meta.url,
  ), "utf8")) as {
    streams: Array<{ name: string; schema: { properties: Record<string, {
      x_pdpp_type?: string; x_pdpp_currency?: string; x_pdpp_currency_field?: string;
    }> } }>;
  };
  const stream = input.streams.find(({ name }) => name === streamName);
  assert.ok(stream);
  return deriveDeclaredFieldTypes({
    field_capabilities: Object.fromEntries(Object.entries(stream.schema.properties).map(([name, schema]) => [
      name, { type: schema.x_pdpp_type, ...(schema.x_pdpp_currency ? { currency: schema.x_pdpp_currency } : {}),
        ...(schema.x_pdpp_currency_field ? { currency_field: schema.x_pdpp_currency_field } : {}) },
    ])),
  });
}

test("generic Chase balance uses its shipped currency field and leaves undeclared numbers untouched", () => {
  const types = manifestTypes("chase", "balances");
  const preview = buildRecordPreview("generic", { currency: "USD", ledger_balance_cents: 123456, samples: 123456 }, types);
  assert.equal(preview?.fields?.find(({ name }) => name === "ledger_balance_cents")?.value, "$1,234.56");
  assert.equal(preview?.fields?.find(({ name }) => name === "samples")?.value, "123456");
});

test("generic YNAB amount uses declared thousandths without guessing a currency", () => {
  const types = manifestTypes("ynab", "transactions");
  const preview = buildRecordPreview("money", { amount: 4381200 }, types);
  assert.equal(preview?.kind, "generic");
  assert.equal(preview?.fields?.find(({ name }) => name === "amount")?.value, "4,381.20");
});

test("generic USAA balance honors the manifest's static currency", () => {
  const types = manifestTypes("usaa", "account_stats");
  const preview = buildRecordPreview("generic", { balance_cents: 123456 }, types);
  assert.equal(preview?.fields?.find(({ name }) => name === "balance_cents")?.value, "$1,234.56");
});
