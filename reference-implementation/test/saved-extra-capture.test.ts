// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A source that signs in through the browser can also declare an optional extra to save: a bundle of values that is no
 * sign-in. The server says so, stores the whole bundle for a source still being set up and for a working one, and
 * refuses any value it would otherwise drop.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { emitSpineEvent } from "../lib/spine.ts";
import { noteSavedKey } from "../runtime/refused-saved-key.ts";
import { buildControllerStaticSecretRunEnvResolver, startServer } from "../server/index.ts";
import { CONNECTION_UPLOAD_CHUNK_BYTES, createConnectionFileUploads } from "../server/connection-file-uploads.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import { createPostgresConnectorInstanceCredentialStore, createSqliteConnectorInstanceCredentialStore } from "../server/stores/connector-instance-credential-store.ts";
import { createPostgresConnectorInstanceStore, createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { CREDENTIAL_ENCRYPTION_KEY_ENV } from "../server/stores/credential-encryption.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { manifestOf } from "./helpers/installed-sources.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const NOW = "2026-12-28T12:00:00.000Z";
const EXTRA = "saved-extra-stand-in";
const SIGN_IN = "saved-sign-in-stand-in";
const FILE_ONLY = "plain-file-stand-in";
const FOLDER = "/invented/backups";

type Json = Record<string, unknown>;

async function json(url: string, body?: Json): Promise<{ body: Json; status: number }> {
  const response = await fetch(url, body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" }, method: "POST" } : {});
  const text = await response.text();
  return { body: text ? (JSON.parse(text) as Json) : {}, status: response.status };
}

function field(name: string, secret: boolean, required: boolean) {
  return { env: [`STAND_IN_${name.toUpperCase()}`], label: name, name, required, secret, type: secret ? "password" : "text" };
}

function manifest(id: string, kind: string, fields: ReturnType<typeof field>[]) {
  const base = manifestOf(id, "none", false, true);
  return {
    ...base,
    ...(kind === "secret_bundle" && {
      runtime_requirements: { bindings: {
        ...base.runtime_requirements.bindings,
        backup: { kind: "filesystem", required: false, constraints: { inputs: [{ access: "read", env_var: "STAND_IN_FOLDER", kind: "dir" }] } },
      } },
    }),
    setup: {
      credential_capture: { description: "Invented values.", fields, kind, label: "Optional invented backup", required: false, submit_label: "Keep it" },
      ...(kind === "secret_bundle" && {
        modality: "static_secret",
        manual_or_upload: { accepted_file_names: ["backup.db"], import_dir_env_var: "STAND_IN_FOLDER", label: "Backup file" },
      }),
    },
  };
}

function fileOnlyManifest() {
  return {
    ...manifestOf(FILE_ONLY, "none", false, true),
    setup: {
      modality: "static_secret",
      credential_capture: { fields: [{ ...field("folder", true, true), type: "text" }], kind: "secret_bundle", label: "Import snapshot", required: false },
      manual_or_upload: { accepted_file_extensions: [".snapshot"], import_dir_env_var: "STAND_IN_FOLDER", label: "Snapshot file" },
    },
  };
}

async function extraIsSaved(backend: { databaseUrl?: string }, autoResume = false): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-saved-extra-"));
  const previousKey = process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
  process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = "synthetic-key-for-this-test-only";
  const server = await startServer({
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
    staticSecretAutoResume: autoResume,
    ...(backend.databaseUrl ? { databaseUrl: backend.databaseUrl, storageBackend: "postgres" as const } : { dbPath: join(dir, "pdpp.sqlite") }),
  });
  try {
    const asUrl = `http://localhost:${server.asPort}`;
    for (const entry of [
      manifest(EXTRA, "secret_bundle", [field("folder", false, true), field("key", true, true)]),
      manifest(SIGN_IN, "username_password", [field("account", false, false), field("password", true, false)]),
    ]) {
      const registered = await json(`${asUrl}/connectors`, entry);
      assert.equal(registered.status, 201, JSON.stringify(registered.body));
    }
    const instances = backend.databaseUrl ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
    const keys = backend.databaseUrl ? createPostgresConnectorInstanceCredentialStore() : createSqliteConnectorInstanceCredentialStore();
    const source = async (connectorId: string, name: string, kind: string, status: "active" | "draft" | "paused"): Promise<string> => {
      const id = `cin_${name}`;
      await instances.upsert({
        connectorId, connectorInstanceId: id, createdAt: NOW, displayName: name, ownerSubjectId: "owner_local",
        sourceBinding: { kind }, sourceBindingKey: name, sourceKind: "account", status, updatedAt: NOW,
      });
      return id;
    };
    const save = (id: string, kind: string, secret: Json, setupFields: Json) =>
      json(`${asUrl}/_ref/connections/${id}/static-secret-credential`, { credential_kind: kind, secret: JSON.stringify(secret), setup_fields: setupFields });
    const code = (answer: { body: Json }) => (answer.body.error as Json | undefined)?.code;
    const present = async (id: string) => ((await json(`${asUrl}/_ref/connections/${id}/setup-status`)).body.credential as Json).present;
    const setup = async (connectorId: string) => (await json(`${asUrl}/_ref/connectors/${connectorId}/static-secret-setup`)).body;

    const extraSetup = await setup(EXTRA);
    assert.equal((extraSetup.credential_capture as Json).sign_in, false);
    assert.deepEqual(extraSetup.file_upload, {
      accepted_file_extensions: [], accepted_file_names: ["backup.db"], acquisition_methods: [], directory_field: "folder", folder_selection: true,
      help_text: null, label: "Backup file", max_file_bytes: null,
    });
    const signInSetup = await setup(SIGN_IN);
    assert.equal((signInSetup.credential_capture as Json).sign_in, true);
    assert.equal(signInSetup.file_upload, undefined);

    const values = { folder: FOLDER, key: "synthetic-key" };
    // An extra is no sign-in: saving one neither wakes a paused source nor starts a sync. A sign-in does wake it.
    const paused = await source(EXTRA, "paused", "browser_collector", "paused");
    const kept = await save(paused, "secret_bundle", values, { folder: FOLDER });
    assert.equal(kept.status, 201, JSON.stringify(kept.body));
    assert.equal((await instances.get(paused))?.status, "paused");
    assert.equal(kept.body.resumed_from_paused, undefined);
    assert.equal(kept.body.auto_resume, null);
    if (autoResume) return;
    const asleep = await source(SIGN_IN, "sign-in-paused", "browser_collector", "paused");
    const woken = await save(asleep, "username_password", { password: "synthetic" }, {});
    assert.equal(woken.body.resumed_from_paused, true, JSON.stringify(woken.body));

    // A source signed in at the service keeps that sign-in where an extra would go.
    const account = await source(EXTRA, "account", "provider_auth_account", "active");
    const refused = await save(account, "secret_bundle", values, {});
    assert.equal(code(refused), "static_secret_setup_not_saved", JSON.stringify(refused.body));
    assert.equal(await keys.getMetadata(account), null);
    for (const [name, kind, status] of [["draft", "browser_enrollment_shell", "draft"], ["active", "browser_collector", "active"]] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: one source after another
      const id = await source(EXTRA, name, kind, status);
      assert.equal(await present(id), false, `${name}: nothing saved yet`);
      const dropped = await save(id, "secret_bundle", values, { folder: "/invented/elsewhere" });
      assert.equal(code(dropped), "static_secret_setup_not_saved", JSON.stringify(dropped.body));
      assert.equal(await keys.getMetadata(id), null, `${name}: a refusal writes nothing`);
      const saved = await save(id, "secret_bundle", values, { folder: FOLDER });
      assert.equal(saved.status, 201, JSON.stringify(saved.body));
      assert.equal(await present(id), true, `${name}: the extra reads as saved`);
      assert.deepEqual((await instances.get(id))?.sourceBinding, { kind }, `${name}: the binding is left alone`);
    }

    // A username and password keeps its values apart, so a browser source would lose the one that is not secret.
    const draft = await source(SIGN_IN, "sign-in-draft", "browser_enrollment_shell", "draft");
    const passwordOnly = await save(draft, "username_password", { password: "synthetic" }, {});
    assert.equal(passwordOnly.status, 201, JSON.stringify(passwordOnly.body));
    const working = await source(SIGN_IN, "sign-in-active", "browser_collector", "active");
    const named = await save(working, "username_password", { account: "invented", password: "synthetic" }, { account: "invented" });
    assert.equal(code(named), "static_secret_setup_not_saved", JSON.stringify(named.body));
  } finally {
    await closeTestServer(server);
    if (previousKey === undefined) delete process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
    else process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = previousKey;
    rmSync(dir, { force: true, recursive: true });
  }
}

test("a sync that is refused marks a saved sign-in, never an extra", async () => {
  for (const [kind, marked] of [["secret_bundle", 0], ["username_password", 1]] as const) {
    let marks = 0;
    const store = {
      getMetadata: () => Promise.resolve({ fingerprint: "saved" }),
      markRejected: () => {
        marks += 1;
        return Promise.resolve(null);
      },
    } as unknown as Parameters<typeof noteSavedKey>[0];
    // biome-ignore lint/performance/noAwaitInLoops: one kind after another
    const markKeyIfRefused = await noteSavedKey(store, "cin_stand_in", manifest(EXTRA, kind, [field("key", true, true)]) as unknown as Parameters<typeof noteSavedKey>[2], () => undefined);
    await markKeyIfRefused({ env: { STAND_IN_KEY: "synthetic" }, result: { connector_error: { code: "credential_rejected" } } });
    assert.equal(marks, marked, kind);
  }
});

async function fileUploadStory(t: import("node:test").TestContext, databaseUrl?: string) {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-source-files-"));
  const previousKey = process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
  process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = "fixture-encryption-material";
  const server = await startServer({ asPort: 0, rsPort: 0, dbPath: join(dir, "pdpp.sqlite"), autoEnrollEligibleSchedules: false, ownerAuthPassword: "", quiet: true,
    ...(databaseUrl ? { databaseUrl, storageBackend: "postgres" } : {}),
  });
  t.after(async () => {
    await closeTestServer(server);
    if (previousKey === undefined) delete process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
    else process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = previousKey;
    rmSync(dir, { force: true, recursive: true });
  });
  const base = `http://localhost:${server.asPort}`;
  const instances = databaseUrl ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
  const entries = [
    manifest(EXTRA, "secret_bundle", [field("folder", false, true), field("phrase", true, true), field("credential", true, true)]),
    fileOnlyManifest(),
  ];
  for (const entry of entries) assert.equal((await json(`${base}/connectors`, entry)).status, 201);
  const draft = await json(`${base}/_ref/connectors/${EXTRA}/draft-connection`, { setup_fields: {} });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  assert.equal((await json(`${base}/_ref/connections/${draft.body.connection_id}/file-upload`)).body.status, "draft");
  async function pauseSource(connectorId: string, id: string, owner = "owner_local") {
    await instances.upsert({
      connectorId, connectorInstanceId: id, createdAt: NOW, displayName: id, ownerSubjectId: owner,
      sourceBinding: { kind: "browser_collector" }, sourceBindingKey: id, sourceKind: "account", status: "paused", updatedAt: NOW,
    });
  }
  await pauseSource(EXTRA, "cin_folder_import");
  await pauseSource(FILE_ONLY, "cin_snapshot_import");
  const folder = `${base}/_ref/connections/cin_folder_import/file-upload`;
  const plain = `${base}/_ref/connections/cin_snapshot_import/file-upload`;
  const started = await json(folder, { files: [{ path: "backup.db", size: 4 }, { path: "Assets/example.data", size: 2 }] });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const id = started.body.id as string;
  async function chunk(prefix: string, uploadId: string, index: number, offset: number, bytes: string) {
    return fetch(`${prefix}/${uploadId}/chunk?index=${index}&offset=${offset}`, {
      method: "POST", headers: { "content-type": "application/vnd.pdpp.manual-upload" }, body: bytes,
    });
  }
  const fields = { phrase: "first-fixture-value", credential: "second-fixture-value" };
  assert.equal((await json(`${folder}/${id}/submit`, { fields })).status, 409);
  assert.equal((await chunk(plain, id, 0, 0, "ab")).status, 404);
  assert.equal((await chunk(folder, id, 0, 0, "ab")).status, 200);
  assert.equal((await chunk(folder, id, 0, 0, "ab")).status, 409);
  assert.equal(((await json(`${folder}/${id}`)).body.files as Json[])[0]?.offset, 2);
  assert.equal((await chunk(folder, id, 0, 2, "cd")).status, 200);
  assert.equal((await chunk(folder, id, 1, 0, "ef")).status, 200);
  assert.equal((await json(`${folder}/${id}/submit`, { fields: { phrase: fields.phrase } })).status, 400);
  const saved = await json(`${folder}/${id}/submit`, { fields });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.status, "paused");
  assert.equal((saved.body.upload as Json).state, "ready");
  assert.ok(!JSON.stringify(saved.body).includes(fields.phrase));
  const otherSetup = await json(`${base}/_ref/connectors/${FILE_ONLY}/static-secret-setup`);
  assert.equal((otherSetup.body.file_upload as Json).folder_selection, false);
  assert.equal((await json(plain, { files: [{ path: "backup.db", size: 1 }] })).status, 400);
  assert.equal((await json(plain, { files: [{ path: "local.snapshot", size: 1 }, { path: "Assets/a", size: 1 }] })).status, 400);
  const snapshot = await json(plain, { files: [{ path: "local.snapshot", size: 1 }] });
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.body));
  const snapshotId = snapshot.body.id as string;
  assert.equal((await chunk(plain, snapshotId, 0, 0, "x")).status, 200);
  assert.equal((await json(`${plain}/${snapshotId}/submit`, { fields: {} })).status, 200);
  const restoreUploads = createConnectionFileUploads(join(dir, "imports"));
  const runEnv = buildControllerStaticSecretRunEnvResolver(restoreUploads);
  const source = { connectorId: EXTRA, connectorInstanceId: "cin_folder_import", ownerSubjectId: "owner_local" };
  async function recordRead(runId: string, outcome: "opened" | "wrong_key", connection = source.connectorInstanceId) {
    const event = {
      actor_id: EXTRA, actor_type: "runtime", object_id: runId, object_type: "run", run_id: runId,
      scenario_id: "default", source_id: EXTRA, source_kind: "connector", subject_id: "owner_local",
      trace_id: "trc_source_file_read",
    };
    await emitSpineEvent({ ...event, event_type: "run.connector_diagnostics_recorded", status: "recorded",
      data: { connector_instance_id: connection, lines: [`[${EXTRA}-diagnostic] file_import_${outcome} {}`] } });
    await emitSpineEvent({ ...event, event_type: "run.completed", status: "succeeded", data: { connector_instance_id: connection } });
  }
  const candidate = await runEnv({ ...source, runId: "run_first_read" });
  assert.equal(candidate?.STAND_IN_PHRASE, fields.phrase);
  assert.equal(candidate?.STAND_IN_CREDENTIAL, fields.credential);
  assert.equal(readFileSync(join(candidate?.STAND_IN_FOLDER ?? "", "backup.db"), "utf8"), "abcd");
  assert.equal(readFileSync(join(candidate?.STAND_IN_FOLDER ?? "", "Assets/example.data"), "utf8"), "ef");
  assert.equal(await runEnv(source), null, "the unverified candidate is unused by ordinary runs");
  await recordRead("run_first_read", "opened");
  assert.equal((await json(`${folder}/${id}`)).body.state, "opened");
  assert.equal((await runEnv(source))?.STAND_IN_FOLDER, candidate?.STAND_IN_FOLDER);

  const replacement = await json(folder, { files: [{ path: "backup.db", size: 1 }] });
  const newerId = replacement.body.id as string;
  assert.equal((await chunk(folder, newerId, 0, 0, "z")).status, 200);
  assert.equal((await json(`${folder}/${newerId}/submit`, { fields: { ...fields, phrase: "wrong-fixture-value" } })).status, 200);
  assert.equal((await runEnv({ ...source, runId: "run_wrong_value" }))?.STAND_IN_PHRASE, "wrong-fixture-value");
  await recordRead("run_wrong_value", "opened", "cin_snapshot_import");
  assert.equal((await json(`${folder}/${newerId}`)).body.state, "ready", "another source cannot acknowledge this import");
  await recordRead("run_wrong_value", "wrong_key");
  assert.equal((await json(`${folder}/${newerId}`)).body.state, "wrong_key");
  assert.equal((await runEnv(source))?.STAND_IN_FOLDER, candidate?.STAND_IN_FOLDER, "an unreadable replacement leaves the older files usable");
  assert.equal((await json(`${folder}/${newerId}/submit`, { fields })).status, 200);
  assert.equal((await runEnv({ ...source, runId: "run_corrected_value" }))?.STAND_IN_PHRASE, fields.phrase);
}

test("an owner resumes a set and retries a stored file (SQLite)", async (t) => fileUploadStory(t));

test("an owner resumes a set and retries a stored file (PostgreSQL)", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async (t) => {
  await withTemporaryPostgresDatabase({
    closeConnections: closePostgresStorage,
    connectionString: configuredPostgresTestUrl as string,
    databaseName: `dc_source_files_${randomUUID().replaceAll("-", "")}`,
  }, async (databaseUrl) => {
    // Close listeners before the temporary database helper drops the database.
    await t.test("owner file upload", async (nested) => fileUploadStory(nested, databaseUrl));
  });
});

test("file sets resume after interruption, reject a foreign owner, and expire without publishing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-transfer-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  let now = 1;
  const uploads = createConnectionFileUploads(dir, { now: () => now });
  const source = { connectionId: "cin_transfer", connectorId: "document-sample", ownerSubjectId: "person_a" };
  const filePath = "record.export";
  const largeSize = 8 * CONNECTION_UPLOAD_CHUNK_BYTES;
  const set = await uploads.begin(source, [{ path: filePath, size: largeSize }, { path: "Extras/note.txt", size: 1 }]);
  async function* interrupted() {
    yield Buffer.from("incomplete data");
    throw new Error("connection was interrupted");
  }
  await assert.rejects(uploads.append(source, set.id, 0, 0, interrupted()), /interrupted/);
  const reopened = createConnectionFileUploads(dir, { now: () => now });
  assert.equal((await reopened.status(source, set.id)).files[0]?.offset, 0);
  const other = { ...source, ownerSubjectId: "person_b" };
  await assert.rejects(reopened.status(other, set.id), { code: "upload_not_found" });
  await assert.rejects(reopened.append(other, set.id, 0, 0, interrupted()), { code: "upload_not_found" });
  await assert.rejects(reopened.complete(other, set.id), { code: "upload_not_found" });
  await assert.rejects(reopened.begin(source, [{ path: "../outside", size: 1 }]), { code: "upload_files_invalid" });
  const block = Buffer.alloc(1024 * 1024, 5);
  async function* blocks() {
    for (let index = 0; index < CONNECTION_UPLOAD_CHUNK_BYTES / block.byteLength; index++) yield block;
  }
  for (let offset = 0; offset < largeSize; offset += CONNECTION_UPLOAD_CHUNK_BYTES) {
    const update = await reopened.append(source, set.id, 0, offset, blocks());
    assert.equal(update.files[0]?.offset, offset + CONNECTION_UPLOAD_CHUNK_BYTES);
  }
  await assert.rejects(reopened.complete(source, set.id), { code: "upload_incomplete" });
  assert.equal(await reopened.bundleForRun(source, "run_unfinished"), null);
  now += 2 * 24 * 60 * 60 * 1000;
  await reopened.sweep(async () => true);
  await assert.rejects(reopened.status(source, set.id), { code: "upload_not_found" });
});

test("saving an extra on a paused source starts nothing", async () => {
  await extraIsSaved({}, true);
});

test("an optional extra is saved for a browser source, set up or not (SQLite)", async () => {
  await extraIsSaved({});
});

test("an optional extra is saved for a browser source, set up or not (PostgreSQL)", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withTemporaryPostgresDatabase({
    closeConnections: closePostgresStorage,
    connectionString: configuredPostgresTestUrl as string,
    databaseName: `dc_saved_extra_${randomUUID().replaceAll("-", "")}`,
  }, async (databaseUrl) => {
    await extraIsSaved({ databaseUrl });
  });
});
