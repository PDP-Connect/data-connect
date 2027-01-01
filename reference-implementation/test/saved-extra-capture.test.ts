// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A source that signs in through the browser can also declare an optional extra to save: a bundle of values that is no
 * sign-in. The server says so, stores the whole bundle for a source still being set up and for a working one, and
 * refuses any value it would otherwise drop.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { promisify } from "node:util";
import { crc32, deflateRawSync } from "node:zlib";
import { emitSpineEvent, getCurrentBootEpoch, getRunTerminalEvent, listSpineEventsPage, setCurrentBootEpoch } from "../lib/spine.ts";
import { noteSavedKey } from "../runtime/refused-saved-key.ts";
import { issueOwnerToken, registerConnector } from "../server/auth.ts";
import { buildControllerStaticSecretRunEnvResolver, connectionUploads, startServer } from "../server/index.ts";
import { CONNECTION_UPLOAD_CHUNK_BYTES, type ConnectionUploadOutcome, createConnectionFileUploads } from "../server/connection-file-uploads.ts";
import type { FolderFile } from "../server/connection-upload-folder.ts";
import { unpackConnectionUploadZip } from "../server/connection-upload-zip.ts";
import { CONNECTION_UPLOAD_INLINE_DIGEST_BYTES, manualUploadMaxBytes } from "../server/manual-upload-limits.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { getSyncState } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import { createPostgresConnectorInstanceCredentialStore, createSqliteConnectorInstanceCredentialStore } from "../server/stores/connector-instance-credential-store.ts";
import { createPostgresConnectorInstanceStore, createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { CREDENTIAL_ENCRYPTION_KEY_ENV } from "../server/stores/credential-encryption.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { signInAs } from "./helpers/people/world.ts";
import { deferred } from "./helpers/scheduler-stop-harness.ts";
import { manifestOf, until } from "./helpers/installed-sources.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const NOW = "2026-12-28T12:00:00.000Z";
const EXTRA = "saved-extra-stand-in";
const SIGN_IN = "saved-sign-in-stand-in";
const FILE_ONLY = "plain-file-stand-in";
const FOLDER = "/invented/backups";

// Each fixture contains one ZIP member. The two rejected samples declare a link and a traversal.
const ZIP_WITH_FILE = Buffer.from("UEsDBBQAAAAAAAAAIQBlDT9NBQAAAAUAAAASAAAARXh0cmFzL2V4YW1wbGUudHh0ZXh0cmFQSwECFAMUAAAAAAAAACEAZQ0/TQUAAAAFAAAAEgAAAAAAAAAAAAAAgIEAAAAARXh0cmFzL2V4YW1wbGUudHh0UEsFBgAAAAABAAEAQAAAADUAAAAAAA==", "base64");
const ZIP_WITH_LINK = Buffer.from("UEsDBBQAAAAAAAAAIQBASv+xDQAAAA0AAAALAAAARXh0cmFzL2xpbmsuLi8uLi9vdXRzaWRlUEsBAhQDFAAAAAAAAAAhAEBK/7ENAAAADQAAAAsAAAAAAAAAAAAAAP+hAAAAAEV4dHJhcy9saW5rUEsFBgAAAAABAAEAOQAAADYAAAAAAA==", "base64");
const ZIP_WITH_TRAVERSAL = Buffer.from("UEsDBBQAAAAAAAAAIQBuA8/yBgAAAAYAAAATAAAARXh0cmFzLy4uLy4uL2VzY2FwZXVuc2FmZVBLAQIUAxQAAAAAAAAAIQBuA8/yBgAAAAYAAAATAAAAAAAAAAAAAACAgQAAAABFeHRyYXMvLi4vLi4vZXNjYXBlUEsFBgAAAAABAAEAQQAAADcAAAAAAA==", "base64");

type Json = Record<string, unknown>;

function fileSpec(path: string, value: string | Buffer, archive?: true) {
  const data = Buffer.from(value);
  return { path, size: data.byteLength, sha256: createHash("sha256").update(data).digest("hex"), ...(archive && { archive }) };
}

async function json(url: string, body?: Json, cookie?: string): Promise<{ body: Json; status: number }> {
  const headers = new Headers(cookie ? { cookie } : undefined);
  if (body) headers.set("Content-Type", "application/json");
  const response = await fetch(url, { headers, ...(body && { body: JSON.stringify(body), method: "POST" }) });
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
    setup: {
      credential_capture: { description: "Invented values.", fields, kind, label: "Optional invented backup", required: false, submit_label: "Keep it" },
      ...(kind === "secret_bundle" && {
        modality: "static_secret",
        manual_or_upload: { accepted_file_names: ["backup.db"], import_dir_env_var: "STAND_IN_FOLDER", description: "Optional. Older records.", label: "Backup file" },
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
      manual_or_upload: { accepted_file_extensions: [".snapshot"], import_dir_env_var: "STAND_IN_FOLDER", label: "Snapshot file",
        acquisition_methods: [{ label: "Prepare a snapshot", posture: "primary" }] },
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
      accepted_file_extensions: [], accepted_file_names: ["backup.db"], acquisition_methods: [], description: "Optional. Older records.", directory_field: "folder", folder_selection: true,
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
  const fixture = join(dir, "file-result.mjs");
  const fixtureResponse = join(dir, "messages.json");
  const fixtureStartState = join(dir, "start-state.json");
  const openMediaSignIn = join(dir, "open-media-sign-in");
  const sendMediaNotice = join(dir, "send-media-notice");
  const resolveMediaSignIn = join(dir, "resolve-media-sign-in");
  const finishMediaRun = join(dir, "finish-media-run");
  writeFileSync(fixture, `
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
async function waitFor(path) {
  while (!existsSync(path)) await delay(20);
}
function reportProgress(phase) {
  for (let step = 1; step <= 205; step++) {
    process.stdout.write(JSON.stringify({ type: "PROGRESS", message: phase + " " + step }) + String.fromCharCode(10));
  }
}
const input = createInterface({ input: process.stdin });
input.on("line", async (line) => {
  const start = JSON.parse(line);
  if (start.type !== "START") return;
  writeFileSync(${JSON.stringify(fixtureStartState)}, JSON.stringify(start.state ?? null));
  const messages = JSON.parse(readFileSync(${JSON.stringify(fixtureResponse)}, "utf8"));
  const separator = String.fromCharCode(10);
  if (messages[0]?.type === "ASSISTANCE") {
    assert.equal(process.env.STAND_IN_PHRASE, "first-fixture-value");
    assert.equal(process.env.STAND_IN_CREDENTIAL, "second-fixture-value");
    await waitFor(${JSON.stringify(openMediaSignIn)});
    process.stdout.write(JSON.stringify(messages[0]) + separator);
    reportProgress("Before sign-in");
    await waitFor(${JSON.stringify(sendMediaNotice)});
    process.stdout.write(JSON.stringify({ type: "ASSISTANCE", assistance_request_id: "fixture-notice",
      progress_posture: "running", owner_action: "none", response_contract: "none", message: "Still reading." }) + separator);
    await waitFor(${JSON.stringify(resolveMediaSignIn)});
    process.stdout.write(JSON.stringify(messages[1]) + separator);
    reportProgress("After sign-in");
    await waitFor(${JSON.stringify(finishMediaRun)});
    messages.splice(0, 2);
  }
  const output = messages.map((message) => JSON.stringify(message)).join(separator) + separator;
  process.stdout.write(output, () => {
    if (messages.at(-1)?.type !== "DONE") return;
    input.close();
    process.exit(messages.at(-1).status === "failed" ? 1 : 0);
  });
});
`);
  const server = await startServer({ asPort: 0, rsPort: 0, dbPath: join(dir, "pdpp.sqlite"), autoEnrollEligibleSchedules: false, ownerAuthPassword: "fixture-owner-password", quiet: true,
    connectorPathResolver: () => fixture,
    ...(databaseUrl ? { databaseUrl, storageBackend: "postgres" } : {}),
  });
  t.after(async () => {
    await closeTestServer(server);
    if (previousKey === undefined) delete process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
    else process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = previousKey;
    rmSync(dir, { force: true, recursive: true });
  });
  const base = `http://localhost:${server.asPort}`;
  const people = createPeopleStore();
  await people.adoptInstallOwner("owner_local");
  await people.setSignInName("owner_local", "fixture-owner");
  await people.createPerson({
    isAdmin: false, name: "Second person", signInName: "fixture-other", subjectId: "person_file_b",
    verifier: await createOwnerPasswordVerifier("fixture-other-password"),
  });
  const ownerCookie = await signInAs(base, "fixture-owner", "fixture-owner-password");
  const otherCookie = await signInAs(base, "fixture-other", "fixture-other-password");
  const ownerJson = (url: string, body?: Json) => json(url, body, ownerCookie);
  const instances = databaseUrl ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
  const entries = [
    manifest(EXTRA, "secret_bundle", [field("folder", false, true), field("phrase", true, true), field("credential", true, true), field("optional", true, false)]),
    fileOnlyManifest(),
  ];
  for (const entry of entries) assert.equal((await ownerJson(`${base}/connectors`, entry)).status, 201);
  const draft = await ownerJson(`${base}/_ref/connectors/${EXTRA}/draft-connection`, { setup_fields: {} });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  assert.equal((await ownerJson(`${base}/_ref/connections/${draft.body.connection_id}/file-upload`)).body.status, "draft");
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
  const unsigned = await json(folder);
  assert.equal(unsigned.status, 401);
  assert.equal((unsigned.body.error as Json).code, "owner_session_required");
  const ownerKey = await issueOwnerToken("owner_local", { clientId: "pdpp_cli" });
  const bearer = { Authorization: `Bearer ${ownerKey}` };
  assert.equal((await fetch(folder, { headers: bearer })).status, 401);
  assert.equal((await fetch(folder, { headers: { ...bearer, Cookie: ownerCookie } })).status, 200);
  assert.equal((await fetch(folder, { headers: { ...bearer, Cookie: otherCookie } })).status, 404);
  const started = await ownerJson(folder, { files: [fileSpec("backup.db", "abcd"), fileSpec("Assets/example.data", "ef")] });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const id = started.body.id as string;
  async function chunk(prefix: string, uploadId: string, index: number, offset: number, bytes: string | Buffer, cookie = ownerCookie) {
    return fetch(`${prefix}/${uploadId}/chunk?index=${index}&offset=${offset}`, {
      method: "POST", headers: { cookie, "content-type": "application/vnd.pdpp.manual-upload" }, body: typeof bytes === "string" ? bytes : new Uint8Array(bytes),
    });
  }
  const fields = { phrase: "first-fixture-value", credential: "second-fixture-value", optional: "" };
  await pauseSource(EXTRA, "cin_other_folder_import", "person_file_b");
  const otherFolder = `${base}/_ref/connections/cin_other_folder_import/file-upload`;
  const otherReceipt = await json(otherFolder, { files: [fileSpec("backup.db", "other")] }, otherCookie);
  assert.equal(otherReceipt.status, 200);
  const ownSetPath = `${otherFolder}/${otherReceipt.body.id}`;
  const ownBefore = await json(ownSetPath, undefined, otherCookie);
  assert.equal(ownBefore.status, 200);
  const firstBefore = await ownerJson(`${folder}/${id}`);
  assert.equal(firstBefore.status, 200);
  const foreignSet = await json(`${otherFolder}/${id}/discard`, {}, otherCookie);
  const missingSet = await json(`${otherFolder}/${randomUUID()}/discard`, {}, otherCookie);
  assert.equal(foreignSet.status, 404);
  assert.equal(missingSet.status, 404);
  assert.deepEqual(
    { ...foreignSet.body.error as Json, request_id: null },
    { ...missingSet.body.error as Json, request_id: null },
  );
  assert.deepEqual(await json(ownSetPath, undefined, otherCookie), ownBefore);
  assert.deepEqual(await ownerJson(`${folder}/${id}`), firstBefore);
  const ownDiscard = await json(`${ownSetPath}/discard`, {}, otherCookie);
  assert.deepEqual(ownDiscard, { status: 200, body: { discarded: true } });
  assert.equal((await json(ownSetPath, undefined, otherCookie)).status, 404);
  assert.equal((await json(folder, undefined, otherCookie)).status, 404);
  assert.equal((await json(folder, { files: [fileSpec("backup.db", "ab")] }, otherCookie)).status, 404);
  assert.equal((await json(`${folder}/${id}`, undefined, otherCookie)).status, 404);
  assert.equal((await chunk(folder, id, 0, 0, "ab", otherCookie)).status, 404);
  assert.equal((await json(`${folder}/${id}/submit`, { fields }, otherCookie)).status, 404);
  assert.equal((await json(`${base}/_ref/connections/cin_folder_import/run`, { run_admission: "setup", source_file_upload_id: id }, otherCookie)).status, 404);
  assert.equal((await ownerJson(`${folder}/${id}/submit`, { fields })).status, 409);
  assert.equal((await chunk(plain, id, 0, 0, "ab")).status, 404);
  assert.equal((await chunk(folder, id, 0, 0, "ab")).status, 200);
  assert.equal((await chunk(folder, id, 0, 0, "ab")).status, 409);
  assert.equal(((await ownerJson(`${folder}/${id}`)).body.files as Json[])[0]?.offset, 2);
  assert.equal((await chunk(folder, id, 0, 2, "cd")).status, 200);
  assert.equal((await chunk(folder, id, 1, 0, "ef")).status, 200);
  assert.equal((await ownerJson(`${folder}/${id}/submit`, { fields: { phrase: fields.phrase } })).status, 400);
  const saved = await ownerJson(`${folder}/${id}/submit`, { fields });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.status, "paused");
  assert.equal((saved.body.upload as Json).state, "ready");
  assert.ok(!JSON.stringify(saved.body).includes(fields.phrase));
  const otherSetup = await ownerJson(`${base}/_ref/connectors/${FILE_ONLY}/static-secret-setup`);
  assert.equal((otherSetup.body.file_upload as Json).folder_selection, true);
  assert.deepEqual((otherSetup.body.file_upload as Json).acquisition_methods, [
    { label: "Prepare a snapshot", detail: null, help_url: null, posture: "primary" },
  ]);
  assert.equal((await ownerJson(plain, { files: [fileSpec("backup.db", "x")] })).status, 400);
  const snapshot = await ownerJson(plain, { files: [fileSpec("local.snapshot", "x")] });
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.body));
  const snapshotId = snapshot.body.id as string;
  assert.equal((await chunk(plain, snapshotId, 0, 0, "x")).status, 200);
  assert.equal((await ownerJson(`${plain}/${snapshotId}/submit`, { fields: {} })).status, 200);
  const restoreUploads = connectionUploads(join(dir, "imports"));
  assert.equal(await restoreUploads.pendingForSource({ connectionId: "cin_folder_import", connectorId: EXTRA, ownerSubjectId: "owner_local" }), id);
  const runEnv = buildControllerStaticSecretRunEnvResolver(restoreUploads);
  const source = { connectorId: EXTRA, connectorInstanceId: "cin_folder_import", ownerSubjectId: "owner_local" };
  async function recordRead(runId: string, outcome: "opened" | "wrong_key" | "failed" | "terminal_refusal", connection = source.connectorInstanceId) {
    const event = {
      actor_id: EXTRA, actor_type: "runtime", object_id: runId, object_type: "run", run_id: runId,
      scenario_id: "default", source_id: EXTRA, source_kind: "connector", subject_id: "owner_local",
      trace_id: "trc_source_file_read",
    };
    if (outcome === "wrong_key") {
      await emitSpineEvent({ ...event, event_type: "run.stream_skipped", status: "skipped",
        data: { connector_instance_id: connection, reason: "file_details_invalid" } });
    } else {
      await emitSpineEvent({ ...event, event_type: "run.connector_diagnostics_recorded", status: "recorded",
        data: { connector_instance_id: connection, lines: [`[${EXTRA}-diagnostic] file_import_opened {}`] } });
    }
    const failed = outcome === "failed";
    const refused = outcome === "terminal_refusal";
    await emitSpineEvent({ ...event, event_type: failed || refused ? "run.failed" : "run.completed",
      status: failed || refused ? "failed" : "succeeded",
      data: { connector_instance_id: connection, ...(refused && { connector_error_code: "file_details_invalid" }) } });
  }
  const priorBoot = getCurrentBootEpoch();
  assert.ok(priorBoot);
  await runEnv({ ...source, runId: "run_unadmitted", sourceFileUploadId: id });
  setCurrentBootEpoch({ ...priorBoot, boot_epoch: "fixture-restarted" });
  try {
    const receipt = await ownerJson(`${folder}/${id}`);
    assert.equal(receipt.body.run_id, null);
    assert.equal(receipt.body.state, "ready");
  } finally { setCurrentBootEpoch(priorBoot); }
  const claimOwner = { connectionId: source.connectorInstanceId, connectorId: source.connectorId, ownerSubjectId: source.ownerSubjectId };
  const blocked = deferred<void>();
  const unblocked = deferred<void>();
  const heldReceipt = createConnectionFileUploads(join(dir, "imports"), {
    runOutcome: async () => { blocked.resolve(); await unblocked.promise; return { state: "running" }; },
  });
  await runEnv({ ...source, runId: "run_failed_launch", sourceFileUploadId: id });
  const poll = heldReceipt.status(claimOwner, id);
  await blocked.promise;
  try { await restoreUploads.releaseRun(claimOwner, id, "run_failed_launch"); }
  finally { unblocked.resolve(); await poll; }
  assert.equal((await ownerJson(`${folder}/${id}`)).body.run_id, null);
  const candidate = await runEnv({ ...source, runId: "run_first_read", sourceFileUploadId: id });
  assert.equal(candidate?.STAND_IN_PHRASE, fields.phrase);
  assert.equal(candidate?.STAND_IN_CREDENTIAL, fields.credential);
  assert.equal(candidate?.STAND_IN_OPTIONAL, undefined);
  assert.equal(readFileSync(join(candidate?.STAND_IN_FOLDER ?? "", "backup.db"), "utf8"), "abcd");
  assert.equal(readFileSync(join(candidate?.STAND_IN_FOLDER ?? "", "Assets/example.data"), "utf8"), "ef");
  assert.equal(await runEnv(source), null, "the unverified candidate is unused by ordinary runs");
  await recordRead("run_first_read", "opened");
  assert.equal((await ownerJson(`${folder}/${id}`)).body.state, "opened", "a completed run selects the files automatically");
  assert.equal((await runEnv(source))?.STAND_IN_FOLDER, candidate?.STAND_IN_FOLDER);

  const archive = ZIP_WITH_FILE;
  const replacement = await ownerJson(folder, { files: [fileSpec("backup.db", "z"), fileSpec("extras.zip", archive, true)] });
  const newerId = replacement.body.id as string;
  assert.equal((await chunk(folder, newerId, 0, 0, "z")).status, 200);
  assert.equal((await chunk(folder, newerId, 1, 0, archive)).status, 200);
  assert.equal((await ownerJson(`${folder}/${newerId}/submit`, { fields: { ...fields, phrase: "wrong-fixture-value" } })).status, 200);
  assert.equal((await runEnv({ ...source, runId: "run_wrong_value", sourceFileUploadId: newerId }))?.STAND_IN_PHRASE, "wrong-fixture-value");
  await recordRead("run_wrong_value", "opened", "cin_snapshot_import");
  assert.equal((await ownerJson(`${folder}/${newerId}`)).body.state, "ready", "another source cannot acknowledge this import");
  await recordRead("run_wrong_value", "wrong_key");
  assert.equal((await ownerJson(`${folder}/${newerId}`)).body.state, "wrong_key");
  assert.equal((await runEnv(source))?.STAND_IN_FOLDER, candidate?.STAND_IN_FOLDER, "an unreadable replacement leaves the older files usable");
  assert.equal((await ownerJson(`${folder}/${newerId}/submit`, { fields })).status, 200);
  const corrected = await runEnv({ ...source, runId: "run_corrected_value", sourceFileUploadId: newerId });
  assert.equal(corrected?.STAND_IN_PHRASE, fields.phrase);
  assert.equal(readFileSync(join(corrected?.STAND_IN_FOLDER ?? "", "Extras/example.txt"), "utf8"), "extra");
  assert.equal((await ownerJson(`${folder}/${newerId}/discard`, {})).status, 409);
  await recordRead("run_corrected_value", "failed");
  assert.equal((await ownerJson(`${folder}/${newerId}`)).body.state, "retry_needed");
  assert.equal((await ownerJson(`${folder}/${newerId}/retry`, {})).body.state, "ready");
  assert.equal((await runEnv({ ...source, runId: "run_second_try", sourceFileUploadId: newerId }))?.STAND_IN_PHRASE, fields.phrase);
  await recordRead("run_second_try", "terminal_refusal");
  assert.equal((await ownerJson(`${folder}/${newerId}`)).body.state, "wrong_key");
  assert.equal((await json(`${folder}/${newerId}/discard`, {}, otherCookie)).status, 404);
  assert.equal((await ownerJson(`${folder}/${newerId}/discard`, {})).status, 200);
  assert.equal((await ownerJson(`${folder}/${newerId}`)).status, 404);

  const unused = await ownerJson(folder, { files: [fileSpec("backup.db", "unused")] });
  const unusedId = unused.body.id as string;
  assert.equal((await chunk(folder, unusedId, 0, 0, "unused")).status, 200);
  assert.equal((await ownerJson(`${folder}/${unusedId}/submit`, { fields })).body.status, "paused");
  assert.equal((await ownerJson(`${folder}/${unusedId}/discard`, {})).status, 200);
  const currentPath = candidate?.STAND_IN_FOLDER ?? "";
  const otherSource = { connectionId: "cin_other_upload", connectorId: FILE_ONLY, ownerSubjectId: "person_file_b" };
  const otherSet = await restoreUploads.begin(otherSource, [fileSpec("local.snapshot", "slow")]);
  const writing = deferred<void>();
  const finish = deferred<void>();
  async function* slowPart() {
    writing.resolve();
    await finish.promise;
    yield Buffer.from("slow");
  }
  const otherWrite = restoreUploads.append(otherSource, otherSet.id, 0, 0, slowPart());
  await writing.promise;
  const ordinaryRun = "run_current_reader";
  try {
    assert.equal((await runEnv({ ...source, runId: ordinaryRun }))?.STAND_IN_FOLDER, currentPath);
  } finally {
    finish.resolve();
    await otherWrite;
  }
  const disconnected = async (upload: { connectionId: string }) => upload.connectionId !== source.connectorInstanceId;
  await restoreUploads.sweep(disconnected, async () => true);
  assert.equal(readFileSync(join(currentPath, "backup.db"), "utf8"), "abcd");
  await recordRead(ordinaryRun, "opened");
  await restoreUploads.sweep(disconnected, async () => true);
  assert.equal(existsSync(currentPath), false);

  // Send both refusal forms through the real connector runtime and read
  // the durable result back through the owner route on each database.
  const draftId = String(draft.body.connection_id);
  const liveFolder = `${base}/_ref/connections/${draftId}/file-upload`;
  const failedDetails = { type: "DONE", status: "failed", records_emitted: 0,
    error: { code: "file_details_invalid", message: "The file details were refused.", retryable: false } };
  writeFileSync(fixtureResponse, JSON.stringify([failedDetails]));
  const withoutFiles = await ownerJson(`${base}/_ref/connections/${draftId}/run`, { run_admission: "setup" });
  assert.equal(withoutFiles.status, 202, JSON.stringify(withoutFiles.body));
  const unscopedRun = String(withoutFiles.body.run_id);
  await server.controller.awaitRun(unscopedRun);
  const unscopedTerminal = await getRunTerminalEvent(unscopedRun, "owner_local", draftId);
  assert.equal(unscopedTerminal?.status, "failed");
  assert.equal((unscopedTerminal?.data as Json).connector_error_retryable, false);
  const liveSet = (await ownerJson(liveFolder, { files: [fileSpec("backup.db", "fixture")] })).body.id as string;
  assert.equal((await chunk(liveFolder, liveSet, 0, 0, "fixture")).status, 200);
  const receipt = `${liveFolder}/${liveSet}`;
  const succeeded = { type: "DONE", status: "succeeded", records_emitted: 0 };
  const checkpoint = (page: string) => ({ type: "STATE", stream: "items", cursor: { page } });
  const item = (id: string) => ({ type: "RECORD", stream: "items", key: id, data: { id }, emitted_at: NOW });
  const firstItem = item("first-from-file");
  const liveItem = item("live-while-file-refused");
  const savedPlace = async () => (await getSyncState({ connector_id: EXTRA, connector_instance_id: draftId })).state as Json;
  const placeRead = () => (JSON.parse(readFileSync(fixtureStartState, "utf8")) as Json | null)?.items;
  const runSavedFile = async () => {
    const response = await ownerJson(`${base}/_ref/connections/${draftId}/run`, { run_admission: "setup", source_file_upload_id: liveSet });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    return String(response.body.run_id);
  };
  const refusal = { type: "SKIP_RESULT", reason: "file_details_invalid", message: "The file details were refused." };
  for (const [messages, runStatus, receiptState] of [
    [[liveItem, checkpoint("past-unread-file"), refusal, { ...succeeded, records_emitted: 1 }], "completed", "wrong_key"],
    [[failedDetails], "failed", "wrong_key"],
  ] as const) {
    writeFileSync(fixtureResponse, JSON.stringify(messages));
    assert.equal((await ownerJson(`${receipt}/submit`, { fields })).status, 200);
    const runId = await runSavedFile();
    await server.controller.awaitRun(runId);
    const terminal = await getRunTerminalEvent(runId, "owner_local", draftId);
    assert.equal(terminal?.status, runStatus, String((terminal?.data as Json | null)?.reason));
    const terminalData = terminal.data as { known_gaps?: Json[] };
    assert.ok(!(terminalData.known_gaps ?? []).some((gap) => gap.reason === "file_details_invalid"));
    if (runStatus === "completed") assert.equal((terminal.data as Json).records_applied, 1, "the live record was saved");
    if (runStatus === "failed") assert.equal((terminal.data as Json).connector_error_retryable, true);
    assert.equal((await ownerJson(receipt)).body.state, receiptState);
    assert.equal((await savedPlace()).items, undefined, "an unnamed refusal must not move the source's place");
  }

  writeFileSync(fixtureResponse, JSON.stringify([
    checkpoint("past-retryable-file"),
    { type: "SKIP_RESULT", stream: "extras", reason: "stream_collection_failed" },
    { ...failedDetails, error: { code: "stream_collection_failed", message: "The extra stream failed.", retryable: true } },
  ]));
  const correctedFields = { ...fields, phrase: "corrected-fixture-value" };
  assert.equal((await ownerJson(`${receipt}/submit`, { fields: correctedFields })).status, 200);
  await server.controller.awaitRun(await runSavedFile());
  assert.equal((await ownerJson(receipt)).body.state, "retry_needed");
  assert.equal((await savedPlace()).items, undefined, "a failed upload run cannot move even a sibling place");

  assert.equal((await ownerJson(`${receipt}/retry`, {})).status, 200);
  writeFileSync(fixtureResponse, JSON.stringify([checkpoint("past-stopped-file")]));
  const start = () => ownerJson(`${base}/_ref/connections/${draftId}/run`, {
    run_admission: "setup", source_file_upload_id: liveSet,
  });
  const starts = await Promise.all([start(), start()]);
  assert.deepEqual(starts.map(({ status }) => status).sort(), [202, 409], JSON.stringify(starts));
  const stoppedRun = String(starts.find(({ status }) => status === 202)?.body.run_id);
  assert.equal((await ownerJson(receipt)).body.run_id, stoppedRun);
  assert.equal((await start()).status, 409, "a reloaded page cannot start another run for the claimed upload");
  await until("the stopped run's staged checkpoint", async () =>
    (await listSpineEventsPage("run", stoppedRun, { limit: 20, newest: true, subjectId: "owner_local" })).events
      .some((event) => event.event_type === "run.state_staged"));
  assert.equal((await ownerJson(`${base}/_ref/runs/${stoppedRun}/cancel`, {})).status, 202);
  await server.controller.awaitRun(stoppedRun);
  assert.equal((await getRunTerminalEvent(stoppedRun, "owner_local", draftId))?.status, "cancelled");
  assert.equal((await ownerJson(receipt)).body.state, "retry_needed");
  assert.equal((await savedPlace()).items, undefined);

  assert.equal((await ownerJson(`${receipt}/retry`, {})).status, 200);
  writeFileSync(fixtureResponse, JSON.stringify([liveItem, firstItem, checkpoint("first-part"), {
    type: "SKIP_RESULT", stream: "items", reason: "items_deferred",
    continuation: { boundary: "items", considered: 1, covered: 1, slice_start: 0, slice_end: 1, owner: "runtime", remaining: true },
  }, { ...succeeded, records_emitted: 2 }]));
  await server.controller.awaitRun(await runSavedFile());
  assert.equal(placeRead(), undefined, "retry starts before the unread file records");
  const retriedUpload = await ownerJson(receipt);
  assert.equal(retriedUpload.body.state, "opened");
  assert.equal(retriedUpload.body.records_copied, 1);
  assert.deepEqual((await savedPlace()).items, { page: "first-part" }, "an uploaded file keeps the place reached by a bounded sync");
  writeFileSync(fixtureResponse, JSON.stringify([checkpoint("between-uploads"), succeeded]));
  const continued = await ownerJson(`${base}/_ref/connections/${draftId}/run`, { run_admission: "setup" });
  assert.equal(continued.status, 202, JSON.stringify(continued.body));
  await server.controller.awaitRun(String(continued.body.run_id));
  assert.deepEqual(placeRead(), { page: "first-part" });
  assert.deepEqual((await savedPlace()).items, { page: "between-uploads" });

  // Replacements can contain older records alongside a record already stored.
  // Both ways to start the sync keep the source's place and retain used sets.
  const earlierIds = [liveSet];
  let previousPage = "between-uploads";
  for (const [text, explicit] of [["second fixture", true], ["third fixture", false]] as const) {
    const { body } = await ownerJson(liveFolder, { files: [fileSpec("backup.db", text)] });
    const replacementId = String(body.id);
    const replacement = `${liveFolder}/${replacementId}`;
    assert.equal((await chunk(liveFolder, replacementId, 0, 0, text)).status, 200);
    assert.equal((await ownerJson(`${replacement}/submit`, { fields })).status, 200);
    if (explicit) {
      writeFileSync(fixtureResponse, JSON.stringify([
        checkpoint("would-hide-unread-file"),
        { type: "SKIP_RESULT", stream: "items", reason: "file_details_invalid" }, failedDetails,
      ]));
      const refused = await ownerJson(`${base}/_ref/connections/${draftId}/run`, {
        run_admission: "setup", source_file_upload_id: replacementId,
      });
      assert.equal(refused.status, 202, JSON.stringify(refused.body));
      await server.controller.awaitRun(String(refused.body.run_id));
      assert.equal((await ownerJson(replacement)).body.state, "wrong_key");
      assert.deepEqual((await savedPlace()).items, { page: previousPage });
      assert.equal((await ownerJson(`${replacement}/submit`, { fields })).status, 200);
    }
    writeFileSync(fixtureResponse, JSON.stringify([
      firstItem, item(text), checkpoint(text), { ...succeeded, records_emitted: 2 },
    ]));
    const launch = await ownerJson(`${base}/_ref/connections/${draftId}/run`, {
      run_admission: "setup", ...(explicit ? { source_file_upload_id: replacementId } : {}),
    });
    assert.equal(launch.status, 202, JSON.stringify(launch.body));
    await server.controller.awaitRun(String(launch.body.run_id));
    assert.deepEqual(placeRead(), { page: previousPage });
    assert.deepEqual((await savedPlace()).items, { page: text });
    assert.equal((await ownerJson(replacement)).body.records_copied, 1, "only a record actually saved counts on the receipt");
    previousPage = text;
    earlierIds.push(replacementId);
  }
  const retainedSnapshot = (await ownerJson(liveFolder)).body;
  assert.equal((retainedSnapshot.current as Json).id, earlierIds[2]);
  assert.deepEqual((retainedSnapshot.earlier as Json[]).map(({ id }) => id), [earlierIds[1], earlierIds[0]]);
  assert.equal(retainedSnapshot.stored_bytes, 7 + "second fixture".length + "third fixture".length);
  const distantClock = createConnectionFileUploads(join(dir, "imports"), { now: () => Date.now() + 90 * 86_400_000 });
  await distantClock.sweep(async () => true);
  assert.ok(existsSync(join(dir, "imports", "_connection_uploads", liveSet, "published", "backup.db")));
  assert.equal((await ownerJson(`${receipt}/activate`, {})).status, 200);
  assert.equal((await ownerJson(`${liveFolder}/${earlierIds[1]}/discard`, {})).status, 200);
  const restored = (await ownerJson(liveFolder)).body;
  assert.equal((restored.current as Json).id, liveSet);
  assert.deepEqual((restored.earlier as Json[]).map(({ id }) => id), [earlierIds[2]]);

  await instances.updateStatus(draftId, { status: "active", revokedAt: null, updatedAt: NOW });
  const namedRefusal = { ...refusal, stream: "extras" };
  const streamFailure = { code: "stream_collection_failed", message: "The extra stream failed.", retryable: true };
  for (const [page, skip, done, saved] of [
    ["live-1", namedRefusal, succeeded, true],
    ["live-2", namedRefusal, succeeded, true],
    ["live-3", namedRefusal, succeeded, true],
    ["live-4", { type: "SKIP_RESULT", stream: "extras", reason: streamFailure.code }, { ...failedDetails, error: streamFailure }, true],
    ["live-5", namedRefusal, failedDetails, true],
    ["unscoped-refusal", refusal, succeeded, false],
  ] as const) {
    writeFileSync(fixtureResponse, JSON.stringify([
      item(page), checkpoint(page), { type: "STATE", stream: "extras", cursor: { page: "unread-file" } },
      skip, { ...done, records_emitted: 1 },
    ]));
    const ordinary = await ownerJson(`${base}/_ref/connections/${draftId}/run`, {});
    assert.equal(ordinary.status, 202, JSON.stringify(ordinary.body));
    const runId = String(ordinary.body.run_id);
    await server.controller.awaitRun(runId);
    assert.deepEqual(placeRead(), { page: previousPage });
    const terminal = await getRunTerminalEvent(runId, "owner_local", draftId);
    assert.equal(terminal?.status, done.status === "failed" ? "failed" : "completed");
    if (page === "live-5") assert.equal((terminal.data as Json).ordinary_schedule_read, true);
    if (saved) previousPage = page;
    const state = await savedPlace();
    assert.deepEqual(state.items, { page: previousPage }, `${page} leaves the expected live checkpoint`);
    assert.equal(state.extras, undefined);
  }

  const staged = (await ownerJson(liveFolder, { files: [fileSpec("backup.db", "next backup")] })).body;
  assert.equal((await chunk(liveFolder, String(staged.id), 0, 0, "next")).status, 200);
  const interrupted = (await ownerJson(liveFolder)).body;
  assert.equal((interrupted.upload as Json).id, staged.id);
  assert.equal((interrupted.upload as Json).state, "uploading");
  assert.equal((interrupted.current as Json).id, liveSet);
  assert.equal((interrupted.current as Json).state, "wrong_key");
  assert.equal((await ownerJson(`${receipt}/discard`, {})).status, 409);

  const savedCorrection = await ownerJson(`${receipt}/submit`, { fields: { ...fields, phrase: "corrected-fixture-value" } });
  assert.equal((savedCorrection.body.upload as Json).state, "ready");
  writeFileSync(fixtureResponse, JSON.stringify([
    item(previousPage), item("from-the-corrected-backup"), checkpoint("after-correction"), { ...succeeded, records_emitted: 2 },
  ]));
  const correction = await ownerJson(`${base}/_ref/connections/${draftId}/run`, { run_admission: "setup", source_file_upload_id: liveSet });
  assert.equal(correction.status, 202, JSON.stringify(correction.body));
  const correctionRun = String(correction.body.run_id);
  await server.controller.awaitRun(correctionRun);
  assert.equal((await getRunTerminalEvent(correctionRun, "owner_local", draftId))?.status, "completed");
  assert.deepEqual(placeRead(), { page: previousPage });
  assert.deepEqual((await savedPlace()).items, { page: "after-correction" });
  const correctedSnapshot = (await ownerJson(liveFolder)).body;
  assert.equal((correctedSnapshot.current as Json).id, liveSet);
  assert.equal((correctedSnapshot.current as Json).state, "opened");
  assert.equal((correctedSnapshot.current as Json).records_copied, 1);
  assert.equal((correctedSnapshot.upload as Json).id, staged.id);
  const correctedEnv = await runEnv({ ...source, connectorInstanceId: draftId });
  assert.equal(correctedEnv?.STAND_IN_PHRASE, "corrected-fixture-value");
  assert.equal(readFileSync(join(dir, "imports", "_connection_uploads", liveSet, "published", "backup.db"), "utf8"), "fixture");

  async function submitZip(archive: Buffer) {
    const started = await ownerJson(folder, { files: [fileSpec("backup.db", "primary"), fileSpec("extras.zip", archive, true)] });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const zipId = String(started.body.id);
    assert.equal((await chunk(folder, zipId, 0, 0, "primary")).status, 200);
    assert.equal((await chunk(folder, zipId, 1, 0, archive)).status, 200);
    const submit = `${folder}/${zipId}/submit?defer=true`;
    assert.equal((await json(submit, { fields }, otherCookie)).status, 404);
    assert.deepEqual(await ownerJson(submit, { fields }), { status: 200, body: { pending: true } });
    const deadline = performance.now() + 5000;
    for (;;) {
      const result = await ownerJson(submit, { fields });
      if (!result.body.pending) return { result, zipId };
      assert.ok(performance.now() < deadline, "the queued ZIP should finish");
    }
  }

  const { result: savedZip, zipId } = await submitZip(ZIP_WITH_FILE);
  assert.equal(savedZip.status, 200);
  assert.equal((savedZip.body.upload as Json).state, "ready");
  assert.equal(readFileSync(join(dir, "imports", "_connection_uploads", zipId, "published", "Extras", "example.txt"), "utf8"), "extra");
  const { result: refusedZip, zipId: refusedId } = await submitZip(ZIP_WITH_LINK);
  assert.equal(refusedZip.status, 422);
  assert.equal((refusedZip.body.error as Json).code, "upload_zip_special_entry");
  const repeatedRefusal = await ownerJson(`${folder}/${refusedId}/submit?defer=true`, { fields });
  assert.equal((repeatedRefusal.body.error as Json).code, "upload_zip_special_entry");
  const mediaConnection = "cin_add_folder_later";
  await pauseSource(EXTRA, mediaConnection);
  const mediaSource = { ...source, connectorInstanceId: mediaConnection };
  const mediaOwner = { ...claimOwner, connectionId: mediaConnection };
  const media = base + "/_ref/connections/" + mediaConnection + "/file-upload";
  const file = fileSpec("backup.db", "same backup");
  const member = fileSpec("Assets/later.txt", "extras");
  const addFolder = { layout: "folder", reuse_primary: true, file_count: 1, total_bytes: member.size };

  const missing = await ownerJson(media, addFolder);
  assert.equal(missing.status, 409);
  assert.equal((missing.body.error as Json).code, "upload_no_reusable_primary");
  assert.equal((await json(media, addFolder, otherCookie)).status, 404);

  const importedIds: string[] = [];
  for (const runId of ["run_same_backup_first", "run_same_backup_second"]) {
    const started = await ownerJson(media, { files: [file] });
    assert.equal(started.status, 200);
    const fileId = String(started.body.id);
    importedIds.push(fileId);
    assert.equal((await chunk(media, fileId, 0, 0, "same backup")).status, 200);
    assert.equal((await ownerJson(media + "/" + fileId + "/submit", { fields })).status, 200);
    assert.ok(await runEnv({ ...mediaSource, runId, sourceFileUploadId: fileId }));
    await recordRead(runId, "opened", mediaConnection);
    assert.equal((await ownerJson(media + "/" + fileId)).body.state, "opened");
  }
  const previous = importedIds[1]!;
  for (const state of ["uploading", "complete", "invalid"]) {
    const start = await ownerJson(media, { files: [file] });
    assert.equal(start.status, 200, state);
    const testId = String(start.body.id);
    const receipt = media + "/" + testId;
    if (state !== "uploading") {
      assert.equal((await chunk(media, testId, 0, 0, state === "complete" ? "same backup" : "not a match")).status, 200);
      const save = await ownerJson(receipt + "/submit", { fields: {} });
      assert.equal(save.status, state === "complete" ? 400 : 422);
    }
    for (const [action, status] of [
      [() => ownerJson(media), 200],
      [() => ownerJson(media + "/" + importedIds[0] + "/activate", {}), 409],
      [() => ownerJson(media, { ...addFolder, reuse_from: previous }), 409],
      [() => ownerJson(media, { files: [file] }), 409],
    ] as const) {
      assert.equal((await action()).status, status, state);
      const reloaded = await ownerJson(media);
      assert.equal((reloaded.body.upload as Json).id, testId);
      assert.equal((reloaded.body.upload as Json).state, state);
      assert.equal((reloaded.body.current as Json).id, previous);
    }
    assert.equal((await ownerJson(receipt + "/discard", {})).status, 200, state);
    assert.equal((await ownerJson(media + "/" + importedIds[0] + "/activate", {})).status, 200, state);
    assert.equal((await ownerJson(media + "/" + previous + "/activate", {})).status, 200, state);
  }

  const before = await ownerJson(media + "/" + previous);
  assert.equal((await json(otherFolder, addFolder, otherCookie)).status, 409);
  const stale = await ownerJson(media, { ...addFolder, reuse_from: importedIds[0] });
  const oldClient = await ownerJson(media, addFolder);
  if (stale.status === 200) await ownerJson(media + "/" + stale.body.id + "/discard", {});
  if (oldClient.status === 200) await ownerJson(media + "/" + oldClient.body.id + "/discard", {});
  const race = await Promise.all([
    ownerJson(media, { ...addFolder, reuse_from: previous }),
    ownerJson(media, { ...addFolder, reuse_from: previous }),
  ]);
  assert.deepEqual([stale.status, oldClient.status, ...race.map((response) => response.status).sort()], [409, 409, 200, 409]);
  assert.equal((stale.body.error as Json).code, "upload_selection_conflict");
  assert.equal((race.find((response) => response.status === 409)?.body.error as Json).code, "upload_selection_conflict");
  const attached = race.find((response) => response.status === 200)!;
  assert.equal(attached.status, 200, JSON.stringify(attached.body));
  let folderId = String(attached.body.id);
  let url = media + "/" + folderId;
  const headers = { cookie: ownerCookie, "content-type": "application/vnd.pdpp.manual-upload" };
  const uploadPage = (path: string, specs: Json[]) => fetch(path + "/chunk?part=manifest&index=0", {
    method: "POST", headers, body: JSON.stringify(specs),
  });
  assert.equal((await ownerJson(url + "/discard", {})).status, 200);
  const removedMember = fileSpec("Assets/deleted.txt", "no");
  const changedMember = fileSpec("Assets/changed.txt", "ab");
  const nextFolder = await ownerJson(media, { ...addFolder, reuse_from: previous, file_count: 3,
    total_bytes: member.size + removedMember.size + changedMember.size });
  assert.equal(nextFolder.status, 200);
  folderId = String(nextFolder.body.id);
  url = media + "/" + folderId;
  const page = [changedMember, removedMember, member];
  assert.equal((await uploadPage(url, page)).status, 200);
  assert.equal((await ownerJson(url + "?manifest_index=0")).status, 200);
  // The foreign owner has a real connection as well, but cannot omit this member through it.
  assert.equal((await json(url + "/omit", { page: 0, indexes: [1] }, otherCookie)).status, 404);
  assert.equal((await json(otherFolder + "/" + folderId + "/omit", { page: 0, indexes: [1] }, otherCookie)).status, 404);
  assert.equal((await ownerJson(url + "/omit", { page: 0, indexes: [3] })).status, 409);
  for (let attempt = 0; attempt < 2; attempt++) {
    const omit = await ownerJson(url + "/omit", { page: 0, indexes: [1] });
    assert.equal(omit.status, 200);
    assert.equal(omit.body.skipped_files, 1);
  }
  const reopened = connectionUploads(join(dir, "imports"));
  assert.equal((await reopened.status(mediaOwner, folderId)).folder?.manifest_index, 3);
  const finishedPart = await reopened.appendFolderPart(mediaOwner, folderId, 0, 0, Readable.from([Buffer.from("XXextras")]), async () => true);
  assert.equal(finishedPart.skipped_files, 2);
  assert.equal((await ownerJson(url + "/submit", {})).status, 200);
  assert.deepEqual(await ownerJson(media + "/" + previous), before, "adding a folder leaves the previous receipt intact");
  assert.equal((await ownerJson(media)).body.stored_bytes, file.size * 2 + member.size, "the linked backup only takes space once");

  const assistanceId = "file-import-sign-in";
  writeFileSync(fixtureResponse, JSON.stringify([
    { type: "ASSISTANCE", assistance_request_id: assistanceId, kind: "manual_action", progress_posture: "blocked",
      owner_action: "operate_attachment", response_contract: "none", message: "Link a test browser.",
      attachments: [{ kind: "browser_surface", role: "streaming_companion" }], timeout_seconds: 60 },
    { type: "ASSISTANCE_STATUS", assistance_request_id: assistanceId, status: "resolved" },
    succeeded,
  ]));
  assert.equal((await ownerJson(url)).body.waiting_for_sign_in, undefined);
  await instances.updateStatus(mediaConnection, { status: "active", revokedAt: null, updatedAt: NOW });
  const launched = await ownerJson(media.replace(/file-upload$/, "run"), { run_admission: "setup", source_file_upload_id: folderId });
  assert.equal(launched.status, 202, JSON.stringify(launched.body));
  const mediaRun = String(launched.body.run_id);
  const statusUrl = `${base}/_ref/runs/${mediaRun}`;
  const assistanceUrl = statusUrl + "/timeline?newest=true&limit=1&include_assistance=true";
  const realActiveRun = server.controller.getActiveRun;
  const pastSignInGrace = new Date(Date.now() - 61_000).toISOString();
  let afterGrace = false;
  const activeRunClock = t.mock.method(server.controller, "getActiveRun", (...args: Parameters<typeof realActiveRun>) => {
    const run = realActiveRun(...args);
    return run?.run_id === mediaRun && afterGrace ? { ...run, started_at: pastSignInGrace } : run;
  });
  const timeline = async () => (await listSpineEventsPage("run", mediaRun, { newest: true, limit: 30, subjectId: "owner_local" })).events;
  const hasProgress = async (message: string) => (await timeline()).some(event =>
    event.event_type === "run.progress_reported" && (event.data as Json).message === message);
  const directory = join(dir, "imports", "_connection_uploads", folderId, "published");
  try {
    assert.equal((await ownerJson(url)).body.waiting_for_sign_in, undefined);
    assert.equal((await ownerJson(url)).body.checking_for_sign_in, true);
    afterGrace = true;
    assert.equal((await ownerJson(url)).body.checking_for_sign_in, false);
    afterGrace = false;
    const batch = { event_type: "run.batch_ingested", run_id: mediaRun, connector_instance_id: mediaConnection,
      subject_id: "owner_local", object_id: mediaRun, object_type: "run", status: "succeeded" };
    await emitSpineEvent({ ...batch, data: { records_accepted: 0 } });
    assert.equal((await ownerJson(url)).body.checking_for_sign_in, true);
    await emitSpineEvent({ ...batch, data: { records_accepted: 1 } });
    assert.equal((await ownerJson(url)).body.checking_for_sign_in, false);
    writeFileSync(openMediaSignIn, "");
    await until("205 progress events after the request opened", () => hasProgress("Before sign-in 205"));
    assert.equal(server.controller.getPendingInteraction(mediaRun), null, "structured assistance does not use the legacy interaction handler");
    assert.equal((await ownerJson(url)).body.waiting_for_sign_in, true);
    assert.equal(((await ownerJson(media)).body.upload as Json).waiting_for_sign_in, true);
    assert.equal(((await ownerJson(statusUrl)).body.waiting_for_person as Json)?.kind, "operate_attachment");
    const assistance = await ownerJson(assistanceUrl);
    assert.equal(assistance.status, 200);
    assert.deepEqual((assistance.body.data as Json[]).map(event => event.event_type), ["run.progress_reported"]);
    assert.deepEqual((assistance.body.assistance_events as Json[]).map(event => event.event_type), ["run.assistance_requested"]);
    assert.equal((await json(assistanceUrl, undefined, otherCookie)).status, 404);
    writeFileSync(sendMediaNotice, "");
    await until("the non-actionable notice", async () => (await timeline()).some(event =>
      event.event_type === "run.assistance_requested" && (event.data as Json).owner_action === "none"));
    const waiting = (await ownerJson(url)).body;
    assert.equal(waiting.waiting_for_sign_in, true);
    assert.equal(waiting.checking_for_sign_in, false);
    assert.equal(((await ownerJson(statusUrl)).body.waiting_for_person as Json)?.kind, "operate_attachment");
    assert.equal(((await ownerJson(media + "?run_id=" + mediaRun)).body.run_upload as Json).id, folderId);
    assert.equal((await ownerJson(media + "?run_id=" + unscopedRun)).body.run_upload, null);
    assert.equal((await json(media + "?run_id=" + mediaRun, undefined, otherCookie)).status, 404);
    assert.equal((await json(url, undefined, otherCookie)).status, 404);
    writeFileSync(resolveMediaSignIn, "");
    await until("205 progress events after the request closed", () => hasProgress("After sign-in 205"));
    assert.equal((await ownerJson(url)).body.waiting_for_sign_in, undefined);
    assert.equal((await ownerJson(statusUrl)).body.waiting_for_person, undefined);
    assert.equal((await ownerJson(url)).body.checking_for_sign_in, false);
    assert.equal((await ownerJson(url)).body.state, "ready", "finished sign-in while the import is still running");
  } finally {
    activeRunClock.mock.restore();
    writeFileSync(sendMediaNotice, "");
    writeFileSync(resolveMediaSignIn, "");
    writeFileSync(finishMediaRun, "");
  }
  await server.controller.awaitRun(mediaRun);
  assert.equal((await ownerJson(url)).body.waiting_for_sign_in, undefined);
  assert.equal((await ownerJson(url)).body.state, "opened");
  assert.equal(readFileSync(join(directory, "backup.db"), "utf8"), "same backup");
  assert.equal(readFileSync(join(directory, member.path), "utf8"), "extras");
  assert.equal(existsSync(join(directory, removedMember.path)), false);
  assert.equal(existsSync(join(directory, changedMember.path)), false);
  assert.equal((await ownerJson(media + "/" + previous + "/discard", {})).status, 200);
  assert.equal((await ownerJson(media + "/" + previous)).status, 404);
  assert.equal(readFileSync(join(directory, "backup.db"), "utf8"), "same backup");

  // Replaying an old browser's omission for a saved member is a successful no-op.
  // A partly received member still needs the phone and can be omitted.
  const aPhoto = fileSpec("Media/a.jpg", "original-a");
  const zBytes = Buffer.alloc(CONNECTION_UPLOAD_CHUNK_BYTES, 90);
  const zPhoto = fileSpec("Media/z.jpg", zBytes);
  for (const omitZ of [false, true]) {
    const started = await ownerJson(media, { layout: "folder", primary_name: file.path,
      file_count: 3, total_bytes: file.size + aPhoto.size + zPhoto.size, oversized_count: 2 });
    assert.equal(started.status, 200);
    const pendingUrl = media + "/" + started.body.id;
    const folderPart = (index: number, offset: number, body: Buffer) => fetch(pendingUrl + `/chunk?part=folder&index=${index}&offset=${offset}`, {
      method: "POST", headers, body: new Uint8Array(body),
    });
    assert.equal((await uploadPage(pendingUrl, [file, aPhoto, zPhoto])).status, 200);
    const offset = CONNECTION_UPLOAD_CHUNK_BYTES - file.size - aPhoto.size;
    const initial = Buffer.concat([Buffer.from("same backup"), Buffer.from("original-a"), zBytes.subarray(0, offset)]);
    assert.equal((await folderPart(0, 0, initial)).status, 200);
    const stopped = await ownerJson(pendingUrl);
    assert.equal((stopped.body.folder as Json).index, 2);
    assert.equal((stopped.body.folder as Json).offset, offset);
    const omit = await ownerJson(pendingUrl + "/omit", { page: 0, indexes: omitZ ? [1, 2] : [1] });
    assert.equal(omit.status, 200);
    assert.equal(omit.body.skipped_files, 2 + Number(omitZ));
    assert.equal(omit.body.oversized_files, 2);
    if (!omitZ) assert.equal((await folderPart(2, offset, zBytes.subarray(offset))).status, 200);
    const published = await ownerJson(pendingUrl + "/submit", { fields });
    assert.equal(published.status, 200);
    assert.equal((published.body.upload as Json).skipped_files, 2 + Number(omitZ));
    assert.equal((published.body.upload as Json).oversized_files, 2);
    const savedDir = join(dir, "imports", "_connection_uploads", String(started.body.id), "published");
    assert.equal(readFileSync(join(savedDir, file.path), "utf8"), "same backup");
    assert.equal(readFileSync(join(savedDir, aPhoto.path), "utf8"), "original-a");
    if (omitZ) assert.equal(existsSync(join(savedDir, zPhoto.path)), false);
    else assert.deepEqual(readFileSync(join(savedDir, zPhoto.path)), zBytes);
    assert.equal((await ownerJson(pendingUrl + "/discard", {})).status, 200);
  }

  const zip = fileSpec("extras.zip", ZIP_WITH_FILE, true);
  const zipStarted = await ownerJson(media, { files: [zip], reuse_primary: true, reuse_from: folderId });
  assert.equal(zipStarted.status, 200);
  const copiedZipId = String(zipStarted.body.id);
  assert.equal((await chunk(media, copiedZipId, 0, file.size, "unexpected")).status, 409, "the retained primary cannot be written");
  assert.equal((await chunk(media, copiedZipId, 1, 0, ZIP_WITH_FILE)).status, 200);
  assert.equal((await ownerJson(media + "/" + copiedZipId + "/submit", {})).status, 200);
  const zipDirectory = join(dir, "imports", "_connection_uploads", copiedZipId, "published");
  assert.equal(readFileSync(join(zipDirectory, "backup.db"), "utf8"), "same backup");
  assert.equal(readFileSync(join(zipDirectory, "Extras", "example.txt"), "utf8"), "extra");

  assert.equal((await ownerJson(media + "/" + copiedZipId + "/discard", {})).status, 200);
  rmSync(join(directory, "backup.db"));
  const removed = await ownerJson(media, { ...addFolder, reuse_from: folderId });
  assert.equal(removed.status, 409);
  assert.equal((removed.body.error as Json).code, "upload_no_reusable_primary");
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

test("PostgreSQL keeps uploaded files across a restart without a database path", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-postgres-upload-restart-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  await withTemporaryPostgresDatabase({
    connectionString: configuredPostgresTestUrl as string,
    databaseName: `dc_upload_restart_${randomUUID().replaceAll("-", "")}`,
  }, async (databaseUrl) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env, TMPDIR: dir, PDPP_DATA_DIR: dir, [CREDENTIAL_ENCRYPTION_KEY_ENV]: "fixture-encryption-material",
    };
    delete env.PDPP_DB_PATH;
    delete env.DB_PATH;
    await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { startServer, closeStartedServerStorage } from ${JSON.stringify(new URL("../server/index.ts", import.meta.url).href)};
      import { registerConnector } from ${JSON.stringify(new URL("../server/auth.ts", import.meta.url).href)};
      import { createRequestConnectorInstanceStore } from ${JSON.stringify(new URL("../server/request-store-factories.ts", import.meta.url).href)};
      import { closeTestServer } from ${JSON.stringify(new URL("./helpers/close-test-server.ts", import.meta.url).href)};
      import { signInAs } from ${JSON.stringify(new URL("./helpers/people/world.ts", import.meta.url).href)};
      const password = "fixture-owner-password";
      const opts = { asPort: 0, rsPort: 0, storageBackend: "postgres", databaseUrl: ${JSON.stringify(databaseUrl)},
        autoEnrollEligibleSchedules: false, ownerAuthPassword: password, quiet: true };
      const connectionId = "cin_postgres_upload_restart";
      const folder = "/_ref/connections/" + connectionId + "/file-upload";
      async function withServer(action) {
        const server = await startServer(opts);
        try {
          const base = "http://localhost:" + server.asPort;
          const cookie = await signInAs(base, "", password);
          return await action((path, init) => fetch(base + path, { ...init, headers: { ...init?.headers, cookie } }));
        } finally {
          await closeTestServer(server);
          assert.equal((await closeStartedServerStorage(server)).closed, true);
        }
      }
      const uploadId = await withServer(async (request) => {
        await registerConnector(${JSON.stringify(fileOnlyManifest())});
        await createRequestConnectorInstanceStore().upsert({
          connectorId: ${JSON.stringify(FILE_ONLY)}, connectorInstanceId: connectionId, ownerSubjectId: "owner_local",
          displayName: connectionId, sourceBinding: { kind: "browser_collector" }, sourceBindingKey: connectionId,
          sourceKind: "account", status: "paused", createdAt: ${JSON.stringify(NOW)}, updatedAt: ${JSON.stringify(NOW)},
        });
        const started = await request(folder, { method: "POST", headers: { "content-type": "application/json" },
          body: ${JSON.stringify(JSON.stringify({ files: [fileSpec("file.snapshot", "fixture")] }))} });
        assert.equal(started.status, 200);
        const { id } = await started.json();
        const chunk = await request(folder + "/" + id + "/chunk?index=0&offset=0", {
          method: "POST", headers: { "content-type": "application/vnd.pdpp.manual-upload" }, body: "fixture",
        });
        assert.equal(chunk.status, 200);
        return id;
      });
      await withServer(async (request) => {
        assert.ok(await createRequestConnectorInstanceStore().get(connectionId), "the source survived the restart");
        const receipt = await request(folder + "/" + uploadId);
        assert.equal(receipt.status, 200, "the uploaded file set must survive a PostgreSQL restart");
        assert.equal((await receipt.json()).files[0].offset, Buffer.byteLength("fixture"));
        const submitted = await request(folder + "/" + uploadId + "/submit", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fields: {} }),
        });
        assert.equal(submitted.status, 200, "the files must still pass validation after the restart");
      });
    `], { env });
  });
});

test("another in-memory server with its own upload directory leaves this file set intact", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-upload-second-server-"));
  const importBaseDir = join(dir, "first-imports");
  const secondImportBaseDir = join(dir, "second-imports");
  const server = await startServer({
    asPort: 0, rsPort: 0, dbPath: ":memory:", storageBackend: "sqlite", importBaseDir,
    autoEnrollEligibleSchedules: false, ownerAuthPassword: "fixture-owner-password", quiet: true,
  });
  t.after(async () => {
    await closeTestServer(server);
    assert.equal((await server.controller.drainActiveRuns(10_000)).timedOut, 0);
    rmSync(dir, { force: true, recursive: true });
  });
  assert.equal(server.importBaseDir, importBaseDir);
  const base = `http://localhost:${server.asPort}`;
  const cookie = await signInAs(base, "", "fixture-owner-password");
  await registerConnector(fileOnlyManifest());
  const connectionId = "cin_in_memory_upload";
  await createSqliteConnectorInstanceStore().upsert({
    connectorId: FILE_ONLY, connectorInstanceId: connectionId, ownerSubjectId: "owner_local",
    displayName: connectionId, sourceBinding: { kind: "browser_collector" }, sourceBindingKey: connectionId,
    sourceKind: "account", status: "paused", createdAt: NOW, updatedAt: NOW,
  });
  const folder = `${base}/_ref/connections/${connectionId}/file-upload`;
  const upload = await json(folder, { files: [fileSpec("file.snapshot", "fixture")] }, cookie);
  assert.equal(upload.status, 200, JSON.stringify(upload.body));
  const status = `${folder}/${upload.body.id}`;
  const chunk = await fetch(`${status}/chunk?index=0&offset=0`, {
    method: "POST", headers: { cookie, "content-type": "application/vnd.pdpp.manual-upload" }, body: "fixture",
  });
  assert.equal(chunk.status, 200);
  const before = await json(status, undefined, cookie);
  assert.equal(before.status, 200);
  assert.equal((before.body.files as Json[])[0]?.offset, Buffer.byteLength("fixture"));

  await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { startServer } from ${JSON.stringify(new URL("../server/index.ts", import.meta.url).href)};
    import { closeTestServer } from ${JSON.stringify(new URL("./helpers/close-test-server.ts", import.meta.url).href)};
    const server = await startServer({
      asPort: 0, rsPort: 0, dbPath: ":memory:", storageBackend: "sqlite",
      importBaseDir: ${JSON.stringify(secondImportBaseDir)},
      autoEnrollEligibleSchedules: false, quiet: true,
    });
    await closeTestServer(server);
    assert.equal(server.importBaseDir, ${JSON.stringify(secondImportBaseDir)});
  `], { env: { ...process.env, PDPP_DATA_DIR: dir } });

  const after = await json(status, undefined, cookie);
  assert.equal(after.status, 200, "the first server still holds the file set after the second server starts");
  assert.deepEqual(after.body, before.body);
  await closeTestServer(server);
  assert.ok(existsSync(importBaseDir), "closing both listeners leaves the upload directory to the test");
});

test("file sets resume after interruption, reject a foreign owner, and expire without publishing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-transfer-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  let now = 1;
  const uploads = createConnectionFileUploads(dir, { now: () => now, elapsed: () => now });
  const source = { connectionId: "cin_transfer", connectorId: "document-sample", ownerSubjectId: "person_a" };
  const filePath = "record.export";
  const largeSize = 8 * CONNECTION_UPLOAD_CHUNK_BYTES;
  const block = Buffer.alloc(1024 * 1024, 5);
  const largeHash = createHash("sha256");
  for (let offset = 0; offset < largeSize; offset += block.length) largeHash.update(block);
  const set = await uploads.begin(source, [{ path: filePath, size: largeSize, sha256: largeHash.digest("hex") }, fileSpec("Extras/note.txt", "x")]);
  async function* interrupted() {
    yield Buffer.from("incomplete data");
    throw new Error("connection was interrupted");
  }
  now += 6 * 86_400_000;
  await assert.rejects(uploads.append(source, set.id, 0, 0, interrupted()), /interrupted/);
  now += 2 * 86_400_000;
  await uploads.sweep(async () => true);
  const reopened = createConnectionFileUploads(dir, { now: () => now, elapsed: () => now });
  assert.equal((await reopened.status(source, set.id)).files[0]?.offset, 0);
  const other = { ...source, ownerSubjectId: "person_b" };
  await assert.rejects(reopened.status(other, set.id), { code: "upload_not_found" });
  await assert.rejects(reopened.append(other, set.id, 0, 0, interrupted()), { code: "upload_not_found" });
  await assert.rejects(reopened.complete(other, set.id), { code: "upload_not_found" });
  await assert.rejects(reopened.begin(source, [fileSpec("../outside", "x")]), { code: "upload_files_invalid" });
  async function* blocks() {
    for (let index = 0; index < CONNECTION_UPLOAD_CHUNK_BYTES / block.byteLength; index++) yield block;
  }
  for (let offset = 0; offset < largeSize; offset += CONNECTION_UPLOAD_CHUNK_BYTES) {
    const update = await reopened.append(source, set.id, 0, offset, blocks());
    assert.equal(update.files[0]?.offset, offset + CONNECTION_UPLOAD_CHUNK_BYTES);
  }
  await assert.rejects(reopened.complete(source, set.id), { code: "upload_incomplete" });
  assert.equal(await reopened.bundleForRun(source, "run_unfinished"), null);
  now += 8 * 24 * 60 * 60 * 1000;
  await reopened.sweep(async () => true);
  await assert.rejects(reopened.status(source, set.id), { code: "upload_not_found" });
});

test("publication survives restart and preserves files read by another run", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-published-files-"));
  const previousKey = process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
  process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = "fixture-publication-material";
  t.after(() => {
    rmSync(dir, { force: true, recursive: true });
    if (previousKey === undefined) delete process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
    else process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = previousKey;
  });
  let now = 1;
  const results = new Map<string, ConnectionUploadOutcome>();
  let elapsed = 1;
  let epoch = "first";
  const config = { now: () => now, elapsed: () => elapsed, bootEpoch: () => epoch, runOutcome: async (_source: unknown, id: string) => results.get(id) ?? { state: "running" } as const };
  const uploads = createConnectionFileUploads(dir, config);
  const source = { connectionId: "cin_publish", connectorId: "document-sample", ownerSubjectId: "person_a" };
  const first = await uploads.begin(source, [fileSpec("records.export", "first")]);
  await uploads.append(source, first.id, 0, 0, Readable.from([Buffer.from("first")]));

  // The process quit between publishing the directory and replacing the receipt.
  const premature = join(dir, "_connection_uploads", first.id, "published");
  mkdirSync(premature);
  writeFileSync(join(premature, "unused"), "left behind");
  const reopened = createConnectionFileUploads(dir, config);
  assert.equal(await reopened.bundleForRun(source, "premature"), null);
  const interrupted = join(dir, "_connection_uploads", first.id, "publishing");
  mkdirSync(interrupted);
  writeFileSync(join(interrupted, "partial-copy"), "part");
  await reopened.sweep(async () => true);
  assert.equal(existsSync(interrupted), false);
  assert.equal((await reopened.status(source, first.id)).files[0]?.offset, 5);
  await reopened.complete(source, first.id);
  assert.equal(existsSync(join(premature, "unused")), false);
  await reopened.submit(source, first.id, (path) => path);
  assert.equal(await reopened.bundleForRun(source, "first_check", first.id), premature);
  results.set("first_check", { state: "accepted", recordsCopied: 3 });
  assert.equal((await reopened.status(source, first.id)).records_copied, 3);
  const staging = join(dir, "_connection_uploads", first.id, "files");
  mkdirSync(staging);
  writeFileSync(join(staging, "recover"), "left after receipt");
  await reopened.complete(source, first.id);
  assert.equal(existsSync(staging), false);
  const otherSource = { ...source, connectionId: "cin_other_upload", ownerSubjectId: "person_b" };
  const other = await reopened.begin(otherSource, [fileSpec("other.export", "other")]);
  const slowStarted = deferred<void>();
  const slowFinished = deferred<void>();
  async function* slowBody() {
    slowStarted.resolve();
    await slowFinished.promise;
    yield Buffer.from("other");
  }
  const slow = reopened.append(otherSource, other.id, 0, 0, slowBody());
  await slowStarted.promise;
  try { assert.equal(await reopened.bundleForRun(source, "active_reader"), premature); }
  finally { slowFinished.resolve(); await slow; }
  results.set("active_reader", { state: "accepted" });
  assert.equal(await reopened.bundleForRun(source, "old_reader"), premature);

  const second = await reopened.begin(source, [fileSpec("records.export", "second")]);
  await reopened.append(source, second.id, 0, 0, Readable.from([Buffer.from("second")]));
  await reopened.complete(source, second.id);
  await reopened.submit(source, second.id, (path) => path);
  const competing = await reopened.begin(source, [fileSpec("records.export", "another")]);
  await reopened.append(source, competing.id, 0, 0, Readable.from([Buffer.from("another")]));
  await reopened.complete(source, competing.id);
  await reopened.submit(source, competing.id, (path) => path);
  const selected = await reopened.bundleForRun(source, "silent_reader", second.id);
  assert.equal(readFileSync(join(selected ?? "", "records.export"), "utf8"), "second");
  assert.equal((await reopened.status(source, competing.id)).run_id, null);
  assert.equal(await reopened.pendingForSource(source), competing.id);
  results.set("silent_reader", { state: "accepted" });
  assert.equal((await reopened.status(source, second.id)).state, "opened");
  assert.equal((await reopened.snapshot(source)).upload?.id, competing.id);
  assert.equal(await reopened.bundleForRun(source, "old_reader"), premature);
  assert.deepEqual((await reopened.snapshot(source)).earlier.map(({ id }) => id), [first.id]);

  // Completion order follows the claim sequence even if the wall clock jumps.
  now = -5000;
  await reopened.bundleForRun(source, "new_check", competing.id);
  results.set("new_check", { state: "accepted" });
  assert.equal((await reopened.snapshot(source)).current?.id, competing.id);
  assert.deepEqual((await reopened.snapshot(source)).earlier.map(({ id }) => id), [second.id, first.id]);

  const unused = await reopened.begin(source, [fileSpec("unused.export", "unused")]);
  await reopened.append(source, unused.id, 0, 0, Readable.from([Buffer.from("unused")]));
  await reopened.complete(source, unused.id);
  await reopened.submit(source, unused.id, (path) => path);
  const refused = await reopened.begin(source, [fileSpec("refused.export", "refused")]);
  await reopened.append(source, refused.id, 0, 0, Readable.from([Buffer.from("refused")]));
  await reopened.complete(source, refused.id);
  await reopened.submit(source, refused.id, (path) => path);
  await reopened.bundleForRun(source, "refused", refused.id);
  results.set("refused", { state: "wrong_key" });
  assert.equal((await reopened.status(source, refused.id)).state, "wrong_key");
  assert.equal(await reopened.pendingForSource(source), null, "a refusal does not select an older unused submission");
  now += 90 * 86_400_000;
  await reopened.sweep(async () => true);
  assert.equal((await reopened.status(source, unused.id)).state, "ready", "a forward clock jump cannot age an upload");
  assert.equal((await reopened.status(source, refused.id)).state, "wrong_key");
  now -= 180 * 86_400_000;
  elapsed += 8 * 86_400_000;
  epoch = "restart";
  await reopened.sweep(async () => true);
  assert.equal((await reopened.status(source, unused.id)).state, "ready", "restart starts a conservative new grace period");
  elapsed += 8 * 86_400_000;
  await reopened.sweep(async () => true);
  await assert.rejects(reopened.status(source, unused.id), { code: "upload_not_found" });
  await assert.rejects(reopened.status(source, refused.id), { code: "upload_not_found" });
  assert.deepEqual((await reopened.snapshot(source)).earlier.map(({ id }) => id), [second.id, first.id]);
  assert.equal(readFileSync(join(premature, "records.export"), "utf8"), "first");

  results.set("old_reader", { state: "accepted" });
  await reopened.activate(source, first.id);
  await reopened.discard(source, second.id);
  assert.equal((await reopened.snapshot(source)).current?.id, first.id);
  assert.deepEqual((await reopened.snapshot(source)).earlier.map(({ id }) => id), [competing.id]);
  await reopened.sweep(async () => false);
  assert.equal((await reopened.snapshot(source)).current, null);
});

test("a folder resumes at its durable part and publishes the same tree after a restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-folder-parts-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const source = { connectionId: "cin_folder_parts", connectorId: "document-sample", ownerSubjectId: "person_a" };
  const otherOwner = { ...source, ownerSubjectId: "person_b" };
  const limit = manualUploadMaxBytes();
  const config = { headroom: 0n, freeBytes: async () => BigInt(limit) + 1024n ** 3n };
  const uploads = createConnectionFileUploads(dir, config);
  await assert.rejects(uploads.beginFolder(source, 100_002, 1, "archive.export"), { code: "upload_too_many_files" });
  await assert.rejects(uploads.beginFolder(source, 2, limit + 1, "archive.export"), { code: "upload_total_too_large" });
  const atLimit = await uploads.beginFolder(source, 100_001, limit, "archive.export");
  assert.equal(atLimit.folder?.total_bytes, limit);
  await uploads.discard(source, atLimit.id);
  const primary = fileSpec("archive.export", "primary");
  const large = Buffer.alloc(CONNECTION_UPLOAD_CHUNK_BYTES + 3, 65);
  const member = fileSpec("Folder/z", large);
  const firstPage = [primary, ...Array.from({ length: 255 }, (_, i) => fileSpec(`Folder/${String(i).padStart(3, "0")}`, ""))];
  const total = primary.size + member.size;
  const upload = await uploads.beginFolder(source, firstPage.length + 1, total, primary.path);
  const body = (value: string | Buffer) => Readable.from([Buffer.from(value)]);
  const page = (files: readonly FolderFile[]) => body(JSON.stringify(files));
  const asFile = (value: unknown) => value as FolderFile;
  const authorize = async () => true;

  await uploads.appendFolderManifest(source, upload.id, 0, page(firstPage), asFile, authorize);
  const afterRestart = createConnectionFileUploads(dir, config);
  assert.equal((await afterRestart.status(source, upload.id)).folder?.manifest_index, 256);
  await assert.rejects(afterRestart.appendFolderManifest(otherOwner, upload.id, 256, page([member]), asFile, authorize), { code: "upload_not_found" });
  await assert.rejects(afterRestart.appendFolderManifest(source, upload.id, 256, page([{ ...member, path: "folder/z" }]), asFile, authorize), { code: "upload_path_invalid" });
  await afterRestart.appendFolderManifest(source, upload.id, 256, page([member]), asFile, authorize);

  const first = await afterRestart.appendFolderPart(source, upload.id, 0, 0, body("primary"), authorize);
  assert.equal(first.folder?.index, 256);
  assert.equal(first.files.length, 0, "the receipt does not contain a list of files");
  await assert.rejects(afterRestart.appendFolderPart(source, upload.id, 0, 0, body("primary"), authorize), { code: "upload_offset_mismatch" });
  const second = await afterRestart.appendFolderPart(source, upload.id, 256, 0, body(large.subarray(0, CONNECTION_UPLOAD_CHUNK_BYTES)), authorize);
  assert.equal(second.folder?.offset, CONNECTION_UPLOAD_CHUNK_BYTES);
  await assert.rejects(afterRestart.appendFolderPart(source, upload.id, 256, CONNECTION_UPLOAD_CHUNK_BYTES, body("A"), authorize), { code: "upload_incomplete" });
  const resumed = createConnectionFileUploads(dir, config);
  const set = join(dir, "_connection_uploads", upload.id);
  writeFileSync(join(set, "files", "Folder", "z"), "unacknowledged bytes", { flag: "a" });
  assert.equal((await resumed.snapshot(source)).stored_bytes, total - 3);
  await resumed.appendFolderPart(source, upload.id, 256, CONNECTION_UPLOAD_CHUNK_BYTES, body("AAA"), authorize);
  // The answer to the last part can be lost. The page sends it again and must learn that it has arrived.
  await assert.rejects(resumed.appendFolderPart(source, upload.id, 256, CONNECTION_UPLOAD_CHUNK_BYTES, body("AAA"), authorize), { code: "upload_offset_mismatch" });
  const { index: end, offset: endOffset } = (await resumed.status(source, upload.id)).folder!;
  await assert.rejects(resumed.appendFolderPart(source, upload.id, end, endOffset, body("more"), authorize), { code: "upload_not_writable" });

  renameSync(join(set, "files"), join(set, "published"));
  assert.equal((await resumed.complete(source, upload.id)).state, "complete");
  assert.deepEqual(readFileSync(join(set, "published", "Folder", "z")), large);
  assert.equal(readFileSync(join(set, "published", "Folder", "000")).length, 0);
  assert.equal(existsSync(join(set, "manifest")), false);
  assert.equal((await resumed.snapshot(source)).stored_bytes, total);
  await resumed.discard(source, upload.id);
  assert.equal(existsSync(set), false);
});

test("leaving out the current folder member drops its partial bytes and preserves the next member", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-folder-omit-part-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const source = { connectionId: "cin_folder_omit", connectorId: "document-sample", ownerSubjectId: "person_a" };
  const uploads = createConnectionFileUploads(dir, { headroom: 0n, freeBytes: async () => 1024n ** 3n });
  const big = Buffer.alloc(CONNECTION_UPLOAD_CHUNK_BYTES, 65);
  const files = [fileSpec("archive.export", "key"), fileSpec("Extras/a", big), fileSpec("Extras/z", "keep")];
  const set = await uploads.beginFolder(source, files.length, big.length + 7, "archive.export");
  const body = (value: string | Buffer) => Readable.from([Buffer.from(value)]);
  const owner = async () => true;
  await uploads.appendFolderManifest(source, set.id, 0, body(JSON.stringify(files)), (value) => value as FolderFile, owner);
  await assert.rejects(uploads.omitFolderFiles(source, set.id, 0, [0], owner), { code: "upload_primary_required" });
  await uploads.appendFolderPart(source, set.id, 0, 0, body(Buffer.concat([Buffer.from("key"), big.subarray(3)])), owner);
  const resumed = createConnectionFileUploads(dir, { headroom: 0n, freeBytes: async () => 1024n ** 3n });
  const after = await resumed.omitFolderFiles(source, set.id, 0, [1], owner);
  assert.equal(after.folder?.index, 2);
  assert.equal(after.folder?.offset, 0);
  assert.equal(after.folder?.received_bytes, 3);
  const directory = join(dir, "_connection_uploads", set.id);
  assert.equal(existsSync(join(directory, "files", "Extras", "a")), false);
  await resumed.appendFolderPart(source, set.id, 2, 0, body("keep"), owner);
  const receipt = await resumed.complete(source, set.id);
  assert.equal(receipt.skipped_files, 1);
  assert.equal(readFileSync(join(directory, "published", "Extras", "z"), "utf8"), "keep");
  assert.equal(existsSync(join(directory, "published", "Extras", "a")), false);
});

test("a large folder file is verified before publication instead of in its last part", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-folder-large-file-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const source = { connectionId: "cin_large_folder_file", connectorId: "document-sample", ownerSubjectId: "person_a" };
  const uploads = createConnectionFileUploads(dir, { headroom: 0n, freeBytes: async () => 1024n ** 3n });
  const first = { ...fileSpec("archive.export", "wrong checksum"), size: CONNECTION_UPLOAD_INLINE_DIGEST_BYTES + 1 };
  const set = await uploads.beginFolder(source, 2, first.size, first.path);
  const body = (value: Buffer) => Readable.from([value]);
  const manifest = Buffer.from(JSON.stringify([first, fileSpec("Extras/empty", "")]));
  const authorize = async () => true;
  const listed = await uploads.appendFolderManifest(source, set.id, 0, body(manifest), (value) => value as FolderFile, authorize);
  assert.equal(listed.folder?.verify_large_files, true);
  const block = Buffer.alloc(CONNECTION_UPLOAD_CHUNK_BYTES);
  for (let offset = 0; offset < first.size; offset += block.byteLength) {
    const part = block.subarray(0, Math.min(block.byteLength, first.size - offset));
    await uploads.appendFolderPart(source, set.id, 0, offset, body(part), authorize);
  }
  assert.equal((await uploads.status(source, set.id)).folder?.index, 2);
  await assert.rejects(uploads.complete(source, set.id), { code: "upload_content_mismatch", message: /archive.export/ });
  assert.equal((await uploads.status(source, set.id)).state, "invalid");
  assert.equal(existsSync(join(dir, "_connection_uploads", set.id, "published")), false);
});

test("a ZIP refuses expansion beyond the remaining space budget before writing members", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-zip-budget-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const archive = join(dir, "extras.zip");
  const destination = join(dir, "published");
  writeFileSync(archive, ZIP_WITH_FILE);
  await assert.rejects(unpackConnectionUploadZip({ archive, destination, reservedName: "records.export", maxBytes: 4,
    reserve: async () => assert.fail("a refused ZIP should not reserve disk for extraction") }), { code: "upload_zip_expansion_too_large" });
  assert.equal(existsSync(destination), false);
});

test("changed content, unsafe archives, source removal, and disk exhaustion leave files unreadable", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-unreadable-files-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  let free = 10_000_000n;
  const uploads = createConnectionFileUploads(dir, { headroom: 1_000_000n, freeBytes: async () => free });
  const source = { connectionId: "cin_bad_file", connectorId: "document-sample", ownerSubjectId: "person_a" };
  const bytes = (value: string | Buffer) => Readable.from([Buffer.from(value)]);
  const sameName = fileSpec("records.export", "abcd");
  const set = await uploads.begin(source, [sameName]);
  await uploads.append(source, set.id, 0, 0, bytes("ab"));
  await uploads.append(source, set.id, 0, 2, bytes("xy"));
  await assert.rejects(uploads.complete(source, set.id), { code: "upload_content_mismatch" });
  assert.equal(await uploads.bundleForRun(source, "corrupt"), null);
  await uploads.discard(source, set.id);
  const noFolder = Buffer.from(ZIP_WITH_FILE);
  const memberName = Buffer.from("Extras/example.txt");
  const rootName = Buffer.from("example-nofold.txt");
  assert.equal(rootName.length, memberName.length);
  rootName.copy(noFolder, noFolder.indexOf(memberName));
  rootName.copy(noFolder, noFolder.indexOf(memberName));
  const badArchives = [
    { archive: noFolder, code: "upload_zip_folder_required" },
    { archive: ZIP_WITH_LINK, code: "upload_zip_special_entry" },
    { archive: ZIP_WITH_TRAVERSAL, code: "upload_path_invalid" },
    { archive: Buffer.from("cut short"), code: "upload_zip_damaged" },
  ];
  for (const { archive, code } of badArchives) {
    const candidate = await uploads.begin(source, [sameName, fileSpec("extras.zip", archive, true)]);
    await uploads.append(source, candidate.id, 0, 0, bytes("abcd"));
    await uploads.append(source, candidate.id, 1, 0, bytes(archive));
    await assert.rejects(uploads.complete(source, candidate.id), { code });
    await uploads.discard(source, candidate.id);
  }
  for (const path of ["CON.txt", "Extras//bad", `Extras/${"a".repeat(256)}`, "Extras/\u202efile"]) {
    await assert.rejects(uploads.begin(source, [fileSpec(path, "x")]), { code: "upload_files_invalid" });
  }
  const removed = await uploads.begin(source, [sameName]);
  await assert.rejects(uploads.append(source, removed.id, 0, 0, bytes("abcd"), async () => false), { code: "upload_source_not_found" });
  await assert.rejects(uploads.status(source, removed.id), { code: "upload_not_found" });
  const removedBeforePublish = await uploads.begin(source, [sameName]);
  await uploads.append(source, removedBeforePublish.id, 0, 0, bytes("abcd"));
  await assert.rejects(uploads.complete(source, removedBeforePublish.id, async () => false), { code: "upload_source_not_found" });
  await assert.rejects(uploads.status(source, removedBeforePublish.id), { code: "upload_not_found" });
  const noRoom = await uploads.begin(source, [sameName]);
  free = 999_999n;
  await assert.rejects(uploads.append(source, noRoom.id, 0, 0, bytes("abcd")), { code: "upload_disk_full" });
  assert.equal((await uploads.status(source, noRoom.id)).files[0]?.offset, 0);
});

test("ZIP upload omits an oversized entry while still validating all its bytes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-zip-omission-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const uploads = createConnectionFileUploads(dir);
  const source = { connectionId: "cin_zip", connectorId: "document-sample", ownerSubjectId: "person_a" };
  // Deflated text members: large.txt has five bytes and small.txt has two.
  const archive = Buffer.from("UEsDBBQAAAAIAAAAIQC+KWtZBwAAAAUAAAAQAAAARXh0cmFzL2xhcmdlLnR4dMtJLEpPBQBQSwMEFAAAAAgAAAAhAEfd3HkEAAAAAgAAABAAAABFeHRyYXMvc21hbGwudHh0y88GAFBLAQIUAxQAAAAIAAAAIQC+KWtZBwAAAAUAAAAQAAAAAAAAAAAAAACAAQAAAABFeHRyYXMvbGFyZ2UudHh0UEsBAhQDFAAAAAgAAAAhAEfd3HkEAAAAAgAAABAAAAAAAAAAAAAAAIABNQAAAEV4dHJhcy9zbWFsbC50eHRQSwUGAAAAAAIAAgB8AAAAZwAAAAAA", "base64");
  async function upload(zip: Buffer) {
    const receipt = await uploads.begin(source, [fileSpec("records.export", "abcd"), fileSpec("extras.zip", zip, true)]);
    await uploads.append(source, receipt.id, 0, 0, Readable.from([Buffer.from("abcd")]));
    await uploads.append(source, receipt.id, 1, 0, Readable.from([zip]));
    return receipt.id;
  }
  const id = await upload(archive);
  await assert.rejects(uploads.complete(source, id, undefined, 3), { code: "upload_file_too_large", message: /records\.export/ });
  const result = await uploads.complete(source, id, undefined, 4);
  assert.equal(result.oversized_files, 1);
  assert.equal(result.skipped_files, 1);
  const saved = join(dir, "_connection_uploads", id, "published");
  assert.equal(readFileSync(join(saved, "records.export"), "utf8"), "abcd");
  assert.equal(readFileSync(join(saved, "Extras/small.txt"), "utf8"), "ok");
  assert.equal(existsSync(join(saved, "Extras/large.txt")), false);
  await uploads.discard(source, id);

  const corrupt = Buffer.from(ZIP_WITH_FILE);
  const dataOffset = 30 + corrupt.readUInt16LE(26);
  corrupt[dataOffset] = corrupt.readUInt8(dataOffset) ^ 1;
  const damaged = await upload(corrupt);
  await assert.rejects(uploads.complete(source, damaged, undefined, 4), { code: "upload_zip_damaged" });
  assert.equal(existsSync(join(dir, "_connection_uploads", damaged, "published")), false);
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

test("disconnect waits for a claim but removes every unused or settled file state", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-file-disconnect-"));
  const previousKey = process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
  process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = "fixture-disconnect-material";
  t.after(() => {
    rmSync(dir, { force: true, recursive: true });
    if (previousKey === undefined) delete process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
    else process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = previousKey;
  });
  const results = new Map<string, ConnectionUploadOutcome>();
  const uploads = createConnectionFileUploads(dir, { runOutcome: async (_source, runId) => results.get(runId) ?? { state: "running" } });
  for (const state of ["uploading", "complete", "ready", "claimed", "wrong_key", "retry_needed", "opened"] as const) {
    const source = { connectionId: `cin_${state}`, connectorId: "document-sample", ownerSubjectId: "person_a" };
    const set = await uploads.begin(source, [fileSpec("records.export", "record")]);
    if (state !== "uploading") {
      await uploads.append(source, set.id, 0, 0, Readable.from([Buffer.from("record")]));
      await uploads.complete(source, set.id);
      if (state !== "complete") await uploads.submit(source, set.id, (directory) => directory);
    }
    if (state === "claimed" || state === "wrong_key" || state === "retry_needed" || state === "opened") {
      await uploads.bundleForRun(source, state, set.id);
      if (state === "opened") results.set(state, { state: "accepted" });
      else if (state !== "claimed") results.set(state, { state });
    }
    await uploads.sweep(async () => false);
    if (state === "claimed") {
      assert.equal((await uploads.status(source, set.id)).run_id, state);
      results.set(state, { state: "retry_needed" });
      await uploads.sweep(async () => false);
    }
    await assert.rejects(uploads.status(source, set.id), { code: "upload_not_found" });
  }
});

function deflatedZipMember(path: string, contents: Buffer): Buffer {
  const name = Buffer.from(path);
  const data = deflateRawSync(contents);
  const crc = crc32(contents);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(contents.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  local.copy(central, 6, 4);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}

const uploadStoreUrl = new URL("../server/connection-file-uploads.ts", import.meta.url).href;
const uploadServerUrl = new URL("../server/index.ts", import.meta.url).href;
const closeServerUrl = new URL("./helpers/close-test-server.ts", import.meta.url).href;

test("a deep ZIP saves, retries and cleans up under a low open-file limit", { skip: process.platform !== "linux" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-deep-upload-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = `${"d/".repeat(300)}file.txt`;
  writeFileSync(join(dir, "fixture.zip"), deflatedZipMember(path, Buffer.from("ok")));
  const script = `
    import assert from "node:assert/strict";
    import { createHash } from "node:crypto";
    import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
    import { join } from "node:path";
    import { Readable } from "node:stream";
    import { createConnectionFileUploads } from ${JSON.stringify(uploadStoreUrl)};
    import { connectionUploads, startServer } from ${JSON.stringify(uploadServerUrl)};
    import { closeTestServer } from ${JSON.stringify(closeServerUrl)};
    const dir = ${JSON.stringify(dir)};
    const source = { connectionId: "retired-source", connectorId: "fixture", ownerSubjectId: "owner_local" };
    const uploads = createConnectionFileUploads(dir);
    const archive = readFileSync(join(dir, "fixture.zip"));
    const primary = Buffer.from("a");
    const file = (path, data) => ({ path, size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
    const root = join(dir, "_connection_uploads");
    async function stage(owner = source) {
      const set = await uploads.begin(owner, [file("primary.txt", primary), { ...file("files.zip", archive), archive: true }]);
      await uploads.append(owner, set.id, 0, 0, Readable.from([primary]));
      await uploads.append(owner, set.id, 1, 0, Readable.from([archive]));
      return set.id;
    }
    const id = await stage();
    const saved = join(root, id);
    const receipt = readFileSync(join(saved, "upload.json"));
    await uploads.complete(source, id);
    assert.equal(readFileSync(join(saved, "published", ${JSON.stringify(path)}), "utf8"), "ok");
    // A previous attempt can leave a complete tree before switching the receipt.
    writeFileSync(join(saved, "upload.json"), receipt);
    mkdirSync(join(saved, "files"));
    writeFileSync(join(saved, "files", "primary.txt"), primary);
    writeFileSync(join(saved, "folder.zip"), archive);
    await uploads.complete(source, id);
    const legacy = JSON.parse(readFileSync(join(saved, "upload.json"), "utf8"));
    delete legacy.publishedBytes;
    writeFileSync(join(saved, "upload.json"), JSON.stringify(legacy));
    for (let i = 0; i < 140; i++) {
      const extra = join(saved, "published", "wide-" + i);
      mkdirSync(extra);
      writeFileSync(join(extra, "file"), "x");
    }
    assert.equal((await uploads.snapshot(source)).stored_bytes, 143);
    await uploads.discard(source, id);
    assert.equal(existsSync(saved), false);

    const retired = await stage();
    await uploads.complete(source, retired);
    // A second saved set with an unreadable receipt exercises startup's
    // independent cleanup and the retry used by the periodic sweep.
    const blocked = await stage({ ...source, connectionId: "blocked-source" });
    const metadata = join(root, blocked, "upload.json");
    renameSync(metadata, metadata + ".saved");
    mkdirSync(metadata);
    const warnings = [];
    const logger = { level: "warn", info() {}, debug() {}, error() {}, fatal() {}, trace() {},
      warn(...args) { warnings.push(args); }, child() { return this; } };
    const server = await startServer({ asPort: 0, rsPort: 0, dbPath: join(dir, "db.sqlite"),
      importBaseDir: dir, storageBackend: "sqlite", autoEnrollEligibleSchedules: false, quiet: true, logger });
    try {
      assert.ok(server.asPort > 0);
      assert.equal(existsSync(join(root, retired)), false);
      assert.ok(warnings.some((args) => args.includes("file upload cleanup failed and will be retried")));
      const { rmdirSync } = await import("node:fs");
      rmdirSync(metadata);
      renameSync(metadata + ".saved", metadata);
      await connectionUploads(dir).sweep(async () => false);
      assert.equal(existsSync(join(root, blocked)), false);
    } finally {
      await closeTestServer(server);
    }
  `;
  await promisify(execFile)("bash", ["-c", 'ulimit -n 96 && exec "$@"', "upload-test", process.execPath, "--import", "tsx", "--input-type=module", "-e", script]);
});

test("restart releases an interrupted ZIP reservation and keeps the upload retryable", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-zip-interrupted-"));
  const dbPath = join(dir, "db.sqlite");
  const source = { connectionId: "still-owned", connectorId: FILE_ONLY, ownerSubjectId: "owner_local" };
  const savedSource = { ...source, connectionId: "earlier-source" };
  const serverOptions = { asPort: 0, rsPort: 0, dbPath, importBaseDir: dir, storageBackend: "sqlite" as const,
    autoEnrollEligibleSchedules: false, quiet: true };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = await startServer(serverOptions);
  try {
    await registerConnector(fileOnlyManifest());
    for (const owner of [source, savedSource]) {
      await createRequestConnectorInstanceStore().upsert({
        connectorId: owner.connectorId, connectorInstanceId: owner.connectionId, ownerSubjectId: owner.ownerSubjectId,
        displayName: owner.connectionId, sourceBinding: { kind: "browser_collector" }, sourceBindingKey: owner.connectionId,
        sourceKind: "account", status: "paused", createdAt: NOW, updatedAt: NOW,
      });
    }
  } finally {
    await closeTestServer(first);
  }
  const archive = deflatedZipMember("Extras/file.txt", Buffer.alloc(6 * 1024 * 1024, "a"));
  writeFileSync(join(dir, "fixture.zip"), archive);
  const limits = { headroom: 0n, freeBytes: async () => 10n * 1024n ** 2n };
  const uploads = createConnectionFileUploads(dir, limits);
  const body = (value: string | Buffer) => Readable.from([Buffer.from(value)]);
  const existing = await uploads.begin(savedSource, [fileSpec("local.snapshot", "already saved")]);
  await uploads.append(savedSource, existing.id, 0, 0, body("already saved"));
  await uploads.complete(savedSource, existing.id);
  const set = await uploads.begin(source, [fileSpec("local.snapshot", "p"), fileSpec("files.zip", archive, true)]);
  await uploads.append(source, set.id, 0, 0, body("p"));
  await uploads.append(source, set.id, 1, 0, body(archive));
  const folder = join(dir, "_connection_uploads", set.id);
  const metadata = join(folder, "upload.json");
  const child = `
    import assert from "node:assert/strict";
    import { readFileSync, watch } from "node:fs";
    import { createConnectionFileUploads } from ${JSON.stringify(uploadStoreUrl)};
    const uploads = createConnectionFileUploads(${JSON.stringify(dir)}, { headroom: 0n, freeBytes: async () => {
      watch(${JSON.stringify(join(folder, "publishing"))}, (_event, name) => {
        if (name !== "Extras") return;
        const receipt = JSON.parse(readFileSync(${JSON.stringify(metadata)}, "utf8"));
        assert.equal(receipt.expansionBytes, 6 * 1024 * 1024);
        process.kill(process.pid, "SIGKILL");
      });
      return 10n * 1024n ** 2n;
    } });
    await uploads.complete(${JSON.stringify(source)}, ${JSON.stringify(set.id)});
    throw new Error("The unpack stopped without the crash fixture firing");
  `;
  await assert.rejects(promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", child]), { signal: "SIGKILL" });
  assert.equal(JSON.parse(readFileSync(metadata, "utf8")).expansionBytes, 6 * 1024 * 1024);
  writeFileSync(join(folder, "zip-paths.sqlite"), "scratch left by an interrupted index build");
  const second = await startServer(serverOptions);
  try {
    const other = await uploads.begin({ ...source, connectionId: "new-source" }, [{ ...fileSpec("other.snapshot", "x"), size: 5 * 1024 * 1024 }]);
    await uploads.discard({ ...source, connectionId: "new-source" }, other.id);
    assert.equal(existsSync(join(folder, "publishing")), false);
    assert.equal(existsSync(join(folder, "zip-paths.sqlite")), false);
    assert.equal((await uploads.status(source, set.id)).state, "uploading");
    assert.equal(readFileSync(join(dir, "_connection_uploads", existing.id, "published", "local.snapshot"), "utf8"), "already saved");
    const tight = createConnectionFileUploads(dir, { headroom: 0n, freeBytes: async () => 5n * 1024n ** 2n });
    await assert.rejects(tight.complete(source, set.id), { code: "upload_disk_full" });
    await uploads.complete(source, set.id);
    assert.equal(readFileSync(join(folder, "published", "Extras", "file.txt")).length, 6 * 1024 * 1024);
  } finally {
    await closeTestServer(second);
  }
});

test("the upload sweeper passes only the redacted error fields to its logger", () => {
  const server = readFileSync(new URL("../server/index.ts", import.meta.url), "utf8");
  assert.match(server, /logger\.warn\(describeErrorForLog\(err\), "manual upload cleanup failed"\)/);
});

test("two different sources can begin while the first briefly holds the reservation lock", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-concurrent-begins-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const entered = deferred<void>();
  const release = deferred<void>();
  let checks = 0;
  const uploads = createConnectionFileUploads(dir, { headroom: 0n, freeBytes: async () => {
    if (++checks === 1) { entered.resolve(); await release.promise; }
    return 1024n ** 3n;
  } });
  const first = { connectorId: "archive", connectionId: "first", ownerSubjectId: "owner" };
  const second = { ...first, connectionId: "second" };
  const files = [fileSpec("backup.db", "backup")];
  const starting = uploads.begin(first, files);
  await entered.promise;
  const following = uploads.begin(second, files);
  const timer = setTimeout(() => release.resolve(), 40);
  try {
    const results = await Promise.all([starting, following]);
    assert.notEqual(results[0].id, results[1].id);
  } finally {
    clearTimeout(timer);
    release.resolve();
  }
});

test("a folder and a ZIP can reuse a backup when the filesystem refuses hard links", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-link-refused-"));
  const priorKey = process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
  process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = "synthetic-copy-test-key";
  t.after(() => {
    rmSync(dir, { force: true, recursive: true });
    if (priorKey === undefined) delete process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
    else process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = priorKey;
  });
  const source = { connectionId: "cin_copy", connectorId: "archive", ownerSubjectId: "owner" };
  let available = 1_000_000n;
  const config = { headroom: 0n, freeBytes: async () => available,
    runOutcome: async (): Promise<ConnectionUploadOutcome> => ({ state: "accepted" }) };
  const staging = createConnectionFileUploads(dir, config);
  const primary = fileSpec("backup.db", "invented backup");
  const member = fileSpec("Assets/item.txt", "media");
  const zip = fileSpec("archive.zip", ZIP_WITH_FILE, true);
  const body = (value: string | Buffer) => Readable.from([Buffer.from(value)]);
  const saved = await staging.begin(source, [primary]);
  await staging.append(source, saved.id, 0, 0, body("invented backup"));
  await staging.complete(source, saved.id);
  const bundle = (_fields: unknown, folder: string) => JSON.stringify({ folder });
  await staging.submit(source, saved.id, (folder) => bundle({}, folder));
  await staging.bundleForRun(source, "run_opened", saved.id);
  assert.equal((await staging.status(source, saved.id)).state, "opened");

  let refusedLinks = 0;
  const copying = deferred<void>();
  const finishCopy = deferred<void>();
  let holdCopy = true;
  const uploads = createConnectionFileUploads(dir, { ...config, copyUploadFile: async (from, to) => {
    if (holdCopy) {
      holdCopy = false;
      copying.resolve();
      await finishCopy.promise;
    }
    const { copyFile } = await import("node:fs/promises");
    await copyFile(from, to);
  }, linkUploadFile: async () => {
    refusedLinks++;
    throw Object.assign(new Error("filesystem does not support links"), { code: "EOPNOTSUPP" });
  } });
  const authorize = async () => true;
  available = BigInt(member.size);
  await assert.rejects(uploads.beginWithSavedPrimary(source, { count: 1, total: member.size }, "folder",
    () => true, bundle, authorize, saved.id), { code: "upload_disk_full", details: { bytes_needed: member.size + primary.size } });
  available = 1_000_000n;
  const pendingReuse = uploads.beginWithSavedPrimary(source, { count: 1, total: member.size }, "folder", () => true, bundle, authorize, saved.id);
  await copying.promise;
  try {
    const different = { ...source, connectionId: "other" };
    await uploads.begin(different, [primary]);
    await assert.rejects(uploads.begin(source, [primary]), { code: "upload_selection_conflict" });
    assert.equal((await uploads.snapshot(source)).upload?.id, saved.id);
  } finally {
    finishCopy.resolve();
    await uploads.discard(source, (await pendingReuse).id);
  }
  for (const selection of [{ count: 1, total: member.size }, { archive: zip }]) {
    const receipt = await uploads.beginWithSavedPrimary(source, selection, "folder", () => true, bundle, authorize, saved.id);
    if ("archive" in selection) {
      await uploads.append(source, receipt.id, 1, 0, body(ZIP_WITH_FILE));
    } else {
      await uploads.appendFolderManifest(source, receipt.id, 0, body(JSON.stringify([member])), (value) => value as FolderFile, authorize);
      await uploads.appendFolderPart(source, receipt.id, 0, 0, body("media"), authorize);
    }
    await uploads.complete(source, receipt.id);
    const published = join(dir, "_connection_uploads", receipt.id, "published");
    assert.equal(readFileSync(join(published, primary.path), "utf8"), "invented backup");
    assert.equal(readFileSync(join(published, "archive" in selection ? "Extras/example.txt" : member.path), "utf8"),
      "archive" in selection ? "extra" : "media");
    await uploads.discard(source, receipt.id);
  }
  assert.ok(refusedLinks >= 4, "the copy path must be tested at staging and ZIP publication");
});
