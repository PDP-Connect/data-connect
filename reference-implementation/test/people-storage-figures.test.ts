// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The space figures People and Storage show, on two people sharing one server (SQLite, or PostgreSQL
// when the runner names one). The admin gets each person's total and the server's total, nothing
// finer; a member gets neither. Per-source sizes stay each person's own (people-access-replay.test.ts).
// The server's total is what is stored, each stored thing once; it is not the people's sizes added.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { issueOwnerToken } from "../server/auth.ts";
import { __setSqlitePrepareObserverForTest, getDb } from "../server/db.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { getPostgresPool, isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import {
  applyRetainedSizeBlobDelta,
  getPersonalRetainedSize,
  rebuildRetainedSize,
  reconcilePersonalRetainedSize,
} from "../server/retained-size-read-model.ts";
import { createPeopleInvite, createPeopleStore, forPostgres, redeemPeopleInvite } from "../server/stores/people-store.ts";
import type { PeopleWorld } from "./helpers/people/world.ts";
import { startPeopleWorld } from "./helpers/people/world.ts";

// The member test runs first: pausing B (below) ends B's sessions.
let world: PeopleWorld;
const people = createPeopleStore();

before(async () => {
  world = await startPeopleWorld();
});
after(async () => {
  await world?.close();
});

interface Listed {
  name: string;
  signInName: string | null;
  state: string;
  storageBytes: number | null;
  storageMeasuredAt?: string | null;
}
interface Listing {
  people: Listed[];
  serverStorageBytes?: number | null;
  serverMeasuredAt?: string | null;
  countedWithoutPerson?: boolean;
  uncountedWithoutSource?: boolean;
}

function get(route: string, cookie: string) {
  return fetch(new URL(route, world.asUrl), {
    redirect: "manual",
    headers: { Accept: "application/json", Cookie: cookie },
  });
}
async function listing(cookie: string, view = ""): Promise<{ raw: string; body: Listing }> {
  const response = await get(`/owner/people${view}`, cookie);
  assert.equal(response.status, 200);
  const raw = await response.text();
  return { raw, body: JSON.parse(raw) as Listing };
}
const FIGURE_FIELDS = /storageBytes|storageMeasuredAt|serverStorageBytes|serverMeasuredAt|countedWithoutPerson|uncountedWithoutSource/u;

function assertMeasurementDate(value: unknown, field: string): void {
  assert.ok(value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value), `${field} must be an ISO timestamp or null: ${String(value)}`);
}

function deleteSource(person: { subject: string }, connectorInstanceId: string) {
  return issueOwnerToken(person.subject, { clientId: "pdpp_cli" }).then((token) =>
    fetch(`${world.rsUrl}/v1/owner/connections/${connectorInstanceId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    })
  );
}

function uploadAs(person: { subject: string; connectorId: string }, connectorInstanceId: string, key: string, bytes: Buffer) {
  return issueOwnerToken(person.subject, { clientId: "pdpp_cli" }).then((token) =>
    fetch(
      `${world.rsUrl}/v1/blobs?${new URLSearchParams({
        connector_id: person.connectorId,
        connector_instance_id: connectorInstanceId,
        record_key: key,
        stream: "attachments",
      })}`,
      { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" }, body: bytes }
    )
  );
}

/** What a person's own Storage page says they store. */
function ownStorage(person: { subject: string }) {
  return getPersonalRetainedSize(personScopeFromCheckedSubject(person.subject, "owner_session"));
}

/** Adds a data source for a person, holding nothing. */
function addSource(person: { connectorId: string; subject: string }, connectorInstanceId: string) {
  const now = new Date().toISOString();
  return createRequestConnectorInstanceStore().upsert({
    connectorId: person.connectorId,
    connectorInstanceId,
    createdAt: now,
    displayName: connectorInstanceId,
    ownerSubjectId: person.subject,
    sourceBinding: { kind: "test_account", label: `${connectorInstanceId}@example.invalid` },
    sourceBindingKey: `${connectorInstanceId}@example.invalid`,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
}
// People are found by sign-in name: the roster words a default name for display ("Admin" shows as "Account").
const entryOf = (body: Listing, signInName: string | null) => body.people.find((entry) => entry.signInName === signInName);
const bytesOf = (body: Listing, signInName: string | null) => entryOf(body, signInName)?.storageBytes;

// These match the two existing storage statements, whether they go through the pool or one client.
function isPeopleFiguresSql(sql: string): boolean {
  return sql.includes("SELECT ci.owner_subject_id AS subject_id") && sql.includes("AS measured_bytes");
}

function isServerFiguresSql(sql: string): boolean {
  return sql.includes("AS counted_without_person") && sql.includes("AS uncounted_without_source");
}

test("admin People and server figures share a snapshot across a recount", async (t) => {
  const { A } = world.people;
  await rebuildRetainedSize();
  if (!isPostgresStorageBackend()) {
    // SQLite runs this route's reads synchronously. Observe both first prepares inside a read transaction;
    // use the first admin listing of the world so these statements have not been cached yet.
    const reads: Array<[string, boolean]> = [];
    __setSqlitePrepareObserverForTest((sql) => {
      if (isPeopleFiguresSql(sql)) reads.push(["people", getDb().inTransaction]);
      if (isServerFiguresSql(sql)) reads.push(["server", getDb().inTransaction]);
    });
    try {
      await listing(A.sessionCookie);
      assert.deepEqual(reads, [["people", true], ["server", true]]);
    } finally {
      __setSqlitePrepareObserverForTest(null);
    }
    return;
  }

  const source = "cin_storage_snapshot_fixture";
  const actor = await people.findBySubject(A.subject);
  assert.ok(actor);
  await addSource(A, source);
  try {
    const before = (await listing(A.sessionCookie)).body;
    const pool = getPostgresPool();
    let peopleRead: (read: boolean) => void = () => undefined;
    const readCommittedRows = new Promise<boolean>((resolve) => { peopleRead = resolve; });
    const events: string[] = [];
    const recounted = readCommittedRows.then(async (read) => {
      if (!read) return;
      assert.equal((await ingestRecord({ connectorId: A.connectorId, connectorInstanceId: source }, {
        stream: "items", key: "recounted", data: { id: "recounted" }, emitted_at: "2026-05-20T12:00:00.000Z",
      })).accepted, true);
      await rebuildRetainedSize();
      events.push("recount committed");
    });

    // Gate both old pool reads and new transaction client reads. The writer runs after the first
    // statement has returned its old rows, but before the server statement is sent to the database.
    const watch = (query: (...args: never[]) => unknown) => (...args: unknown[]) => {
      const [sql] = args;
      const run = () => Reflect.apply(query, undefined, args);
      if (typeof sql !== "string") return run();
      if (isPeopleFiguresSql(sql)) {
        return Promise.resolve(run()).then((rows) => {
          events.push("people read");
          peopleRead(true);
          return rows;
        });
      }
      if (isServerFiguresSql(sql)) {
        return recounted.then(() => {
          events.push("server read");
          return run();
        });
      }
      return run();
    };
    const connect = pool.connect.bind(pool);
    t.mock.method(pool, "query", watch(pool.query.bind(pool)));
    t.mock.method(pool, "connect", (...args: unknown[]) => {
      // The pool's own queries acquire a callback-based connection.
      if (args.length > 0) return Reflect.apply(connect, undefined, args);
      return connect().then((client) => {
        const query = watch(client.query.bind(client));
        return new Proxy(client, {
          get: (target, key) => key === "query" ? query : Reflect.get(target, key, target),
        });
      });
    });
    let during: Listing;
    try {
      during = (await listing(A.sessionCookie)).body;
    } finally {
      t.mock.restoreAll();
      peopleRead(false);
      await recounted;
    }
    assert.deepEqual(events, ["people read", "recount committed", "server read"]);
    const after = (await listing(A.sessionCookie)).body;
    assert.ok(Number(bytesOf(after, actor.signInName)) > Number(bytesOf(before, actor.signInName)));
    assert.ok(Number(after.serverStorageBytes) > Number(before.serverStorageBytes));
    assert.equal(bytesOf(during, actor.signInName), bytesOf(before, actor.signInName));
    assert.equal(during.serverStorageBytes, before.serverStorageBytes);
  } finally {
    assert.equal((await deleteSource(A, source)).status, 200);
    await rebuildRetainedSize();
  }
});

test("a member gets no one's total and no server total", async () => {
  const { A, B } = world.people;
  const unknown = await get("/owner/people-no-such-route", B.sessionCookie);
  const unknownText = await unknown.text();
  const views = ["", "?view=management"];
  const denied = await Promise.all(
    views.map(async (view) => {
      const response = await get(`/owner/people${view}`, B.sessionCookie);
      return { view, status: response.status, text: await response.text() };
    })
  );
  for (const { view, status, text } of denied) {
    assert.equal(status, unknown.status, view);
    assert.equal(text.replace(`/owner/people${view}`, "/owner/people-no-such-route"), unknownText, view);
    assert.doesNotMatch(text, FIGURE_FIELDS);
  }
  // The admin still gets the figures, so the refusal above is about who asks.
  assert.ok("serverStorageBytes" in (await listing(A.sessionCookie)).body);
});

async function storageFixtureSql(sql: string, ...args: Array<string | number | Buffer>): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(forPostgres(sql), args);
  } else {
    getDb().prepare(sql).run(...args);
  }
}

test("Storage distinguishes counted data without a person and uncounted records without a source", async () => {
  const { A, B } = world.people;
  // Use a real source with a legacy owner absent from People and a still-retained record without a source.
  // Both stores allow these rows from old installs/imports; neither row needs request credentials of its own.
  const legacySource = "cin_storage_unowned_fixture";
  const absentSource = "zz_storage_missing_source_fixture";
  const read = async (counted: boolean, uncounted: boolean) => {
    const { body, raw } = await listing(A.sessionCookie, "?view=management");
    assert.equal(body.countedWithoutPerson, counted);
    assert.equal(body.uncountedWithoutSource, uncounted);
    assert.ok(!raw.includes(legacySource) && !raw.includes(absentSource), "only the two booleans are disclosed");
    return body;
  };
  await rebuildRetainedSize();
  const neither = await read(false, false);
  await addSource({ connectorId: A.connectorId, subject: "storage-fixture-without-person" }, legacySource);
  try {
    assert.equal((await read(false, false)).serverStorageBytes, neither.serverStorageBytes, "an empty legacy source adds no data");
    assert.equal((await ingestRecord({ connectorId: A.connectorId, connectorInstanceId: legacySource }, {
      stream: "items", key: "stored", data: { id: "stored" }, emitted_at: "2026-05-20T12:00:00.000Z",
    })).accepted, true);
    assert.equal((await read(false, false)).serverStorageBytes, null, "don't say there is data in a total that is still unknown");
    await rebuildRetainedSize();
    const onlyA = await read(true, false);
    assert.ok(Number(onlyA.serverStorageBytes) > Number(neither.serverStorageBytes));

    const pg = isPostgresStorageBackend();
    await storageFixtureSql(
      `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at${pg ? ", primary_key_text" : ""})
       VALUES (?, ?, 'items', 'unbound', ?, '2026-05-20T12:00:00.000Z'${pg ? ", 'unbound'" : ""})`,
      A.connectorId, absentSource, '{"id":"unbound"}'
    );
    assert.equal((await read(true, true)).serverStorageBytes, onlyA.serverStorageBytes, "the missing source cannot add to the total");
    const member = await get("/owner/people?view=management", B.sessionCookie);
    assert.equal(member.status, 404);
    assert.doesNotMatch(await member.text(), FIGURE_FIELDS);

    await storageFixtureSql("UPDATE connector_instances SET owner_subject_id = ? WHERE connector_instance_id = ?", A.subject, legacySource);
    assert.equal((await read(false, true)).serverStorageBytes, onlyA.serverStorageBytes, "joining the People roster changes attribution, not the total");
  } finally {
    try {
      await storageFixtureSql("DELETE FROM records WHERE connector_instance_id = ?", absentSource);
    } finally {
      await storageFixtureSql("UPDATE connector_instances SET owner_subject_id = ? WHERE connector_instance_id = ?", A.subject, legacySource);
      assert.equal((await deleteSource(A, legacySource)).status, 200);
    }
  }
  assert.equal((await read(false, false)).serverStorageBytes, neither.serverStorageBytes, "the shared test world retains neither fixture");
});

test("Storage does not call a shared blob unowned while a person has it in their size", async () => {
  const { A, B } = world.people;
  const b = await people.findBySubject(B.subject);
  assert.ok(b);
  const source = "cin_storage_unrostered_blob_fixture";
  const data = Buffer.from("synthetic shared storage fixture");
  const hash = createHash("sha256").update(data).digest("hex");
  const blob = `blob_sha256_${hash}`;
  const read = async () => (await listing(A.sessionCookie, "?view=management")).body;
  await rebuildRetainedSize();
  const before = await read();
  assert.ok(typeof before.serverStorageBytes === "number");
  assert.equal(before.countedWithoutPerson, false);
  const bBefore = bytesOf(before, b.signInName);
  assert.ok(typeof bBefore === "number");
  await addSource({ connectorId: A.connectorId, subject: "storage-blob-fixture-without-person" }, source);
  try {
    // The unrostered source physically stored the blob; B's source includes it through a binding.
    await storageFixtureSql(
      `INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256, data)
       VALUES (?, ?, ?, 'attachments', 'legacy', 'text/plain', ?, ?, ?)`,
      blob, A.connectorId, source, data.byteLength, hash, data
    );
    await storageFixtureSql(
      `INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key)
       VALUES (?, ?, ?, 'attachments', 'storage-blob-fixture')`,
      blob, B.connectorId, B.connectionId
    );
    await rebuildRetainedSize();
    const shared = await read();
    assert.equal(shared.serverStorageBytes, before.serverStorageBytes + data.byteLength);
    assert.equal(bytesOf(shared, b.signInName), bBefore + data.byteLength);
    assert.equal(shared.countedWithoutPerson, false, "the shared blob already appears in B's size");
    assert.equal(shared.uncountedWithoutSource, false);

    await storageFixtureSql("DELETE FROM blob_bindings WHERE blob_id = ?", blob);
    await rebuildRetainedSize();
    const unbound = await read();
    assert.equal(unbound.serverStorageBytes, shared.serverStorageBytes, "the retained blob is still stored");
    assert.equal(bytesOf(unbound, b.signInName), bBefore);
    assert.equal(unbound.countedWithoutPerson, true, "no person now has those bytes in their size");
    assert.equal(unbound.uncountedWithoutSource, false);
  } finally {
    try {
      await storageFixtureSql("DELETE FROM blob_bindings WHERE blob_id = ?", blob);
      await storageFixtureSql("DELETE FROM blobs WHERE blob_id = ?", blob);
    } finally {
      await storageFixtureSql("UPDATE connector_instances SET owner_subject_id = ? WHERE connector_instance_id = ?", A.subject, source);
      assert.equal((await deleteSource(A, source)).status, 200);
      await rebuildRetainedSize();
    }
  }
  const after = await read();
  assert.equal(after.serverStorageBytes, before.serverStorageBytes, "the shared test world retains none of this fixture");
  assert.equal(bytesOf(after, b.signInName), bBefore);
  assert.equal(after.countedWithoutPerson, false);
  assert.equal(after.uncountedWithoutSource, false);
});

test("an admin gets each person's total and the server's total, and nothing finer", async () => {
  const { A, B } = world.people;
  const [a, b] = await Promise.all([people.findBySubject(A.subject), people.findBySubject(B.subject)]);
  assert.ok(a && b);
  // A third person who has not connected anything yet.
  const invite = await createPeopleInvite(A.subject, "Cam Empty");
  assert.ok(invite);
  const joined = await redeemPeopleInvite({
    token: invite.token,
    name: "Cam Empty",
    signInName: "cam-empty",
    verifier: await createOwnerPasswordVerifier("people storage figures password"),
    recoveryCodeHash: "synthetic-recovery-hash",
  });
  assert.equal(joined.kind, "joined");

  // B's new source holds something that was never measured: no size for B and no server total, not 0.
  // A person with no data source stores nothing: 0.
  await addSource(B, "cin_people_b_cold");
  await applyRetainedSizeBlobDelta({
    blobBytesDelta: 5,
    connectorId: B.connectorId,
    connectorInstanceId: "cin_people_b_cold",
    stream: "attachments",
  });
  const cold = (await listing(A.sessionCookie)).body;
  assert.equal(typeof bytesOf(cold, a.signInName), "number", "A's sources were all measured");
  assert.equal(bytesOf(cold, b.signInName), null);
  assert.equal(bytesOf(cold, "cam-empty"), 0, "nothing to measure is a known 0, not never measured");
  assert.equal(cold.serverStorageBytes, null, "no server total while anyone's size was never measured");

  await rebuildRetainedSize();
  const { raw, body } = await listing(A.sessionCookie);
  assert.deepEqual(Object.keys(body).sort(), ["countedWithoutPerson", "invites", "people", "serverMeasuredAt", "serverStorageBytes", "uncountedWithoutSource"]);
  assertMeasurementDate(body.serverMeasuredAt, "serverMeasuredAt");
  assertMeasurementDate(entryOf(body, a.signInName)?.storageMeasuredAt, "A.storageMeasuredAt");
  assertMeasurementDate(entryOf(body, b.signInName)?.storageMeasuredAt, "B.storageMeasuredAt");
  assert.equal(entryOf(body, "cam-empty")?.storageMeasuredAt, undefined, "nothing was measured for the empty account");
  const aBytes = bytesOf(body, a.signInName);
  const bBytes = bytesOf(body, b.signInName);
  assert.ok(typeof aBytes === "number" && aBytes > 0);
  assert.ok(typeof bBytes === "number" && bBytes > 0);
  assert.equal(bytesOf(body, "cam-empty"), 0);
  // What is stored, once: the sum of what each owner's own Storage page says they store.
  const [ownA, ownB] = await Promise.all([ownStorage(A), ownStorage(B)]);
  assert.equal(body.serverStorageBytes, ownA.total_retained_bytes + ownB.total_retained_bytes);
  for (const person of [A, B]) {
    for (const marker of [person.connectionId, person.connectorId, person.recordKey, "attachments"]) {
      assert.ok(!raw.includes(marker), `no per-source detail: ${marker}`);
    }
  }

  // The People list (management view) and Storage (plain view) read the same figures.
  const managed = (await listing(A.sessionCookie, "?view=management")).body;
  assert.equal(managed.serverStorageBytes, body.serverStorageBytes);
  for (const entry of body.people) {
    assert.equal(bytesOf(managed, entry.signInName), entry.storageBytes, entry.name);
  }

  // B adds a data source that holds nothing yet: a known 0, so B's size and the server total stay, with no pass.
  await addSource(B, "cin_people_b_empty");
  const withEmpty = (await listing(A.sessionCookie)).body;
  assert.equal(bytesOf(withEmpty, b.signInName), bBytes, "an empty new source keeps the person's size");
  assert.equal(withEmpty.serverStorageBytes, body.serverStorageBytes, "and the server total");

  // A recount pending after B binds more: B's size stays at the last full measurement.
  await applyRetainedSizeBlobDelta({
    blobBytesDelta: 731,
    connectorId: B.connectorId,
    connectorInstanceId: B.connectionId,
    stream: "attachments",
  });
  const pending = (await listing(A.sessionCookie)).body;
  assert.equal(bytesOf(pending, b.signInName), bBytes);

  // A paused person's data is still stored: their figure and the total stay.
  const pause = await fetch(new URL(`/owner/people/${b.personId}/access`, world.asUrl), {
    method: "POST",
    redirect: "manual",
    headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: A.sessionCookie },
    body: JSON.stringify({ action: "pause" }),
  });
  assert.equal(pause.status, 204);
  try {
    const paused = (await listing(A.sessionCookie)).body;
    assert.equal(entryOf(paused, b.signInName)?.state, "paused");
    assert.equal(bytesOf(paused, b.signInName), bBytes);
    assert.equal(paused.serverStorageBytes, body.serverStorageBytes);
  } finally {
    const restore = await fetch(new URL(`/owner/people/${b.personId}/access`, world.asUrl), {
      method: "POST",
      redirect: "manual",
      headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: A.sessionCookie },
      body: JSON.stringify({ action: "restore" }),
    });
    assert.equal(restore.status, 204);
  }
});

test("one stored thing that two people's sources bind counts for each of them, and once in the server total", async () => {
  const { A, B } = world.people;
  const [a, b] = await Promise.all([people.findBySubject(A.subject), people.findBySubject(B.subject)]);
  assert.ok(a && b);
  await rebuildRetainedSize();
  const earlier = (await listing(A.sessionCookie)).body;

  // B's source stores the exact bytes A's source stored: content-addressed, so it binds A's blob, not a copy.
  const shared = Buffer.from("secret bytes of a");
  const upload = await fetch(
    `${world.rsUrl}/v1/blobs?${new URLSearchParams({
      connector_id: B.connectorId,
      connector_instance_id: B.connectionId,
      record_key: "attach_b_shared",
      stream: "attachments",
    })}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await issueOwnerToken(B.subject, { clientId: "pdpp_cli" })}`,
        "Content-Type": "text/plain",
      },
      body: shared,
    }
  );
  assert.equal(upload.status, 200);
  assert.equal(((await upload.json()) as { blob_id: string }).blob_id, A.blobId, "one stored thing, two sources");
  await rebuildRetainedSize();
  const later = (await listing(A.sessionCookie)).body;

  assert.equal(bytesOf(later, a.signInName), bytesOf(earlier, a.signInName), "A's size is unchanged");
  assert.equal(bytesOf(later, b.signInName), Number(bytesOf(earlier, b.signInName)) + shared.byteLength, "B's size counts it");
  assert.equal(later.serverStorageBytes, earlier.serverStorageBytes, "the server total counts it once");
  assert.ok(Number(bytesOf(later, a.signInName)) + Number(bytesOf(later, b.signInName)) > Number(later.serverStorageBytes));
});

test("deleting the source that first stored a shared file leaves it counted once, for the person who still keeps it", async () => {
  // Runs after the test above: A's source stored the file and B's source binds it too.
  const { A, B } = world.people;
  const shared = Buffer.byteLength("secret bytes of a");
  const reconcile = () =>
    Promise.all(
      [A, B].map((person) =>
        reconcilePersonalRetainedSize(personScopeFromCheckedSubject(person.subject, "owner_session"))
      )
    );
  await reconcile();
  const [ownA, ownB] = await Promise.all([ownStorage(A), ownStorage(B)]);
  const earlier = (await listing(A.sessionCookie)).body;

  const deleted = await fetch(`${world.rsUrl}/v1/owner/connections/${A.connectionId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${await issueOwnerToken(A.subject, { clientId: "pdpp_cli" })}` },
  });
  assert.equal(deleted.status, 200);

  // At once, and again after each person's automatic pass: the file is still stored, so it stays in the total
  // once and now counts as what B's source keeps.
  for (const moment of ["after the delete", "after the pass"]) {
    if (moment === "after the pass") {
      await reconcile();
    }
    const later = (await listing(A.sessionCookie)).body;
    assert.equal(
      later.serverStorageBytes,
      Number(earlier.serverStorageBytes) - ownA.total_retained_bytes + shared,
      `${moment}: the total loses A's own data but keeps the shared file`
    );
    assert.equal(
      (await ownStorage(B)).total_retained_bytes,
      ownB.total_retained_bytes + shared,
      `${moment}: B's own Storage page now counts the file B keeps`
    );
  }
});

test("when the last source that uses a file is deleted, the total drops by the file only if the server reclaims it", async () => {
  // Runs after the tests above. B's main source stores a file and B's empty source binds it too; then the main
  // source stops using it (a stream reset does that; here its binding row is removed). Deleting the empty source
  // drops the file's last binding: both stores reclaim the file and take it off the source that stored it.
  const { A, B } = world.people;
  // Arrange this source here even if the earlier roster assertion did not finish.
  await addSource(B, "cin_people_b_empty");
  const lonely = Buffer.from("kept only by the second source");
  assert.equal((await uploadAs(B, B.connectionId, "attach_b_lonely", lonely)).status, 200);
  assert.equal((await uploadAs(B, "cin_people_b_empty", "attach_b_lonely_2", lonely)).status, 200);
  const unbind = "DELETE FROM blob_bindings WHERE connector_instance_id = ? AND record_key = 'attach_b_lonely'";
  if (isPostgresStorageBackend()) {
    await postgresQuery(unbind.replace("?", "$1"), [B.connectionId]);
  } else {
    getDb().prepare(unbind).run(B.connectionId);
  }
  const reconcileB = () => reconcilePersonalRetainedSize(personScopeFromCheckedSubject(B.subject, "owner_session"));
  await reconcileB();
  const earlier = Number((await listing(A.sessionCookie)).body.serverStorageBytes);
  const ownB = (await ownStorage(B)).total_retained_bytes;

  assert.equal((await deleteSource(B, "cin_people_b_empty")).status, 200);
  const reclaimed = lonely.byteLength;
  for (const moment of ["after the delete", "after the pass"]) {
    if (moment === "after the pass") {
      await reconcileB();
    }
    const later = (await listing(A.sessionCookie)).body;
    assert.equal(later.serverStorageBytes, earlier - reclaimed, `${moment}: the total follows what is stored`);
    assert.equal((await ownStorage(B)).total_retained_bytes, ownB - reclaimed, moment);
  }
});

test("a server whose last data source is deleted says 0 B, not that it is working the size out", async () => {
  const { A, B } = world.people;
  for (const [person, id] of [
    [A, A.upload.connectionId],
    [B, B.connectionId],
    [B, B.upload.connectionId],
    [B, "cin_people_b_cold"],
    [A, A.collector.connectorInstanceId],
    [B, B.collector.connectorInstanceId],
  ] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: one delete at a time, as a person would.
    assert.equal((await deleteSource(person, id)).status, 200, id);
  }
  const body = (await listing(A.sessionCookie)).body;
  assert.equal(body.serverStorageBytes, 0);
  for (const entry of body.people) {
    assert.equal(entry.storageBytes, 0, entry.name);
  }
});
