// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import {
  __buildPostgresFilterClauseForTest,
  __buildPostgresGrantVisibilityForTest,
} from "../server/postgres-records.ts";
import { recordEventDayRange } from "../server/record-event-day.ts";
import { compileRequestFilters, passesRequestFilters } from "../server/record-filters.ts";

const RE_AMOUNT_GTE = /\(record_json->>'amount'\)::numeric >= \$1::numeric/;
const RE_AMOUNT_LTE = /\(record_json->>'amount'\)::numeric <= \$2::numeric/;
const RE_DATE_GTE = / >= \(CASE WHEN regexp_replace\(btrim\(\$1::text/;
const RE_DATE_LTE = / <= \(CASE WHEN regexp_replace\(btrim\(\$2::text/;
const RE_BARE_DATE_CAST = /::date/;
const RE_GRANT_TIME_FIELD = /record_json->>'occurred_at'/;
const RE_GRANT_TIME_PARSE_GUARD = /pg_input_is_valid/;
const RE_GRANT_TIME_SINCE = />= \$1::numeric/;
const RE_GRANT_TIME_UNTIL = /< \$2::numeric/;
const RE_HYPHENATED_GRANT_TIME_FIELD = /record_json->>'event-time'/;
const RE_UNSUPPORTED_OP = /Unsupported range operator 'between'/;

const transactionsStream = {
  name: "transactions",
  query: {
    range_filters: {
      amount: ["gte", "lte"],
      date: ["gte", "lte"],
    },
  },
  schema: {
    properties: {
      amount: { type: "integer" },
      date: { format: "date", type: "string" },
      description: { type: "string" },
      id: { type: "string" },
    },
    type: "object",
  },
};

const ownerGrant = { name: "transactions" };

test("Postgres records SQL casts declared amount ranges numerically, not as text", () => {
  const { clause, params } = __buildPostgresFilterClauseForTest(
    { amount: { gte: "0", lte: "-50000" } },
    ownerGrant,
    transactionsStream
  );

  assert.match(clause, RE_AMOUNT_GTE);
  assert.match(clause, RE_AMOUNT_LTE);
  assert.deepEqual(params, ["0", "-50000"]);
});

test("Postgres visibility SQL supports a hyphenated frozen grant field", () => {
  const { whereParts } = __buildPostgresGrantVisibilityForTest({
    name: "transactions",
    time_constraint: { field: "event-time", since: "2026-01-01T00:00:00Z" },
  });

  assert.match(whereParts.join(" AND "), RE_HYPHENATED_GRANT_TIME_FIELD);
});

test("Postgres records SQL reads declared date ranges through the session-independent instant reader", () => {
  const { clause, params } = __buildPostgresFilterClauseForTest(
    { date: { gte: "2026-05-01", lte: "2026-05-05" } },
    ownerGrant,
    transactionsStream
  );

  assert.match(clause, RE_DATE_GTE);
  assert.match(clause, RE_DATE_LTE);
  // A bare ::date cast would raise on one malformed stored value and read an offset bound as its calendar day.
  assert.doesNotMatch(clause, RE_BARE_DATE_CAST);
  assert.deepEqual(params, ["2026-05-01", "2026-05-05"]);
  assert.ok(clause.includes("~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'"), "stored date values must be full-date only");
  assert.throws(() => __buildPostgresFilterClauseForTest({ date: { gte: "2026-02-30" } }, ownerGrant, transactionsStream));
});

test("Postgres records SQL builder rejects unsupported range operators before SQL generation", () => {
  assert.throws(
    () => __buildPostgresFilterClauseForTest({ amount: { between: "0..10" } }, ownerGrant, transactionsStream),
    RE_UNSUPPORTED_OP
  );
});

test("written days conservatively cover both date filter readers", () => {
  const stream = {
    schema: { properties: { observed: { type: "string", format: "date-time", x_pdpp_role: "event-time" } } },
    query: { range_filters: { observed: ["gte", "lt"] } },
  };
  const since = "2037-03-15T00:00:00Z";
  const until = "2037-03-16T00:00:00Z";
  const input = { observed: { gte: since, lt: until } };
  const app: Parameters<typeof compileRequestFilters>[1] = {
    fields: ["observed"],
    filter_fields: { observed: { type: "date-time", range: ["gte", "lt"] } },
  };
  const values = [
    "2037-03-14T23:00:00.123456789-23:59",
    "2037-03-16T20:00:00+23:59",
    "2037-03-15",
    "\t 2037-03-14 22:01-03\r",
    "2037-03-15T12:00:00.00001Z",
  ];
  for (const grant of [{}, app]) {
    const compiled = compileRequestFilters(input, grant, stream);
    const range = recordEventDayRange(stream, compiled);
    assert.deepEqual(range, { field: "observed", from: "2037-03-14", before: "2037-03-18" });
    const matches = values.filter((observed) => passesRequestFilters({ observed }, compiled));
    assert.equal(matches.length, grant === app ? 3 : 5);
    for (const value of matches) {
      const day = value.trim().slice(0, 10);
      assert.ok(day >= "2037-03-14" && day < "2037-03-18", value);
    }
  }
  const unmarked = { ...stream, schema: { properties: { observed: { type: "string", format: "date-time" } } } };
  assert.equal(recordEventDayRange(unmarked, compileRequestFilters(input, app, unmarked)), null);
});

test("Postgres visibility SQL uses the frozen grant field with half-open bounds and parseability guard", () => {
  const { params, whereParts } = __buildPostgresGrantVisibilityForTest({
    name: "transactions",
    time_constraint: {
      field: "occurred_at",
      since: "2026-01-01T00:00:00Z",
      until: "2026-02-01T00:00:00Z",
    },
  });
  const clause = whereParts.join(" AND ");

  assert.match(clause, RE_GRANT_TIME_FIELD);
  assert.match(clause, RE_GRANT_TIME_PARSE_GUARD);
  assert.match(clause, RE_GRANT_TIME_SINCE);
  assert.match(clause, RE_GRANT_TIME_UNTIL);
  assert.deepEqual(params, ["1767225600000000", "1769904000000000"].map((ms) => String(BigInt(ms) / 1000n * 1001n)));
});
