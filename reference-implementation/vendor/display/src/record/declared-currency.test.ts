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
