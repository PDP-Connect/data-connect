// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  type AccessKeyQuery,
  lockGrantKeys,
  lockPackageKeys,
  lockPersonAccessExclusive,
} from "../server/access-keys.ts";

function observation() {
  const calls: { sql: string; params: unknown[] }[] = [];
  const query: AccessKeyQuery = async (sql, params) => {
    calls.push({ sql, params });
    if (params.length !== 2) return [];
    const ids = params[0] as string[];
    return ids.map((_, index) => ({ k: String(index + 1) }));
  };
  return { calls, query };
}

test("access writers acquire person, package and grant requests in that order", async () => {
  const { calls, query } = observation();
  await lockPackageKeys(query, "fixture-owner", ["fixture-package", "fixture-package"]);
  await lockGrantKeys(query, ["fixture-grant-one", "fixture-grant-two", "fixture-grant-one"]);

  assert.deepEqual(calls.map(({ params }) => params), [
    [["fixture-owner"], "access:subject:"], ["1"],
    [["fixture-package"], "access:package:"], ["1"],
    [["fixture-grant-one", "fixture-grant-two"], "access:grant:"], ["1"], ["2"],
  ]);
  assert.match(calls[1]!.sql, /pg_advisory_xact_lock_shared/u);
  assert.match(calls[3]!.sql, /pg_advisory_xact_lock\(/u);
  assert.match(calls[5]!.sql, /pg_advisory_xact_lock\(/u);
  assert.match(calls[6]!.sql, /pg_advisory_xact_lock\(/u);
});

test("person-wide ending uses the same person namespace exclusively", async () => {
  const { calls, query } = observation();
  await lockPersonAccessExclusive(query, "fixture-owner");
  await lockGrantKeys(query, []);
  assert.deepEqual(calls.map(({ params }) => params), [[["fixture-owner"], "access:subject:"], ["1"]]);
  assert.match(calls[1]!.sql, /pg_advisory_xact_lock\(/u);
});
