// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A person's detail-gap counts and terminal-gap list cover connections that person owns, and connections with no
 * owner on file yet, and nothing of a connection another person owns. Both backends.
 */

import assert from "node:assert/strict";

import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { getDefaultConnectorDetailGapStore } from "../server/stores/connector-detail-gap-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import { addGapTestConnection, GAP_TEST_CONNECTOR as CONNECTOR } from "./helpers/people/gap-connections.ts";

type Person = ReturnType<typeof personScopeFromCheckedSubject>;

interface Store {
  countGapsByStatusByStreamForPerson(
    person: Person,
    connectorId: string,
    options: { status: string; connectorInstanceId?: string | null }
  ): Promise<Array<{ stream: string; count: number }>>;
  countGapsByStatusForPerson(
    person: Person,
    connectorId: string,
    options: { status: string; connectorInstanceId?: string | null }
  ): Promise<number>;
  latestPendingGapReasonsForPerson(
    person: Person,
    connectorId: string,
    options: { connectorInstanceId: string }
  ): Promise<Array<{ stream: string; reason: string }>>;
  listTerminalGapsForPerson(
    person: Person,
    connectorId: string,
    options?: { connectorInstanceId?: string | null }
  ): Promise<Array<{ connector_instance_id: string }>>;
  markGapQuarantined(
    gapId: string,
    expectedStatus: string,
    expectedAttemptCount: number,
    options?: Record<string, unknown>
  ): Promise<unknown>;
  upsertPendingGap(input: Record<string, unknown>): Promise<{ gap_id: string } | null>;
}

eachBackend("a person's gap counts and terminal list skip connections another person owns", async () => {
  const store = getDefaultConnectorDetailGapStore() as unknown as Store;
  const a = personScopeFromCheckedSubject("person_a", "owner_session");
  const b = personScopeFromCheckedSubject("person_b", "owner_session");
  const connections = [
    ["cin_a", "person_a"],
    ["cin_b", "person_b"],
    ["cin_unregistered", null],
  ] as const;
  for (const [id, owner] of connections) {
    if (owner) {
      await addGapTestConnection(id, owner);
    }
    // One pending gap on "messages" and one terminal gap on "photos" for every connection.
    await store.upsertPendingGap({
      connectorId: CONNECTOR,
      connectorInstanceId: id,
      reason: "rate_limited",
      recordKey: `pending-${id}`,
      stream: "messages",
    });
    const terminal = await store.upsertPendingGap({
      connectorId: CONNECTOR,
      connectorInstanceId: id,
      reason: "rate_limited",
      recordKey: `terminal-${id}`,
      stream: "photos",
    });
    assert.ok(terminal);
    await store.markGapQuarantined(terminal.gap_id, "pending", 0, { reason: "permanent" });
  }

  const count = (person: Person, status: string, connectorInstanceId?: string) =>
    store.countGapsByStatusForPerson(person, CONNECTOR, { connectorInstanceId: connectorInstanceId ?? null, status });
  const byStream = (person: Person, status: string, connectorInstanceId?: string) =>
    store.countGapsByStatusByStreamForPerson(person, CONNECTOR, {
      connectorInstanceId: connectorInstanceId ?? null,
      status,
    });
  const terminal = async (person: Person, connectorInstanceId?: string) =>
    (await store.listTerminalGapsForPerson(person, CONNECTOR, { connectorInstanceId: connectorInstanceId ?? null }))
      .map((gap) => gap.connector_instance_id)
      .sort();

  const reasons = (person: Person, connectorInstanceId: string) =>
    store.latestPendingGapReasonsForPerson(person, CONNECTOR, { connectorInstanceId });

  // Without a connection filter a person sees their own and the unregistered connection, not the other person's.
  assert.equal(await count(a, "pending"), 2);
  assert.equal(await count(b, "pending"), 2);
  assert.equal(await count(a, "terminal"), 2);
  assert.deepEqual(await byStream(a, "terminal"), [{ count: 2, stream: "photos" }]);
  assert.deepEqual(await terminal(a), ["cin_a", "cin_unregistered"]);
  assert.deepEqual(await terminal(b), ["cin_b", "cin_unregistered"]);

  // An exact connection another person owns reads as empty; the owner and an unregistered connection read as before.
  assert.equal(await count(a, "pending", "cin_a"), 1);
  assert.equal(await count(a, "pending", "cin_b"), 0);
  assert.equal(await count(b, "terminal", "cin_a"), 0);
  assert.equal(await count(a, "pending", "cin_unregistered"), 1);
  assert.deepEqual(await byStream(a, "terminal", "cin_b"), []);
  assert.deepEqual(await byStream(b, "terminal", "cin_b"), [{ count: 1, stream: "photos" }]);
  assert.deepEqual(await terminal(a, "cin_b"), []);
  assert.deepEqual(await terminal(b, "cin_b"), ["cin_b"]);
  assert.deepEqual(await reasons(a, "cin_a"), [{ reason: "rate_limited", stream: "messages" }]);
  assert.deepEqual(await reasons(a, "cin_b"), []);
  assert.deepEqual(await reasons(b, "cin_a"), []);
  assert.deepEqual(await reasons(a, "cin_unregistered"), [{ reason: "rate_limited", stream: "messages" }]);
});
