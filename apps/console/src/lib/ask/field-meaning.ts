// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a stream's fields mean to Ask, read only from the stream's own schema
 * (`schema.properties[field].x_pdpp_role` and, for money, `x_pdpp_money`).
 * This is the single place Ask turns a declaration into a typed meaning. No
 * source name appears here and nothing is guessed from a field name.
 *
 * Money declaration (a field entry):
 *   x_pdpp_role: "money"
 *   x_pdpp_money: { unit: "minor" | "major",
 *                   currency: "<ISO 4217>"  XOR  currency_field: "<sibling field>",
 *                   scope: "item" | "order" | "balance" | "transaction" }
 * Neither currency nor currency_field is allowed and means "list only": Ask
 * shows the amounts and never adds them. A malformed declaration is reported
 * as a problem and the field reads as undeclared; Ask never repairs it.
 * Existing roles keep their meaning: "primary-title" is the title, "event-time"
 * the event time, "amount" a plain quantity; other roles are not used by Ask.
 */

export const MONEY_UNITS = ["minor", "major"] as const;
export const MONEY_SCOPES = ["item", "order", "balance", "transaction"] as const;

export type MoneyUnit = (typeof MONEY_UNITS)[number];
export type MoneyScope = (typeof MONEY_SCOPES)[number];

/** Where a money field's currency comes from. `unknown` means list only. */
export type MoneyCurrency =
  | { source: "fixed"; code: string }
  | { source: "field"; field: string }
  | { source: "unknown" };

export type FieldMeaning =
  | { kind: "title" }
  | { kind: "event-time" }
  | { kind: "quantity" }
  | { kind: "money"; unit: MoneyUnit; currency: MoneyCurrency; scope: MoneyScope }
  | { kind: "undeclared" };

export type DeclarationProblemCode =
  | "money-both-currency-forms"
  | "money-currency-field-missing"
  | "money-currency-not-iso"
  | "money-declaration-missing"
  | "money-declaration-without-role"
  | "money-unit-unknown"
  | "money-scope-unknown"
  | "money-unknown-key";

export interface DeclarationProblem {
  readonly code: DeclarationProblemCode;
  readonly field: string;
}

export interface StreamFieldMeanings {
  readonly fields: Readonly<Record<string, FieldMeaning>>;
  readonly problems: readonly DeclarationProblem[];
}

const UNDECLARED: FieldMeaning = Object.freeze({ kind: "undeclared" });
const ISO_4217 = /^[A-Z]{3}$/;
const MONEY_KEYS: ReadonlySet<string> = new Set(["unit", "currency", "currency_field", "scope"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasMember = (list: readonly string[], value: unknown): boolean =>
  typeof value === "string" && list.includes(value);

function parseMoney(
  field: string,
  declaration: unknown,
  siblings: ReadonlySet<string>
): { meaning: FieldMeaning; problem?: DeclarationProblemCode } {
  const bad = (problem: DeclarationProblemCode) => ({ meaning: UNDECLARED, problem });
  if (!isRecord(declaration)) {
    return bad("money-declaration-missing");
  }
  if (Object.keys(declaration).some((key) => !MONEY_KEYS.has(key))) {
    return bad("money-unknown-key");
  }
  if (!hasMember(MONEY_UNITS, declaration.unit)) {
    return bad("money-unit-unknown");
  }
  if (!hasMember(MONEY_SCOPES, declaration.scope)) {
    return bad("money-scope-unknown");
  }
  const { currency, currency_field: currencyField } = declaration;
  if (currency !== undefined && currencyField !== undefined) {
    return bad("money-both-currency-forms");
  }
  let source: MoneyCurrency = { source: "unknown" };
  if (currency !== undefined) {
    if (typeof currency !== "string" || !ISO_4217.test(currency)) {
      return bad("money-currency-not-iso");
    }
    source = { source: "fixed", code: currency };
  } else if (currencyField !== undefined) {
    if (typeof currencyField !== "string" || currencyField === field || !siblings.has(currencyField)) {
      return bad("money-currency-field-missing");
    }
    source = { source: "field", field: currencyField };
  }
  return {
    meaning: {
      kind: "money",
      unit: declaration.unit as MoneyUnit,
      currency: source,
      scope: declaration.scope as MoneyScope,
    },
  };
}

const PLAIN_ROLES: Readonly<Record<string, FieldMeaning>> = {
  "event-time": { kind: "event-time" },
  "primary-title": { kind: "title" },
  amount: { kind: "quantity" },
};

/** Read one stream schema (`{ properties: { field: {...} } }`) into per-field meanings. */
export function parseStreamFieldMeanings(streamSchema: unknown): StreamFieldMeanings {
  const properties = isRecord(streamSchema) && isRecord(streamSchema.properties) ? streamSchema.properties : {};
  const siblings = new Set(Object.keys(properties));
  const fields: Record<string, FieldMeaning> = {};
  const problems: DeclarationProblem[] = [];
  for (const [field, entry] of Object.entries(properties)) {
    const declared = isRecord(entry) ? entry : {};
    const role = typeof declared.x_pdpp_role === "string" ? declared.x_pdpp_role.trim() : "";
    const hasMoneyDeclaration = declared.x_pdpp_money !== undefined;
    if (role === "money") {
      const { meaning, problem } = parseMoney(field, declared.x_pdpp_money, siblings);
      fields[field] = meaning;
      if (problem) {
        problems.push({ code: problem, field });
      }
      continue;
    }
    fields[field] = Object.hasOwn(PLAIN_ROLES, role) ? (PLAIN_ROLES[role] ?? UNDECLARED) : UNDECLARED;
    if (hasMoneyDeclaration) {
      problems.push({ code: "money-declaration-without-role", field });
    }
  }
  return { fields, problems };
}
