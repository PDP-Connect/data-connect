// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A sum, minimum or maximum over amounts in several currencies has no meaning:
 * it is refused, for one connection and across connections, and the refusal
 * tells a reader of the currency field how to ask for one currency.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { aggregateRecordsAcrossBindings, ingestRecord } from "../server/records.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

const CONNECTOR_ID = "mixed-currencies";
const STREAM = "receipts";
const A = "cin_mixed_currencies_a";
const B = "cin_mixed_currencies_b";
const NOW = "2026-10-01T00:00:00.000Z";

const metrics = ["amount", "price", "fee"];
const manifest = withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: CONNECTOR_ID,
    display_name: "Mixed currencies",
    manifest_uri: `https://sources.example/${CONNECTOR_ID}`,
    protocol_version: "0.1.0",
    streams: [
      {
        name: STREAM,
        primary_key: ["id"],
        query: { aggregations: { max: metrics, min: metrics, sum: metrics } },
        schema: {
          properties: {
            amount: { type: ["integer", "null"], x_pdpp_currency_field: "currency", x_pdpp_type: "currency_minor_units" },
            currency: { type: ["string", "null"] },
            fee: { type: "integer", x_pdpp_currency: "USD", x_pdpp_type: "currency_minor_units" },
            id: { type: "string" },
            price: { type: "integer", x_pdpp_money: { currency_field: "currency", unit: "minor" } },
          },
          required: ["id"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
    version: "1.0.0",
  },
  { sourceId: `https://sources.example/${CONNECTOR_ID}` }
);

type Row = [currency: string | null, amount: number | null];

async function withReceipts(
  rows: Record<string, Row[]>,
  run: (ask: (params: Record<string, unknown>, fields?: string[]) => Promise<unknown>) => Promise<void>
): Promise<void> {
  initDb(":memory:");
  try {
    await registerConnector(manifest);
    const store = createSqliteConnectorInstanceStore();
    for (const [instance, receipts] of Object.entries(rows)) {
      await store.upsert({
        connectorId: CONNECTOR_ID,
        connectorInstanceId: instance,
        createdAt: NOW,
        displayName: instance,
        ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
        sourceBinding: { account: instance },
        sourceBindingKey: instance,
        sourceKind: "account",
        status: "active",
        updatedAt: NOW,
      });
      for (const [index, [currency, amount]] of receipts.entries()) {
        const id = `${instance}-${index}`;
        await ingestRecord({ connector_id: CONNECTOR_ID, connector_instance_id: instance } as never, {
          data: { amount, currency, fee: 10, id, price: amount ?? 0 },
          emitted_at: NOW,
          key: id,
          stream: STREAM,
        } as never);
      }
    }
    const instances = Object.keys(rows);
    await run(async (params, fields = ["id", "amount", "currency", "fee", "price"]) => {
      const result = await aggregateRecordsAcrossBindings(
        instances.map((connectorInstanceId) => ({ connectorId: CONNECTOR_ID, connectorInstanceId })) as never,
        STREAM,
        { streams: [{ fields, instance_ids: instances, name: STREAM }] } as never,
        params,
        manifest as never
      );
      return result.value;
    });
  } finally {
    closeDb();
  }
}

const refusal = (text: RegExp) => (error: { code?: string; message: string }) => {
  assert.equal(error.code, "invalid_request");
  assert.match(error.message, text);
  return true;
};

for (const [where, rows] of [
  ["one connection", { [A]: [["USD", 1000], ["EUR", 700]] }],
  ["two connections with one currency each", { [A]: [["USD", 1000]], [B]: [["EUR", 700]] }],
] as Array<[string, Record<string, Row[]>]>) {
  test(`amounts in several currencies get no single total: ${where}`, () =>
    withReceipts(rows, async (ask) => {
      for (const metric of ["sum", "min", "max"]) {
        for (const field of ["amount", "price"]) {
          await assert.rejects(ask({ field, metric }), refusal(/more than one currency \(EUR, USD\).*filter on 'currency'/));
        }
      }
      assert.equal(await ask({ field: "amount", filter: { currency: "EUR" }, metric: "sum" }), 700);
      assert.equal(await ask({ field: "fee", metric: "sum" }), 20, "one declared currency for every record");
    }));

  test(`the refusal says nothing about currencies to an app that may not read them: ${where}`, () =>
    withReceipts(rows, async (ask) => {
      await assert.rejects(ask({ field: "amount", metric: "sum" }, ["id", "amount"]), (error: Error) => {
        refusal(/values cannot be combined$/)(error);
        assert.doesNotMatch(error.message, /EUR|USD|currenc/i);
        return true;
      });
    }));
}

test("one currency keeps its total, whatever its spelling and whatever records have no amount", () =>
  withReceipts({ [A]: [["USD", 1000], [" usd ", 5], ["EUR", null], [null, 2]] }, async (ask) => {
    assert.equal(await ask({ field: "amount", metric: "sum" }), 1007);
    assert.equal(await ask({ field: "amount", metric: "max" }), 1000);
  }));
