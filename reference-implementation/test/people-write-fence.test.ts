// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { registerCompletenessCheck } from "./helpers/people/known-red.ts";
import { after, before, test } from "node:test";
import {
  __setAdmissionPreCheckPhaseHookForTest,
  getSyncState,
  putSyncState,
} from "../server/records.ts";
import { createPeopleStore, sqlAll } from "../server/stores/people-store.ts";
import { createRecordRejectionStore } from "../server/stores/record-rejection-store.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";

let world: PeopleWorld;
before(async () => { world = await startPeopleWorld(); });
after(async () => { await world?.close(); });

test("a record admitted before removal cannot commit after removal", async () => {
  const { A, B } = world.people;
  const person = await createPeopleStore().findBySubject(B.subject);
  assert.ok(person);
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  __setAdmissionPreCheckPhaseHookForTest(async (_point: string, context: Record<string, unknown>) => {
    if (context.connectorInstanceId !== B.connectionId) return;
    markEntered();
    await released;
  });
  const marker = "too-late-for-b";
  const query = new URLSearchParams({ connector_id: B.connectorId, connector_instance_id: B.connectionId });
  const ingest = fetch(`${world.rsUrl}/v1/ingest/messages?${query}`, {
    headers: { Authorization: `Bearer ${B.ownerToken}`, "Content-Type": "application/x-ndjson" },
    method: "POST",
    body: `${JSON.stringify({ emitted_at: "2026-04-01T00:00:00Z", key: marker, data: { id: marker, subject: marker, received_at: "2026-04-01T00:00:00Z", thread_id: marker } })}\n`,
  });
  try {
    await Promise.race([entered, ingest.then(() => { throw new Error("ingest did not reach admission"); })]);
    const removed = await fetch(`${world.asUrl}/owner/people/${person.personId}/access`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: A.sessionCookie },
      body: JSON.stringify({ action: "remove" }),
    });
    assert.equal(removed.status, 204);
    release();
    const response = await ingest;
    assert.equal(response.status, 503, await response.text());
    assert.deepEqual(await sqlAll("SELECT record_key FROM records WHERE connector_instance_id = ? AND record_key = ?", [B.connectionId, marker]), []);
    const existing = await sqlAll<{ record_key: string }>(
      "SELECT record_key FROM records WHERE connector_instance_id = ? AND record_key = ?",
      [A.connectionId, A.recordKey],
    );
    assert.equal(existing[0]?.record_key, A.recordKey);
  } finally {
    release();
    __setAdmissionPreCheckPhaseHookForTest(null);
    await ingest;
  }
});

test("a collector checkpoint cannot persist after the person's access ends", async () => {
  const { A, B } = world.people;
  async function target(person: typeof A) {
    const connectorInstanceId = person.collector.connectorInstanceId;
    const [row] = await sqlAll<{ connector_id: string }>(
      "SELECT connector_id FROM connector_state WHERE connector_instance_id = ? AND stream = 'messages'",
      [connectorInstanceId],
    );
    assert.ok(row, person.id);
    return { connector_id: row.connector_id, connector_instance_id: connectorInstanceId };
  }
  const b = await target(B);
  assert.deepEqual((await getSyncState(b)).state.messages, { cursor: "outbox-b" });
  await assert.rejects(
    putSyncState(b, { messages: { cursor: "too-late-for-b" } }),
    { code: "connector_instance_not_writable" },
  );
  assert.deepEqual((await getSyncState(b)).state.messages, { cursor: "outbox-b" });
  const a = await target(A);
  await putSyncState(a, { messages: { cursor: "a-still-collects" } });
  assert.deepEqual((await getSyncState(a)).state.messages, { cursor: "a-still-collects" });
});

test("the rejection store cannot write for a removed person", async () => {
  const { B } = world.people;
  await assert.rejects(createRecordRejectionStore().insertOrReplay({
    connectorId: B.connectorId,
    connectorInstanceId: B.connectionId,
    inputIndex: 0,
    scope: personScopeFromCheckedSubject(B.subject, "owner_session"),
    rawLine: "invalid record after removal",
    reasonCode: "invalid_record_identity",
    stream: "messages",
  }), { code: "connector_instance_not_writable" });
  assert.deepEqual(await sqlAll(
    "SELECT receipt_id FROM record_rejections WHERE connector_instance_id = ?",
    [B.connectionId],
  ), []);
});

test("first-invite preserves unrelated writes and rechecks ownership on SQLite", async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, PDPP_STORAGE_BACKEND: "sqlite" };
  delete env.PDPP_TEST_POSTGRES_URL;
  delete env.PDPP_DATABASE_URL;
  delete env.DATABASE_URL;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./helpers/people/sqlite-fence-probe.ts", import.meta.url))], { env });
  assert.deepEqual(JSON.parse(stdout.trim()), [{ value: "failed" }, { value: "passed" }, { value: "successful" }], "an unrelated write was rolled back");
});

registerCompletenessCheck("people-write-fence.test.ts");
