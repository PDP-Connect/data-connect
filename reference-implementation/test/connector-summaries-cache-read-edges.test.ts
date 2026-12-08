// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import {
  type ConnectorSummariesCacheEntry,
  connectorSummariesCacheKey,
  decideConnectorSummariesCacheRead,
} from "../server/ref-control.ts";
import { mintReadAuthority } from "./helpers/people/read-authority.ts";
const defaultOwnerScope = personScopeFromCheckedSubject("owner_local", "owner_session");

const person = (subject: string) => personScopeFromCheckedSubject(subject, "owner_session");

const scopes = {
  appA: await mintReadAuthority("app_approval", "owner_cache_a"),
  sessionA: await mintReadAuthority("person_session", "owner_cache_a"),
  sessionB: await mintReadAuthority("person_session", "owner_cache_b"),
};

// Mutation-killing complement for the connector-summaries in-flight-
// coalescing READ decision (`decideConnectorSummariesCacheRead`) and its
// cache KEY projection (`connectorSummariesCacheKey`). Both are pure
// read-model helpers: the read decision maps a cache entry → one of two
// actions (no time-relative fresh/stale value window — see design.md
// "Central consumer and cache boundary"; the central observation barrier
// inside `loadConnectorSummaryProjectionDeps` already reconciles on every
// read, so a resolved cached value can never legitimately be served); the
// key maps (controller, run-inclusion, owner) → a stable namespacing string.
//
// The key-matrix tests are unchanged from the pre-removal contract — the
// removal only touched the value-caching layer, not cache-key derivation.

function entry(overrides: Partial<ConnectorSummariesCacheEntry> = {}): ConnectorSummariesCacheEntry {
  return {
    generation: 1,
    ...overrides,
  };
}

// --------------------------------------------------------------------------
// decideConnectorSummariesCacheRead — pure in-flight coalescing
// --------------------------------------------------------------------------

test("no entry, or an entry with no in-flight promise, always computes", () => {
  assert.equal(decideConnectorSummariesCacheRead(undefined), "compute");
  assert.equal(decideConnectorSummariesCacheRead(entry()), "compute");
});

test("an entry with an in-flight promise is awaited, never recomputed", () => {
  const e = entry({ promise: Promise.resolve([]) });
  assert.equal(decideConnectorSummariesCacheRead(e), "await_refresh");
});

test("the decision never depends on elapsed time — there is no fresh/stale value window to expire", () => {
  // The old contract took a `now` timestamp and could return `return_fresh`/
  // `return_stale_refresh` for an entry with no in-flight promise, purely
  // from elapsed time. The new decision function takes ONLY the entry — an
  // entry with a value and no promise (a shape the type no longer even
  // allows to persist across a resolved compute; see
  // `refreshConnectorSummariesCache`, which deletes its entry on settle)
  // still computes, proving no time-relative state can make it return
  // anything but `compute` short of an active in-flight promise.
  assert.equal(decideConnectorSummariesCacheRead(entry({ generation: 999 })), "compute");
});

// --------------------------------------------------------------------------
// connectorSummariesCacheKey — the controller × run-depth × owner matrix
// --------------------------------------------------------------------------

test("cache key encodes controller presence and run-inclusion depth distinctly", () => {
  try {
    initDb(":memory:");

    // Controller presence flips the middle segment.
    const noController = connectorSummariesCacheKey(null, { scope: defaultOwnerScope, includeRunSummaries: true });
    const withController = connectorSummariesCacheKey({}, { scope: defaultOwnerScope, includeRunSummaries: true });
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(noController, /:no-controller:/);
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(withController, /:controller:/);
    assert.notEqual(noController, withController);

    // Run-depth segment: default/true → deep, false → shallow, singleton → singleton-active.
    // Owner scope follows it, so otherwise-identical reads cannot coalesce.
    const ownerA = "owner_cache_a";
    const ownerB = "owner_cache_b";
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(connectorSummariesCacheKey(null, { scope: person(ownerA), readAuthority: scopes.sessionA }), /:deep-runs:reader:person_session:owner_cache_a:owner:owner_cache_a:listed:owner_cache_a$/);
    assert.match(
      connectorSummariesCacheKey(null, { includeRunSummaries: true, scope: person(ownerA), readAuthority: scopes.sessionA }),
      // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
      /:deep-runs:reader:person_session:owner_cache_a:owner:owner_cache_a:listed:owner_cache_a$/
    );
    assert.match(
      connectorSummariesCacheKey(null, { includeRunSummaries: false, scope: person(ownerA), readAuthority: scopes.sessionA }),
      // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
      /:shallow-runs:reader:person_session:owner_cache_a:owner:owner_cache_a:listed:owner_cache_a$/
    );
    assert.match(
      connectorSummariesCacheKey(null, { includeRunSummaries: "singleton-active", scope: person(ownerA), readAuthority: scopes.sessionA }),
      // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
      /:singleton-active-runs:reader:person_session:owner_cache_a:owner:owner_cache_a:listed:owner_cache_a$/
    );
    assert.notEqual(
      connectorSummariesCacheKey(null, { includeRunSummaries: true, scope: person(ownerA), readAuthority: scopes.sessionA }),
      connectorSummariesCacheKey(null, { includeRunSummaries: true, scope: person(ownerB), readAuthority: scopes.sessionB }),
      "owner scope isolates otherwise-identical summary reads"
    );

    // The same data owner read by a different reader kind, or by a different
    // reader, is a different key: no entry is shared across readers.
    assert.notEqual(
      connectorSummariesCacheKey(null, { scope: person(ownerA), readAuthority: scopes.sessionA }),
      connectorSummariesCacheKey(null, { scope: person(ownerA), readAuthority: scopes.appA }),
      "reader kind is part of the key"
    );
    assert.notEqual(
      connectorSummariesCacheKey(null, { scope: person(ownerA), readAuthority: scopes.sessionA }),
      connectorSummariesCacheKey(null, { scope: person(ownerA), readAuthority: scopes.sessionB }),
      "reader identity is part of the key"
    );

    // The three run-depths under the same controller state are mutually distinct.
    const deep = connectorSummariesCacheKey(null, { includeRunSummaries: true, scope: person(ownerA), readAuthority: scopes.sessionA });
    const shallow = connectorSummariesCacheKey(null, { includeRunSummaries: false, scope: person(ownerA), readAuthority: scopes.sessionA });
    const singleton = connectorSummariesCacheKey(null, {
      includeRunSummaries: "singleton-active",
      scope: person(ownerA),
      readAuthority: scopes.sessionA,
    });
    assert.equal(new Set([deep, shallow, singleton]).size, 3, "all three run-depths yield distinct keys");
  } finally {
    closeDb();
  }
});

test("dynamic allocator cache keys are scoped by allocator identity, with legacy controllers isolated", () => {
  try {
    initDb(":memory:");
    const allocatorA = { getBrowserSurfaceRuntimeAllocatorScopeId: () => "neko-a" };
    const allocatorAShared = { getBrowserSurfaceRuntimeAllocatorScopeId: () => "neko-a" };
    const allocatorB = { getBrowserSurfaceRuntimeAllocatorScopeId: () => "neko-b" };
    const legacyOne = {};
    const legacyTwo = {};

    assert.equal(
      connectorSummariesCacheKey(allocatorA, { scope: defaultOwnerScope }),
      connectorSummariesCacheKey(allocatorAShared, { scope: defaultOwnerScope }),
      "the same declared allocator scope shares its single-flight"
    );
    assert.notEqual(connectorSummariesCacheKey(allocatorA, { scope: defaultOwnerScope }), connectorSummariesCacheKey(allocatorB, { scope: defaultOwnerScope }));
    assert.notEqual(
      connectorSummariesCacheKey(legacyOne, { scope: defaultOwnerScope }),
      connectorSummariesCacheKey(legacyTwo, { scope: defaultOwnerScope }),
      "undeclared scopes fail closed to controller-instance isolation"
    );
  } finally {
    closeDb();
  }
});

test("cache key uses the storage identity as its leading segment (sqlite here)", () => {
  try {
    initDb(":memory:");
    const key = connectorSummariesCacheKey(null, { scope: defaultOwnerScope });
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(key, /^sqlite:/, "storage backend identity leads the key");
    // Structure is <storage-identity>:<controller>:<run-depth>:reader:<kind>:<reader>:owner:<owner>:listed:<owner>.
    // The sqlite storage identity is itself `sqlite:<path>:<gen>`, so assert the shape by
    // its documented controller + run-depth SUFFIX rather than a raw segment
    // count (the identity contains its own colons).
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(key, /:no-controller:deep-runs:reader:none:listed:owner_local$/);
  } finally {
    closeDb();
  }
});
