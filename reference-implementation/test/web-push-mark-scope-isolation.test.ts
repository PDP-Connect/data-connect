// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * markFailure and markSuccess must only write rows owned by the person whose scope
 * is passed. Calling markFailure with person B's scope and person A's subscription id
 * must not modify person A's row. Both backends.
 */

import assert from "node:assert/strict";

import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { createWebPushSubscriptionStore } from "../server/web-push-notifications.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const PERSON_A = "person_wp_isolation_a";
const PERSON_B = "person_wp_isolation_b";
const ENDPOINT_A = "https://push.example.invalid/wp-isolation/a";
const ENDPOINT_B = "https://push.example.invalid/wp-isolation/b";

const scopeA = personScopeFromCheckedSubject(PERSON_A, "owner_session");
const scopeB = personScopeFromCheckedSubject(PERSON_B, "owner_session");

eachBackend("markFailure with wrong-owner scope does not touch the other person's row", async () => {
  const store = createWebPushSubscriptionStore();

  const subA = await store.upsert(PERSON_A, { endpoint: ENDPOINT_A, keys: { auth: "auth-a", p256dh: "key-a" } });
  assert.ok(subA);
  assert.equal(subA.last_failure_at, null);

  // Person B calls markFailure passing A's id but B's scope — must be a no-op for A's row.
  await store.markFailure(scopeB, subA.id, "cross-person attempt");

  const [rowA] = await store.list(PERSON_A, { activeOnly: false });
  assert.ok(rowA, "person A's subscription must still exist");
  assert.equal(rowA.last_failure_at, null, "person A's row must not be modified by person B's scope");
  assert.equal(rowA.last_failure_reason, null);

  // Person A calling markFailure with their own scope must still work.
  await store.markFailure(scopeA, subA.id, "real failure");
  const [rowAAfter] = await store.list(PERSON_A, { activeOnly: false });
  assert.ok(rowAAfter);
  assert.ok(rowAAfter.last_failure_at, "person A's row must be updated when scope matches");
  assert.equal(rowAAfter.last_failure_reason, "real failure");
});

eachBackend("markSuccess with wrong-owner scope does not touch the other person's row", async () => {
  const store = createWebPushSubscriptionStore();

  const subA = await store.upsert(PERSON_A, { endpoint: ENDPOINT_A, keys: { auth: "auth-a2", p256dh: "key-a2" } });
  assert.ok(subA);

  // Seed a failure on A so we can tell if markSuccess silently clears it.
  await store.markFailure(scopeA, subA.id, "seeded failure");
  const [seeded] = await store.list(PERSON_A, { activeOnly: false });
  assert.ok(seeded?.last_failure_reason, "pre-condition: failure is recorded");

  // Person B calling markSuccess on A's id must be a no-op.
  await store.markSuccess(scopeB, subA.id);

  const [rowAAfter] = await store.list(PERSON_A, { activeOnly: false });
  assert.ok(rowAAfter);
  assert.equal(rowAAfter.last_success_at, null, "person A's row must not be updated by person B's scope");
  assert.equal(rowAAfter.last_failure_reason, "seeded failure", "person A's failure reason must be unchanged");

  // Person A calling markSuccess with their own scope must still work.
  await store.markSuccess(scopeA, subA.id);
  const [rowASuccess] = await store.list(PERSON_A, { activeOnly: false });
  assert.ok(rowASuccess);
  assert.ok(rowASuccess.last_success_at, "person A's row must be updated when scope matches");
  assert.equal(rowASuccess.last_failure_reason, null, "failure reason must be cleared on success");
});

eachBackend("markFailure two-person: each person's row is independently updated by their own scope", async () => {
  const store = createWebPushSubscriptionStore();

  const subA = await store.upsert(PERSON_A, { endpoint: ENDPOINT_A, keys: { auth: "auth-a3", p256dh: "key-a3" } });
  const subB = await store.upsert(PERSON_B, { endpoint: ENDPOINT_B, keys: { auth: "auth-b3", p256dh: "key-b3" } });
  assert.ok(subA);
  assert.ok(subB);

  await store.markFailure(scopeA, subA.id, "failure for A");

  const [rowA] = await store.list(PERSON_A, { activeOnly: false });
  const [rowB] = await store.list(PERSON_B, { activeOnly: false });
  assert.equal(rowA?.last_failure_reason, "failure for A");
  assert.equal(rowB?.last_failure_at, null, "person B's row must be untouched by person A's markFailure");

  await store.markFailure(scopeB, subB.id, "failure for B");

  const [rowBAfter] = await store.list(PERSON_B, { activeOnly: false });
  const [rowAAfter] = await store.list(PERSON_A, { activeOnly: false });
  assert.equal(rowBAfter?.last_failure_reason, "failure for B");
  assert.equal(rowAAfter?.last_failure_reason, "failure for A", "person A's row must be unchanged after B's markFailure");
});
