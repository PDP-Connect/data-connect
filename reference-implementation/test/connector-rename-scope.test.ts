// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Scope guard tests for connector-id-rename-migration.ts.
 *
 * Both migration entry points are install-wide (D2): they rename connector ids
 * across every person's rows and must refuse a PersonScope.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  migrateRenamedConnectorIdsSqlite,
} from "../server/connector-id-rename-migration.ts";
import { systemScope, personScopeFromCheckedSubject } from "../server/person-scope.ts";

/** Minimal SqliteLike stub with no stored rows (migration returns NO_RENAME). */
function emptyDb(): import("../server/connector-id-rename-migration.ts").SqliteLike {
  const noop = { all: () => [], get: () => undefined, run: () => ({ changes: 0 }) };
  return {
    exec: () => undefined,
    prepare: () => noop,
    transaction: (fn) => {
      const wrapped = () => fn();
      wrapped.immediate = fn;
      return wrapped;
    },
  };
}

test("migrateRenamedConnectorIdsSqlite refuses a PersonScope", () => {
  const person = personScopeFromCheckedSubject("user-1", "owner_session");
  assert.throws(
    () => migrateRenamedConnectorIdsSqlite(person as never, emptyDb()),
    /install-wide scope is required/,
  );
});

test("migrateRenamedConnectorIdsSqlite accepts a SystemScope and returns no-op for empty db", () => {
  const system = systemScope("connector id rename migration test");
  const result = migrateRenamedConnectorIdsSqlite(system, emptyDb());
  assert.equal(result.changedRows, 0);
});
