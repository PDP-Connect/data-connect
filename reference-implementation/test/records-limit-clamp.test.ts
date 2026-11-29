// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Records-list page-limit contract: an over-max `limit` is clamped to the
 * spec-core §8 maximum (100) and the reduction is surfaced via a structured
 * `limit_clamped` entry in the canonical `meta.warnings[]` envelope — never
 * silently. A request within the cap produces no such warning.
 *
 * This closes the silent-clamp token-efficiency gap: an agent that
 * optimistically asks for `limit=500` gets a valid bounded page AND learns the
 * effective page size, instead of reasoning against a 500-record page it never
 * received.
 *
 * Exercises the SQLite reference path directly via `queryRecords`, mirroring
 * `records-meta-window.test.js`, plus the shared `clampRecordsPageLimit`
 * helper that both the SQLite and Postgres record paths use.
 *
 * Contract: spec-core.md §8 ("List records") — "Records per page. Default 25,
 * max 100."; openspec/changes/add-records-limit-clamp-warning.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import {
  CANONICAL_WARNING_CODES,
  clampRecordsPageLimit,
  RECORDS_DEFAULT_PAGE_LIMIT,
  RECORDS_MAX_PAGE_LIMIT,
} from "../server/connection-id-request.ts";
import { resolveFanInBindings } from "../server/connection-identity.ts";
import { closeDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import {
  ingestRecord,
  queryRecordsAcrossBindings as queryRecordsAcrossBindingsUntyped,
  queryRecords as queryRecordsUntyped,
} from "../server/records.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

// queryRecords/queryRecordsAcrossBindings are imported from checkJs:false
// JS; their `manifest` parameters are inferred as exactly `null` from a
// `manifest = null` default, which a real manifest object never satisfies
// structurally. These wrappers restate the real contract, verified
// against the source bodies and response envelope shape.
interface QueryWarning {
  code: string;
  detail?: unknown;
  message: string;
  param?: string;
}

interface QueryRecordsResponse {
  data: Array<{ id: string }>;
  has_more: boolean;
  meta?: { warnings?: QueryWarning[] };
}

type QueryRecordsFn = (
  storageTarget: unknown,
  stream: string,
  grant: unknown,
  requestParams: Record<string, unknown>,
  manifest: unknown
) => Promise<QueryRecordsResponse>;

const queryRecords = queryRecordsUntyped as QueryRecordsFn;

type QueryRecordsAcrossBindingsFn = (
  bindings: unknown,
  stream: string,
  grant: unknown,
  requestParams: Record<string, unknown>,
  manifest: unknown
) => Promise<QueryRecordsResponse>;

const queryRecordsAcrossBindings = queryRecordsAcrossBindingsUntyped as QueryRecordsAcrossBindingsFn;

const CONNECTOR_ID = "limit-clamp";
const STREAM = "messages";
const INSTANCE_A = "cin_limit_clamp_account_a";
const INSTANCE_B = "cin_limit_clamp_account_b";

const manifest = withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: CONNECTOR_ID,
    display_name: "Limit-clamp Test Connector",
    manifest_uri: `https://sources.example/${CONNECTOR_ID}`,
    protocol_version: "0.1.0",
    streams: [
      {
        cursor_field: "received_at",
        name: STREAM,
        primary_key: ["id"],
        schema: {
          properties: {
            id: { type: "string" },
            received_at: { format: "date-time", type: "string" },
            subject: { type: "string" },
          },
          required: ["id", "subject", "received_at"],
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

const grant = {
  streams: [{ fields: ["id", "subject", "received_at"], name: STREAM }],
};

function target(connectorId: string, instanceId: string): { connector_id: string; connector_instance_id: string } {
  return { connector_id: connectorId, connector_instance_id: instanceId };
}

function recordPayload(index: number) {
  // Zero-padded so lexical key order matches numeric order; received_at is
  // strictly increasing so the page is deterministic regardless of order.
  const id = `rec-${String(index).padStart(4, "0")}`;
  const received_at = new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString();
  return {
    data: { id, received_at, subject: `subject ${index}` },
    emitted_at: received_at,
    key: id,
    stream: STREAM,
  };
}

async function seedInstance(instanceId: string, displayName: string, bindingKey: string): Promise<void> {
  const store = createSqliteConnectorInstanceStore();
  const now = new Date().toISOString();
  await store.upsert({
    connectorId: CONNECTOR_ID,
    connectorInstanceId: instanceId,
    createdAt: now,
    displayName,
    ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
    sourceBinding: { account: bindingKey },
    sourceBindingKey: bindingKey,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
}

async function withSeededDb(recordCount: number, testFn: () => Promise<void>): Promise<void> {
  initDb();
  try {
    await registerConnector(manifest);
    await seedInstance(INSTANCE_A, "Account A", "a@example.com");
    for (let i = 0; i < recordCount; i += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: localized test assertion preserves its explicit contract.
      await ingestRecord(target(CONNECTOR_ID, INSTANCE_A), recordPayload(i));
    }
    await testFn();
  } finally {
    closeDb();
  }
}

async function withDualConnectionDb(perInstanceCount: number, testFn: () => Promise<void>): Promise<void> {
  initDb();
  try {
    await registerConnector(manifest);
    await seedInstance(INSTANCE_A, "Account A", "a@example.com");
    await seedInstance(INSTANCE_B, "Account B", "b@example.com");
    for (let i = 0; i < perInstanceCount; i += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: localized test assertion preserves its explicit contract.
      await ingestRecord(target(CONNECTOR_ID, INSTANCE_A), recordPayload(i));
      await ingestRecord(target(CONNECTOR_ID, INSTANCE_B), recordPayload(i));
    }
    await testFn();
  } finally {
    closeDb();
  }
}

function findLimitClampedWarning(response: QueryRecordsResponse): QueryWarning | null {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: localized test assertion preserves its explicit contract.
  const warnings = response?.meta?.warnings;
  if (!Array.isArray(warnings)) {
    return null;
  }
  return warnings.find((w) => w?.code === CANONICAL_WARNING_CODES.LIMIT_CLAMPED) ?? null;
}

// ─── clampRecordsPageLimit: helper-level coverage ────────────────────────────

test("clampRecordsPageLimit returns the default and no clamp when limit is absent", () => {
  assert.deepEqual(clampRecordsPageLimit(undefined), {
    clamped: false,
    limit: RECORDS_DEFAULT_PAGE_LIMIT,
    requested: null,
  });
});

test("clampRecordsPageLimit passes an in-range limit through unchanged", () => {
  assert.deepEqual(clampRecordsPageLimit("50"), { clamped: false, limit: 50, requested: 50 });
  assert.deepEqual(clampRecordsPageLimit(RECORDS_MAX_PAGE_LIMIT), {
    clamped: false,
    limit: RECORDS_MAX_PAGE_LIMIT,
    requested: RECORDS_MAX_PAGE_LIMIT,
  });
});

test("clampRecordsPageLimit clamps an over-max limit and flags it", () => {
  assert.deepEqual(clampRecordsPageLimit("500"), {
    clamped: true,
    limit: RECORDS_MAX_PAGE_LIMIT,
    requested: 500,
  });
});

// spec-core §8: `limit` is an integer, and "unsupported query shapes MUST be
// rejected with HTTP 400 and MUST NOT be silently ignored". Only an over-max
// integer is clamped; a malformed value is an `invalid_request` on `limit`.
const MALFORMED_LIMITS: readonly unknown[] = [
  "",
  "abc",
  "0",
  "-1",
  "-5",
  "+5",
  " 5",
  "5 ",
  "1junk",
  "1.5",
  "1e2",
  "0x10",
  "000",
  ["1", "2"],
  { x: "1" },
  true,
  0,
  -5,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
];

test("clampRecordsPageLimit rejects malformed limits as invalid_request on param limit", () => {
  for (const raw of MALFORMED_LIMITS) {
    assert.throws(
      () => clampRecordsPageLimit(raw),
      (err: unknown) => {
        const typed = err as Error & { code?: string; param?: string };
        return typed.code === "invalid_request" && typed.param === "limit";
      },
      `limit=${JSON.stringify(raw)} must be rejected`
    );
  }
});

test("clampRecordsPageLimit clamps integers of any length above the maximum", () => {
  // spec-core §8: "A request for more than 100 is clamped to 100 ... not an
  // error." The digits decide, so values past 2^53 still clamp.
  const twoPow53 = "9007199254740992";
  assert.deepEqual(clampRecordsPageLimit(twoPow53), { clamped: true, limit: 100, requested: 2 ** 53 });
  const thirtyDigits = "1".padEnd(30, "0");
  assert.deepEqual(clampRecordsPageLimit(thirtyDigits), { clamped: true, limit: 100, requested: 1e29 });
  assert.deepEqual(clampRecordsPageLimit(`000${thirtyDigits}`), { clamped: true, limit: 100, requested: 1e29 });
  assert.deepEqual(clampRecordsPageLimit("9".repeat(400)), {
    clamped: true,
    limit: 100,
    requested: Number.MAX_VALUE,
  });
  assert.deepEqual(clampRecordsPageLimit(2 ** 60), { clamped: true, limit: 100, requested: 2 ** 60 });
});

test("clampRecordsPageLimit accepts the integer boundaries 1, 100, and 101", () => {
  assert.deepEqual(clampRecordsPageLimit("1"), { clamped: false, limit: 1, requested: 1 });
  assert.deepEqual(clampRecordsPageLimit("100"), { clamped: false, limit: 100, requested: 100 });
  assert.deepEqual(clampRecordsPageLimit("101"), { clamped: true, limit: 100, requested: 101 });
  assert.deepEqual(clampRecordsPageLimit("0010"), { clamped: false, limit: 10, requested: 10 });
  assert.deepEqual(clampRecordsPageLimit("007"), { clamped: false, limit: 7, requested: 7 });
  assert.deepEqual(clampRecordsPageLimit("0100"), { clamped: false, limit: 100, requested: 100 });
  assert.deepEqual(clampRecordsPageLimit("000101"), { clamped: true, limit: 100, requested: 101 });
  assert.deepEqual(clampRecordsPageLimit(String(Number.MAX_SAFE_INTEGER)), {
    clamped: true,
    limit: 100,
    requested: Number.MAX_SAFE_INTEGER,
  });
  assert.deepEqual(clampRecordsPageLimit(null), { clamped: false, limit: RECORDS_DEFAULT_PAGE_LIMIT, requested: null });
});

// ─── queryRecords: end-to-end envelope coverage ──────────────────────────────

test("limit=500 returns at most 100 records and surfaces a limit_clamped warning", async () => {
  await withSeededDb(150, async () => {
    const response = await queryRecords(target(CONNECTOR_ID, INSTANCE_A), STREAM, grant, { limit: 500 }, manifest);
    assert.equal(response.data.length, RECORDS_MAX_PAGE_LIMIT, "page is clamped to 100 rows");
    assert.equal(response.has_more, true, "more records remain to page");

    const warning = findLimitClampedWarning(response);
    assert.ok(warning, "expected a limit_clamped warning in meta.warnings[]");
    assert.equal(warning.param, "limit");
    assert.deepEqual(warning.detail, {
      max_limit: RECORDS_MAX_PAGE_LIMIT,
      requested_limit: 500,
    });
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(warning.message, /500/, "message names the requested limit");
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(warning.message, /100/, "message names the effective maximum");
  });
});

test("an in-range limit returns no limit_clamped warning", async () => {
  await withSeededDb(150, async () => {
    const response = await queryRecords(target(CONNECTOR_ID, INSTANCE_A), STREAM, grant, { limit: 50 }, manifest);
    assert.equal(response.data.length, 50);
    assert.equal(findLimitClampedWarning(response), null, "no clamp warning for an in-range limit");
  });
});

test("queryRecords rejects a malformed limit instead of coercing it to a page size", async () => {
  await withSeededDb(150, async () => {
    for (const limit of ["1junk", "abc", "-1", ""]) {
      await assert.rejects(
        queryRecords(target(CONNECTOR_ID, INSTANCE_A), STREAM, grant, { limit }, manifest),
        (err: unknown) => {
          const typed = err as Error & { code?: string; param?: string };
          return typed.code === "invalid_request" && typed.param === "limit";
        },
        `limit=${JSON.stringify(limit)} must be rejected`
      );
    }
  });
});

test("the default page (no limit) returns at most 25 records and no clamp warning", async () => {
  await withSeededDb(150, async () => {
    const response = await queryRecords(target(CONNECTOR_ID, INSTANCE_A), STREAM, grant, {}, manifest);
    assert.equal(response.data.length, RECORDS_DEFAULT_PAGE_LIMIT);
    assert.equal(findLimitClampedWarning(response), null);
  });
});

test("limit exactly at the maximum (100) is not treated as a clamp", async () => {
  await withSeededDb(150, async () => {
    const response = await queryRecords(
      target(CONNECTOR_ID, INSTANCE_A),
      STREAM,
      grant,
      { limit: RECORDS_MAX_PAGE_LIMIT },
      manifest
    );
    assert.equal(response.data.length, RECORDS_MAX_PAGE_LIMIT);
    assert.equal(findLimitClampedWarning(response), null, "limit==max is exact, not clamped");
  });
});

// ─── multi-connection fan-in ─────────────────────────────────────────────────

test("multi-connection fan-in surfaces a single deduplicated limit_clamped warning", async () => {
  // The clamp applies once to the combined page: the fan-in caller sees
  // exactly one limit_clamped entry, not one per connection, and at most
  // RECORDS_MAX_PAGE_LIMIT records in total.
  await withDualConnectionDb(80, async () => {
    const { bindings } = await resolveFanInBindings({
      authorizedInstanceIds: [INSTANCE_A, INSTANCE_B],
      connectorId: CONNECTOR_ID,
      ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
    });
    assert.equal(bindings.length, 2, "expected two active bindings to fan in");

    const response = await queryRecordsAcrossBindings(bindings, STREAM, grant, { limit: 500 }, manifest);
    assert.equal(response.data.length, RECORDS_MAX_PAGE_LIMIT, "the clamp bounds the combined page");
    assert.equal(response.has_more, true, "60 of the 160 records remain");

    const clampWarnings = (response.meta?.warnings ?? []).filter(
      (w) => w.code === CANONICAL_WARNING_CODES.LIMIT_CLAMPED
    );
    assert.equal(clampWarnings.length, 1, "fan-in must deduplicate the limit_clamped warning");
    const [clampWarning] = clampWarnings;
    assert.ok(clampWarning, "expected exactly one clamp warning");
    assert.equal(clampWarning.param, "limit");
    assert.deepEqual(clampWarning.detail, {
      max_limit: RECORDS_MAX_PAGE_LIMIT,
      requested_limit: 500,
    });
  });
});
