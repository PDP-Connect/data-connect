// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { getOne, referenceQueries } from "../lib/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "./postgres-storage.ts";
import { grantFieldNames } from "./readable-fields.ts";

interface MoneyAnnotation {
  currency?: string;
  currency_field?: string;
  scope?: "item" | "order";
  unit: "major" | "minor";
}

export type MoneyFields = Map<string, MoneyAnnotation>;

const CURRENCY_CODE = /^[A-Z]{3}$/;

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseIssuanceData(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") {
    return objectValue(value);
  }
  try {
    return objectValue(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function moneyFieldsFromStream(
  declaration: Record<string, unknown>,
  streamGrant: Record<string, unknown>
): MoneyFields {
  const fields = new Set(grantFieldNames(streamGrant));
  const properties = objectValue(objectValue(declaration.schema)?.properties) ?? {};
  const result: MoneyFields = new Map();
  for (const field of fields) {
    const schema = Object.hasOwn(properties, field) ? objectValue(properties[field]) : undefined;
    const annotation = objectValue(schema?.x_pdpp_money);
    if (annotation?.unit !== "major" && annotation?.unit !== "minor") {
      continue;
    }
    const { currency, currency_field: currencyField, scope, unit } = annotation;
    result.set(field, {
      unit,
      ...(typeof currency === "string" && CURRENCY_CODE.test(currency) ? { currency } : {}),
      ...(typeof currencyField === "string" && fields.has(currencyField) ? { currency_field: currencyField } : {}),
      ...(scope === "item" || scope === "order" ? { scope } : {}),
    });
  }
  return result;
}

// The issuance event and grant are written in the same transaction. Its
// retained declaration is independent of later edits to the connector. An
// older or remote grant without local issuance evidence has no money metadata.
export async function readGrantedMoneyFields(
  grant: Record<string, unknown> | null | undefined,
  streamName?: string
): Promise<Map<string, MoneyFields>> {
  const result = new Map<string, MoneyFields>();
  const clientId = objectValue(grant?.client)?.client_id;
  const subjectId = objectValue(grant?.subject)?.id;
  if (
    typeof grant?.grant_id !== "string" ||
    typeof clientId !== "string" ||
    typeof subjectId !== "string" ||
    !Array.isArray(grant.streams)
  ) {
    return result;
  }
  const query = referenceQueries.spineGetIssuedGrantDeclaration;
  const bindings = [grant.grant_id, clientId, subjectId];
  let parameter = 0;
  const row = isPostgresStorageBackend()
    ? (await postgresQuery<{ data_json: unknown }>(query.sql.replaceAll("?", () => `$${++parameter}`), bindings)).rows[0]
    : getOne<{ data_json: string }>(query, bindings);
  const data = parseIssuanceData(row?.data_json);
  const declaration = objectValue(objectValue(data?.source_declaration_snapshot)?.declaration);
  const source = objectValue(declaration?.source);
  const grantSource = objectValue(grant.source);
  if (
    !Array.isArray(declaration?.streams) ||
    typeof declaration.declaration_version !== "string" ||
    declaration.declaration_version !== objectValue(grant.source_declaration)?.version ||
    typeof grantSource?.id !== "string" ||
    source?.id !== grantSource?.id ||
    source?.kind !== grantSource?.kind
  ) {
    return result;
  }
  const declarationStreams = declaration.streams.map(objectValue);
  for (const selection of grant.streams.map(objectValue)) {
    if (typeof selection?.name !== "string" || (streamName !== undefined && selection.name !== streamName)) {
      continue;
    }
    const stream = declarationStreams.find((entry) => entry?.name === selection.name);
    if (stream) {
      const annotations = moneyFieldsFromStream(stream, selection);
      if (annotations.size > 0) {
        result.set(selection.name, annotations);
      }
    }
  }
  return result;
}

export async function recordMoneyMetadata(
  grant: Record<string, unknown> | null | undefined,
  streamName: string | undefined,
  records: readonly Record<string, unknown>[],
  meta: unknown
): Promise<Record<string, unknown>> {
  if (!streamName || records.length === 0) {
    return {};
  }
  const annotations = (await readGrantedMoneyFields(grant, streamName)).get(streamName);
  if (!annotations) {
    return {};
  }
  const fields = new Set(records.flatMap((record) => Object.keys(objectValue(record.data) ?? {})));
  const fieldMoney = Array.from(annotations).filter(([field]) => fields.has(field));
  return fieldMoney.length === 0 ? {} : { meta: { ...objectValue(meta), field_money: Object.fromEntries(fieldMoney) } };
}
