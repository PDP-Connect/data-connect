// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The run-history writer, the record-column repair and the actor backfill are install-wide work: they
// take a SystemScope and refuse a person's scope, so a person's scope cannot reach them by mistake.

import assert from "node:assert/strict";
import test from "node:test";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { listPendingRecordDerivedRepairs } from "../server/record-derived-repair.ts";
import { runRunHistoryActorBackfillRound } from "../server/stores/run-history-actor-backfill.ts";
import { writeSqliteRunHistoryForSpineEvent } from "../server/stores/run-history-writer.ts";

const person = personScopeFromCheckedSubject("person_a", "owner_session");
const event = {
  actorType: "runtime",
  connectorId: "c",
  connectorInstanceId: "i",
  data: {},
  eventType: "run.started",
  occurredAt: "2026-12-08T00:00:00.000Z",
  runId: "r",
  status: "started",
};

test("run-history writer refuses a person scope", () => {
  assert.throws(() => writeSqliteRunHistoryForSpineEvent(person as never, event), TypeError);
});

test("record-column repair listing refuses a person scope", async () => {
  await assert.rejects(listPendingRecordDerivedRepairs(person as never), TypeError);
});

test("actor backfill refuses a person scope", async () => {
  await assert.rejects(Promise.resolve().then(() => runRunHistoryActorBackfillRound(person as never, { afterId: 0 })), TypeError);
});
