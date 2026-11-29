// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseStreamFieldMeanings } from "./field-meaning.ts";

const schema = (properties: Record<string, unknown>) => ({ properties });
const money = (declaration: unknown, extra: Record<string, unknown> = {}) => ({
  type: "integer",
  x_pdpp_role: "money",
  x_pdpp_money: declaration,
  ...extra,
});

// ─── Absent: no declaration, no totals ────────────────────────────────────────

test("absent declaration: a price-looking field is undeclared, never money", () => {
  const { fields, problems } = parseStreamFieldMeanings(
    schema({ price: { type: "number" }, total_cents: { type: "integer" }, amount_usd: { type: "number" } })
  );
  assert.deepEqual(fields, {
    price: { kind: "undeclared" },
    total_cents: { kind: "undeclared" },
    amount_usd: { kind: "undeclared" },
  });
  assert.deepEqual(problems, []);
});

test("absent schema or properties reads as no fields", () => {
  for (const input of [undefined, null, {}, { properties: [] }, "x"]) {
    assert.deepEqual(parseStreamFieldMeanings(input), { fields: {}, problems: [] });
  }
});

test("the existing plain-quantity role stays a quantity, never money", () => {
  const { fields } = parseStreamFieldMeanings(schema({ quantity: { type: "integer", x_pdpp_role: "amount" } }));
  assert.deepEqual(fields.quantity, { kind: "quantity" });
});

// ─── Valid declarations ───────────────────────────────────────────────────────

test("title, event time and other roles", () => {
  const { fields } = parseStreamFieldMeanings(
    schema({
      name: { type: "string", x_pdpp_role: "primary-title" },
      at: { type: "string", x_pdpp_role: "event-time" },
      who: { type: "string", x_pdpp_role: "actor" },
      constructor: { type: "string", x_pdpp_role: "constructor" },
    })
  );
  assert.deepEqual(fields.name, { kind: "title" });
  assert.deepEqual(fields.at, { kind: "event-time" });
  assert.deepEqual(fields.who, { kind: "undeclared" });
  assert.deepEqual(fields.constructor, { kind: "undeclared" });
});

test("money with a fixed currency", () => {
  const { fields, problems } = parseStreamFieldMeanings(
    schema({ price: money({ unit: "major", currency: "EUR", scope: "item" }) })
  );
  assert.deepEqual(fields.price, {
    kind: "money",
    unit: "major",
    currency: { source: "fixed", code: "EUR" },
    scope: "item",
  });
  assert.deepEqual(problems, []);
});

test("money with a currency read from a sibling field", () => {
  const { fields } = parseStreamFieldMeanings(
    schema({ cents: money({ unit: "minor", currency_field: "cur", scope: "order" }), cur: { type: "string" } })
  );
  assert.deepEqual(fields.cents, {
    kind: "money",
    unit: "minor",
    currency: { source: "field", field: "cur" },
    scope: "order",
  });
});

test("money with neither currency nor currency_field means list only", () => {
  const { fields, problems } = parseStreamFieldMeanings(
    schema({ charged: money({ unit: "minor", scope: "transaction" }) })
  );
  assert.deepEqual(fields.charged, {
    kind: "money",
    unit: "minor",
    currency: { source: "unknown" },
    scope: "transaction",
  });
  assert.deepEqual(problems, []);
});

test("every scope in the vocabulary is accepted", () => {
  for (const scope of ["item", "order", "balance", "transaction"]) {
    const { fields } = parseStreamFieldMeanings(schema({ v: money({ unit: "minor", currency: "USD", scope }) }));
    assert.equal(fields.v?.kind, "money", scope);
  }
});

// ─── Malformed: undeclared plus a named problem ───────────────────────────────

const malformed: ReadonlyArray<readonly [string, unknown, string]> = [
  [
    "both currency and currency_field",
    { unit: "minor", currency: "USD", currency_field: "cur", scope: "item" },
    "money-both-currency-forms",
  ],
  ["unknown scope", { unit: "minor", currency: "USD", scope: "basket" }, "money-scope-unknown"],
  ["missing scope", { unit: "minor", currency: "USD" }, "money-scope-unknown"],
  ["unknown unit", { unit: "cents", currency: "USD", scope: "item" }, "money-unit-unknown"],
  ["lower-case currency", { unit: "minor", currency: "usd", scope: "item" }, "money-currency-not-iso"],
  [
    "currency_field naming no sibling",
    { unit: "minor", currency_field: "nope", scope: "item" },
    "money-currency-field-missing",
  ],
  [
    "currency_field naming itself",
    { unit: "minor", currency_field: "v", scope: "item" },
    "money-currency-field-missing",
  ],
  ["unknown key", { unit: "minor", currency: "USD", scope: "item", currencey: "USD" }, "money-unknown-key"],
  ["role without a declaration", undefined, "money-declaration-missing"],
  ["declaration that is not an object", "USD", "money-declaration-missing"],
];

for (const [name, declaration, code] of malformed) {
  test(`malformed money (${name}) is undeclared and reported`, () => {
    const { fields, problems } = parseStreamFieldMeanings(schema({ v: money(declaration), cur: { type: "string" } }));
    assert.deepEqual(fields.v, { kind: "undeclared" });
    assert.deepEqual(problems, [{ code, field: "v" }]);
  });
}

test("a money declaration without the money role is reported and the role decides", () => {
  const { fields, problems } = parseStreamFieldMeanings(
    schema({ v: { type: "integer", x_pdpp_money: { unit: "minor", currency: "USD", scope: "item" } } })
  );
  assert.deepEqual(fields.v, { kind: "undeclared" });
  assert.deepEqual(problems, [{ code: "money-declaration-without-role", field: "v" }]);
});

test("one malformed field does not change its neighbours", () => {
  const { fields, problems } = parseStreamFieldMeanings(
    schema({
      bad: money({ unit: "minor", scope: "basket" }),
      good: money({ unit: "minor", currency: "USD", scope: "item" }),
    })
  );
  assert.equal(fields.bad?.kind, "undeclared");
  assert.equal(fields.good?.kind, "money");
  assert.equal(problems.length, 1);
});
