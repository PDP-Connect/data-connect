// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createBrowserProfilePurger } from "../server/browser-profile-purge.ts";
import { purgeExpiredPeople } from "../server/people-purge.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { startServer, sweepExpiredPeople } from "../server/index.ts";
import { manualImportSetDirectory } from "../server/stores/manual-import-set-store.ts";
import { createPeopleStore, PERSON_REMOVAL_RETENTION_SECONDS, sqlAll } from "../server/stores/people-store.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { B_PASSWORD, SIGN_IN_NAMES, type PeopleWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

let world: PeopleWorld;
const purgeBrowserProfile = createBrowserProfilePurger({
  env: { PDPP_BROWSER_PROFILE_ROOT: "/nonexistent-people-purge-test-profiles" },
});

before(async () => { world = await startPeopleWorld({ appManagedPassword: true }); });
after(async () => { await world?.close(); });

test("a person restored after selection keeps their connections", async () => {
  const { A, B } = world.people;
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - PERSON_REMOVAL_RETENTION_SECONDS;
  await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [cutoff - 1, A.subject]);
  await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [cutoff, B.subject]);
  const deleted: string[] = [];
  try {
    await purgeExpiredPeople({
      now,
      importBaseDir: join(tmpdir(), "unused-people-purge-uploads"),
      async deleteConnection(connection) {
        deleted.push(connection.ownerSubjectId);
        // Simulate a restore after the sweep selected its candidates.
        await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id = ? RETURNING subject_id", [B.subject]);
      },
    });
    assert.ok(deleted.includes(A.subject));
    assert.ok(!deleted.includes(B.subject));
    assert.equal((await sqlAll("SELECT connector_instance_id FROM connector_instances WHERE connector_instance_id = ?", [B.connectionId])).length, 1);
  } finally {
    await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id IN (?, ?) RETURNING subject_id", [A.subject, B.subject]);
  }
});

test("the maintenance sweep purges expired people and keeps the other person's markers", async (t) => {
  const { A, B } = world.people;
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - PERSON_REMOVAL_RETENTION_SECONDS;
  await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [cutoff + 1, B.subject]);
  const importBaseDir = await mkdtemp(join(tmpdir(), "people-purge-uploads-"));
  t.after(() => rm(importBaseDir, { recursive: true, force: true }));
  for (const person of [A, B]) {
    const file = join(importBaseDir, `upload-${person.id}.json`);
    await writeFile(file, person.recordKey);
    await sqlAll(
      `INSERT INTO manual_upload_artifacts(artifact_id, owner_subject_id, connector_id, connector_instance_id,
         file_name, staging_path, final_path, status, created_at, updated_at)
       VALUES(?, ?, ?, ?, 'upload.json', ?, ?, 'staged', '2000-01-01', '2000-01-01') RETURNING artifact_id`,
      [`artifact-${person.id}`, person.subject, person.connectorId, person.connectionId, `${file}.moved`, file],
    );
    // A finished upload set the connection still owns, with its files under the import folder.
    const setDirectory = manualImportSetDirectory(importBaseDir, `set-${person.id}`);
    await mkdir(setDirectory, { recursive: true });
    await writeFile(join(setDirectory, "upload.json"), person.recordKey);
    await sqlAll(
      `INSERT INTO manual_import_sets(set_id, owner_subject_id, connector_id, set_hash, connection_id, expires_at, released)
       VALUES(?, ?, ?, ?, ?, '2999-01-01', 1) RETURNING set_id`,
      [`set-${person.id}`, person.subject, person.connectorId, `hash-${person.id}`, person.connectionId],
    );
  }
  const sweep = () => sweepExpiredPeople({ importBaseDir, now, purgeBrowserProfile });
  async function hasRecord(person: typeof A) {
    const rows = await sqlAll<{ record_key: string }>(
      "SELECT record_key FROM records WHERE connector_instance_id = ? AND record_key = ?",
      [person.connectionId, person.recordKey],
    );
    return rows[0]?.record_key === person.recordKey;
  }
  await sweep();
  assert.equal(await hasRecord(B), true);
  const bPerson = await createPeopleStore().findBySubject(B.subject);
  assert.ok(bPerson);
  await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [cutoff, B.subject]);
  const restore = await fetch(new URL(`/owner/people/${bPerson.personId}/access`, world.asUrl), {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: A.sessionCookie },
    body: JSON.stringify({ action: "restore" }),
  });
  assert.equal(restore.status, 409);
  await sweep();
  await sweep();
  assert.equal(await hasRecord(B), false);
  assert.equal(await hasRecord(A), true);
  await assert.rejects(readFile(join(importBaseDir, "upload-B.json")), { code: "ENOENT" });
  assert.equal(await readFile(join(importBaseDir, "upload-A.json"), "utf8"), A.recordKey);
  await assert.rejects(
    readFile(join(manualImportSetDirectory(importBaseDir, "set-B"), "upload.json")),
    { code: "ENOENT" },
    "the removed person's upload set leaves the disk with their connection",
  );
  assert.equal(await readFile(join(manualImportSetDirectory(importBaseDir, "set-A"), "upload.json"), "utf8"), A.recordKey);
  const bConnection = await sqlAll("SELECT connector_instance_id FROM connector_instances WHERE connector_instance_id = ?", [B.connectionId]);
  assert.deepEqual(bConnection, []);
  assert.deepEqual(await sqlAll("SELECT device_id FROM device_exporters WHERE device_id = ?", [B.collector.deviceId]), []);
  assert.deepEqual(await sqlAll("SELECT grant_id FROM grants WHERE grant_id = ?", [B.app.grantId]), []);
  assert.deepEqual(await sqlAll("SELECT event_id FROM client_event_queue WHERE event_id = ?", [B.webhook.queuedEventId]), []);
  assert.equal((await createPeopleStore().findBySubject(B.subject))?.name, "");
  const response = await fetch(new URL("/owner/people", world.asUrl), { headers: { Cookie: A.sessionCookie } });
  assert.equal(response.status, 200);
  assert.doesNotMatch(await response.text(), new RegExp(bPerson.personId, "u"));
  await sqlAll("DELETE FROM manual_upload_artifacts WHERE artifact_id = ? RETURNING artifact_id", ["artifact-A"]);
  await sqlAll("DELETE FROM manual_import_sets WHERE set_id = ? RETURNING set_id", ["set-A"]);
});

test("the server restarts with the second admin after the original account is purged", async () => {
  const { A, B } = world.people;
  const replacement = await createPeopleStore().createPerson({
    isAdmin: true,
    name: "Replacement admin",
    signInName: SIGN_IN_NAMES.B,
    subjectId: "test_replacement_admin",
    verifier: await createOwnerPasswordVerifier(B_PASSWORD),
  });
  const bCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
  const original = await createPeopleStore().findBySubject(A.subject);
  assert.ok(original);
  const removed = await fetch(new URL(`/owner/people/${original.personId}/access`, world.asUrl), {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: bCookie },
    body: JSON.stringify({ action: "remove" }),
  });
  assert.equal(removed.status, 204);
  await sweepExpiredPeople({
    importBaseDir: join(tmpdir(), "unused-people-purge-uploads"),
    now: Math.floor(Date.now() / 1000) + PERSON_REMOVAL_RETENTION_SECONDS,
    purgeBrowserProfile,
  });
  await closeTestServer(world.server);
  const restarted = await startServer({
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    ...(configuredPostgresTestUrl ? { databaseUrl: configuredPostgresTestUrl } : {}),
    dbPath: world.dbPath,
    importBaseDir: world.server.importBaseDir,
    quiet: true,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
    storageBackend: world.backend,
  });
  try {
    const url = `http://localhost:${restarted.asPort}`;
    assert.equal((await fetch(`${url}/owner/session`, { headers: { Accept: "application/json" } })).status, 401);
    const session = await signInAs(url, SIGN_IN_NAMES.B, B_PASSWORD);
    const page = await fetch(`${url}/owner/people`, { headers: { Accept: "application/json", Cookie: session } });
    assert.equal(page.status, 200);
    const body = await page.json() as { people: { name: string; role: string }[] };
    assert.ok(body.people.some((person) => person.name === replacement.name && person.role === "admin"));
    assert.equal((await createPeopleStore().findBySubject(B.subject))?.name, "");
  } finally {
    await closeTestServer(restarted);
  }
});
