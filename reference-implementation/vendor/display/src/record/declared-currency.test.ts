// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {formatDeclaredAmount, deriveDeclaredFieldTypes} from "./record-format.ts";
import {buildRecordPreview} from "./record-preview.ts";
test("declared amount units never imply dollars (round-6 lead currency correction)", () => {
  assert.equal(formatDeclaredAmount(-12345, "currency_milliunits")?.text, "-12.35");
  assert.equal(formatDeclaredAmount(1234, "currency_minor_units")?.text, "12.34");
  assert.equal(formatDeclaredAmount(-12.34, "currency_major_units")?.text, "-12.34");
  assert.equal(formatDeclaredAmount(12, {type: "currency_major_units", currency: "USD"})?.text, "$12.00");
  assert.equal(formatDeclaredAmount(-12, {type: "currency_major_units", currency: "EUR"})?.text, "-€12.00");
  for (const currency of ["XYZ", "bad code", ""]) assert.equal(formatDeclaredAmount(12, {type: "currency_major_units", currency})?.text, "12.00");
  assert.equal(formatDeclaredAmount("12", "currency_major_units"), null);
  assert.equal(formatDeclaredAmount(12, undefined), null);
});
test("a sibling currency follows each record, including through capability projection", () => {
  const types = deriveDeclaredFieldTypes({field_capabilities: {amount: {type: "currency_major_units", currency_field: "code"}}});
  for (const [code, expected] of [["USD", "$12.00"], ["EUR", "€12.00"], ["XYZ", "12.00"]]) {
    assert.equal(buildRecordPreview("money", {amount: 12, code}, types, {amount: "amount"})?.amount, expected);
  }
});

test("unknown currency uses the caller's language with two fractional digits", () => {
  assert.equal(formatDeclaredAmount(4381200, "currency_milliunits", {}, "de-DE")?.text, "4.381,20");
});

test("a stored amount is divided by its own currency's minor unit", () => {
  const minor = {type: "currency_minor_units", currencyField: "currency"};
  for (const [stored, currency, expected] of [
    [1500, "JPY", "¥1,500"],
    [-1500, "KRW", "-₩1,500"],
    [12345, "KWD", "KWD 12.345"],
    [12345, "IQD", "IQD 12.345"],
    [345050, "HUF", "HUF 3,450.50"],
    [12345, "CLF", "CLF 1.2345"],
    [1842, "USD", "$18.42"],
    [1842, "jpy", "¥1,842"],
    [1842, "XYZ", "18.42"],
    [1842, null, "18.42"],
  ] as const) {
    assert.equal(formatDeclaredAmount(stored, minor, {currency})?.text.replace("\u00a0", " "), expected, String(currency));
  }
});

test("a yen price reads the same on a record card", () => {
  const types = deriveDeclaredFieldTypes({field_capabilities: {line_total_cents: {type: "currency_minor_units", currency_field: "currency"}}});
  assert.equal(buildRecordPreview("money", {line_total_cents: 1234, currency: "JPY"}, types, {line_total_cents: "amount"})?.amount, "¥1,234");
});
