// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** `pdpp owner-agent export` against a live scratch server: it says "complete" only when nothing is missing. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { closeHttpServer } from "./helpers/close-test-server.ts";
import { makeReferenceBlobUploader } from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import { exec, referenceQueries } from "../lib/db.ts";
import { postgresPersistContentAddressedBlob } from "../server/postgres-records.ts";
import { createRunBlobUploadCredentialRegistry } from "../server/run-blob-upload-credentials.ts";
import { getDb } from "../server/db.ts";
import { clearBlobPieceBatch, startBlobCleanup } from "../server/stores/blob-pieces.ts";
import { deleteAllRecords, deleteConnectionRecordRowsPostgres, deleteConnectionRecordRowsSqlite, deleteRecord } from "../server/records.ts";
import { isPostgresStorageBackend, postgresBulkQuery, postgresQuery, withPostgresTransaction } from "../server/postgres-storage.ts";
import type { ExportContents } from "../vendor/cli/src/owner-agent/export.ts";
import { runOwnerAgent } from "../vendor/cli/src/owner-agent/command.ts";
import { CONNECTOR_ID, type Fixture, INTERNAL_A, INTERNAL_B, ingestRecord, makeFixture, OWNER_SUBJECT, OWNER_TOKEN } from "./helpers/pairwise-rs-read-fixture.ts";

const BYTES = Buffer.from("made-up attached file");
const SHA = createHash("sha256").update(BYTES).digest("hex");
const BLOB_ID = `blob_sha256_${SHA}`;
const MANY = 250;

const put = (instance: string, stream: string, key: string, data: Record<string, unknown>, op?: "delete") =>
  ingestRecord(
    { connector_id: CONNECTOR_ID, connector_instance_id: instance },
    { data: { id: key, ...data }, emitted_at: "2026-03-03T00:00:00Z", key, stream, ...(op ? { op } : {}) } as Parameters<typeof ingestRecord>[1]
  );

/** Two connections. The first has more than two pages of one kind, a deleted record and an attached file. */
async function setUp(t: TestContext): Promise<{ dir: string; fx: Fixture }> {
  const fx = await makeFixture(t, { withBlobStream: true });
  for (let n = 0; n < MANY; n += 1) await put(INTERNAL_A, "parents", `made-up-${n}`, { name: `Made up ${n}` });
  await put(INTERNAL_A, "parents", "gone", { name: "deleted later" });
  await put(INTERNAL_A, "parents", "gone", {}, "delete");
  if (isPostgresStorageBackend()) {
    await postgresPersistContentAddressedBlob({
      connectorId: CONNECTOR_ID, connectorInstanceId: INTERNAL_A, data: BYTES, mimeType: "text/plain", recordKey: "file-1", stream: "attachments",
    });
  } else {
    exec(referenceQueries.blobsInsertBlob, [BLOB_ID, CONNECTOR_ID, INTERNAL_A, "attachments", "file-1", "text/plain", BYTES.length, SHA, BYTES]);
    exec(referenceQueries.blobsInsertBinding, [BLOB_ID, CONNECTOR_ID, INTERNAL_A, "attachments", "file-1"]);
  }
  await put(INTERNAL_A, "attachments", "file-1", { blob_ref: { blob_id: BLOB_ID, mime_type: "text/plain", size_bytes: BYTES.length } });
  const dir = await mkdtemp(join(tmpdir(), "pdpp-export-live-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  await writeFile(join(dir, "credential.json"), JSON.stringify({ access_token: OWNER_TOKEN, resource: fx.rsUrl }));
  return { dir, fx };
}

type Answer = (path: string, ask: () => Promise<Response>) => Promise<Response>;
async function runExport(dir: string, name: string, answer: Answer = (_path, ask) => ask()) {
  const to = join(dir, name);
  let stdout = "";
  let stderr = "";
  const waits: number[] = [];
  const asked: string[] = [];
  const code = await runOwnerAgent(
    ["export", "--to", to, "--credential-file", join(dir, "credential.json")],
    {
      stderr: { write: (chunk: string) => { stderr += chunk; return true; } } as never,
      stdout: { write: (chunk: string) => { stdout += chunk; return true; } } as never,
    },
    {
      fetch: ((url: string, init?: RequestInit) => {
        const { pathname, search } = new URL(url);
        asked.push(pathname + search);
        return answer(pathname + search, () => fetch(url, init));
      }) as typeof fetch,
      sleep: async (ms) => { waits.push(ms); },
    }
  );
  const files = await readdir(to, { recursive: true }).catch(() => [] as string[]);
  const contents = files.includes("contents.json") ? (JSON.parse(await readFile(join(to, "contents.json"), "utf8")) as ExportContents) : null;
  return { asked, code, contents, files, stderr, stdout, to, waits };
}
const lines = async (path: string) => (await readFile(path, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line) as { data: { id: string }; id: string });
const isPageOf = (path: string, kind: string) => path.startsWith(`/v1/streams/${kind}/records?`) && !path.includes("count=");

test("everything of every connection is written, and the numbers agree with the server's own", async (t) => {
  const { dir } = await setUp(t);
  const run = await runExport(dir, "all");
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.ok(run.contents?.complete);
  assert.equal(run.files.includes("INCOMPLETE.txt"), false);
  assert.equal(run.files.some((file) => file.endsWith(".partial")), false);

  const of = (id: string) => run.contents?.sources.find((source) => source.connection_id === id);
  const parents = of(INTERNAL_A)?.kinds.find((kind) => kind.kind === "parents");
  assert.equal(parents?.records, MANY + 1);
  assert.equal(parents?.on_server, MANY + 1);
  const rows = await lines(join(run.to, parents?.path as string));
  assert.deepEqual(new Set(rows.map((row) => row.id)), new Set(["parent-a", ...Array.from({ length: MANY }, (_, n) => `made-up-${n}`)]));
  // Equal keys in two connections are two records, each in the files of its own connection.
  for (const [id, name] of [[INTERNAL_A, "application A"], [INTERNAL_B, "application B"]] as const) {
    const artists = of(id)?.kinds.find((kind) => kind.kind === "top_artists");
    const shared = (await lines(join(run.to, artists?.path as string))).find((row) => row.id === "shared");
    assert.equal((shared?.data as { name?: string }).name, name);
  }
  // A kind without records is named, without a file.
  assert.deepEqual(of(INTERNAL_B)?.kinds.find((kind) => kind.kind === "attachments"), { kind: "attachments", on_server: 0, records: 0 });
  // The attached file, byte for byte.
  const [file] = of(INTERNAL_A)?.files ?? [];
  assert.equal(file?.sha256, SHA);
  assert.deepEqual(await readFile(join(run.to, file?.path as string)), BYTES);
  // What the list of contents says of each file is true.
  for (const kind of run.contents.sources.flatMap((source) => source.kinds)) {
    if (!kind.path) continue;
    const data = await readFile(join(run.to, kind.path));
    assert.equal(kind.bytes, data.length);
    assert.equal(kind.sha256, createHash("sha256").update(data).digest("hex"));
  }
  assert.match(run.stdout, new RegExp(`parents: ${MANY + 1} of ${MANY + 1}\n`));
  assert.match(run.stdout, /Complete: /);
  assert.doesNotMatch(run.stdout + run.stderr + JSON.stringify(run.contents), new RegExp(OWNER_TOKEN));
  if (process.platform !== "win32") {
    for (const path of ["", ...run.files]) assert.equal((await stat(join(run.to, path))).mode & 0o077, 0, path);
  }
});

test("a server that stops in the middle leaves an export that says so, and keeps what was written", async (t) => {
  const { dir } = await setUp(t);
  let pages = 0;
  const run = await runExport(dir, "stopped", (path, ask) => {
    if (isPageOf(path, "parents")) pages += 1;
    return pages > 1 ? Promise.reject(new Error("connection refused")) : ask();
  });
  assert.equal(run.code, 7);
  assert.equal(run.contents?.complete, false);
  assert.ok(run.files.includes("INCOMPLETE.txt"));
  assert.match(run.stdout, /NOT COMPLETE/);
  assert.doesNotMatch(run.stdout, /Complete: /);
  assert.match(run.stdout, /parents: The server cannot be reached/);
  assert.equal(run.files.some((file) => file.endsWith("parents.jsonl")), false, "half a kind does not look like a whole one");
  assert.ok(run.files.some((file) => file.endsWith("top_artists.jsonl")), "what was read before stays");
});

test("a short pause of the server costs nothing", async (t) => {
  const { dir } = await setUp(t);
  const refused = new Set<string>();
  const run = await runExport(dir, "pause", (path, ask) => {
    if (refused.has(path)) return ask();
    refused.add(path);
    return Promise.resolve(new Response("{}", { headers: { "retry-after": "2" }, status: refused.size % 2 ? 429 : 503 }));
  });
  assert.equal(run.code, 0, run.stdout);
  assert.ok(run.waits.length > 0 && run.waits.every((ms) => ms === 2000));
});

test("a record that comes while a kind is read is in the export", async (t) => {
  const { dir } = await setUp(t);
  let pages = 0;
  const run = await runExport(dir, "moving", async (path, ask) => {
    const answer = await ask();
    if (isPageOf(path, "parents") && (pages += 1) === 1) await put(INTERNAL_A, "parents", "late", { name: "came late" });
    return answer;
  });
  assert.equal(run.code, 0, run.stdout);
  const parents = run.contents?.sources.flatMap((source) => source.kinds).find((kind) => kind.kind === "parents" && kind.records > 0);
  assert.equal(parents?.records, MANY + 2);
  const ids = (await lines(join(run.to, parents?.path as string))).map((row) => row.id);
  assert.ok(ids.includes("late"));
  assert.equal(new Set(ids).size, ids.length, "nothing twice");
});

test("a server that holds more than it gives makes the export incomplete", async (t) => {
  const { dir } = await setUp(t);
  const run = await runExport(dir, "short", async (path, ask) => {
    const answer = await ask();
    if (!isPageOf(path, "parents")) return answer;
    const body = (await answer.json()) as { data: unknown[] };
    return Response.json({ ...body, data: body.data.slice(1) });
  });
  assert.equal(run.code, 7);
  assert.match(run.stdout, new RegExp(`parents: The server says it holds ${MANY + 1} records, but ${MANY + 1 - 3} could be read`));
});

test("a server that cannot count is told as such", async (t) => {
  const { dir } = await setUp(t);
  const run = await runExport(dir, "uncounted", async (path, ask) => {
    const answer = await ask();
    if (!path.includes("count=exact")) return answer;
    return Response.json({ ...((await answer.json()) as object), meta: { count: { kind: "none" }, warnings: [] } });
  });
  assert.equal(run.code, 0, run.stdout);
  assert.match(run.stdout, new RegExp(`parents: ${MANY + 1} written; the server does not say how many it holds`));
});

test("an attached file that is missing or damaged is named", async (t) => {
  const { dir } = await setUp(t);
  for (const [name, broken] of [
    ["missing", () => Response.json({ error: { code: "blob_not_found", message: "Blob not found" } }, { status: 404 })],
    ["damaged", () => new Response("made-up attached fil?")],
  ] as const) {
    const run = await runExport(dir, name, (path, ask) => (path.startsWith("/v1/blobs/") ? Promise.resolve(broken()) : ask()));
    assert.equal(run.code, 7, name);
    assert.match(run.stdout, new RegExp(`file ${BLOB_ID}: `));
    assert.ok(run.files.some((file) => file.endsWith("parents.jsonl")), "the records are still written");
  }
});

test("the credential goes to no other server, whatever a record says", async (t) => {
  const { dir } = await setUp(t);
  const run = await runExport(dir, "elsewhere", async (path, ask) => {
    const answer = await ask();
    if (!isPageOf(path, "attachments")) return answer;
    return new Response((await answer.text()).replaceAll('"/v1/blobs/', '"https://elsewhere.example/v1/blobs/'), { status: answer.status });
  });
  assert.equal(run.code, 7);
  assert.match(run.stdout, /The file is not on this server/);
  assert.equal(run.asked.some((path) => path.startsWith("/v1/blobs/")), false);
});

test("a folder that exists is left alone, and a refused credential makes none", async (t) => {
  const { dir } = await setUp(t);
  await mkdir(join(dir, "mine"));
  await writeFile(join(dir, "mine", "keep.txt"), "mine");
  const taken = await runExport(dir, "mine");
  assert.equal(taken.code, 73);
  assert.match(taken.stderr, /exists already/);
  assert.deepEqual(taken.files, ["keep.txt"]);

  await writeFile(join(dir, "credential.json"), JSON.stringify({ access_token: "made-up-wrong", resource: "http://localhost:1" }));
  const refused = await runExport(dir, "none", () => Promise.resolve(Response.json({}, { status: 401 })));
  assert.equal(refused.code, 4);
  await assert.rejects(stat(refused.to), { code: "ENOENT" });
});

test("a setup that was given up is named and does not make the export incomplete", async (t) => {
  const { dir } = await setUp(t);
  const run = await runExport(dir, "given-up", async (path, ask) => {
    const answer = await ask();
    if (path !== "/v1/owner/connections") return answer;
    const body = (await answer.json()) as { data: Record<string, unknown>[] };
    const [row] = body.data;
    assert.ok(row && "source_binding" in row && "status" in row, "the server names both");
    body.data.push({ ...row, connection_id: "cin_given_up", display_name: "Given up", source_binding: { kind: "static_secret_draft" }, status: "revoked" });
    return Response.json(body);
  });
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.equal(run.contents?.sources.some((source) => source.connection_id === "cin_given_up"), false);
  assert.ok(run.contents?.given_up.some((setup) => setup.connection_id === "cin_given_up"));
  assert.match(run.stdout, /Not read, because their setup was given up: .*Given up/);
  assert.equal(run.files.includes("INCOMPLETE.txt"), false);
});

test("more connections than the server lists make the export incomplete", async (t) => {
  const { dir, fx } = await setUp(t);
  const [known] = await fx.store.listByOwner(OWNER_SUBJECT);
  assert.ok(known);
  // Given-up setups hold no records, so the export stays quick; they take a place in the list like any other.
  const more = async (from: number, to: number) => {
    for (let n = from; n < to; n += 1) {
      await fx.store.upsert({
        ...known,
        connectorInstanceId: `cin_many_${n}`,
        createdAt: "2027-01-01T00:00:00Z",
        displayName: `Many ${n}`,
        sourceBinding: { kind: "static_secret_draft" },
        sourceBindingKey: `many-${n}`,
        status: "revoked",
        updatedAt: "2027-01-01T00:00:00Z",
      });
    }
  };
  const there = (await fx.store.listByOwner(OWNER_SUBJECT)).length;
  await more(there, 499);
  const almost = await runExport(dir, "almost");
  assert.equal(almost.code, 0, almost.stdout + almost.stderr);

  await more(499, 501);
  const run = await runExport(dir, "many");
  assert.equal(run.code, 7, run.stdout);
  assert.match(run.stdout, /Connections: The server lists no more than 500 connections/);
  assert.ok(run.files.includes("INCOMPLETE.txt"));
  assert.ok(run.files.some((file) => file.endsWith("parents.jsonl")), "what is listed is still written");
});

test("a damaged credential is not repeated in the output", async (t) => {
  const { dir, fx } = await setUp(t);
  await writeFile(join(dir, "credential.json"), JSON.stringify({ access_token: "made-up\nsecond-line", resource: fx.rsUrl }));
  const run = await runExport(dir, "damaged");
  assert.notEqual(run.code, 0);
  assert.doesNotMatch(run.stdout + run.stderr, /made-up|second-line/);
});

const MIB = 1024 * 1024;

async function fileCounts() {
  const sql = `SELECT (SELECT count(*) FROM blobs) AS files,
    (SELECT count(*) FROM blob_uploads) AS uploads, (SELECT count(*) FROM blob_pieces) AS pieces`;
  const counts = isPostgresStorageBackend() ? (await postgresQuery(sql)).rows[0] : getDb().prepare(sql).get();
  return Object.fromEntries(Object.entries(counts as Record<string, unknown>).map(([key, n]) => [key, Number(n)]));
}

async function waitForPieces(count: number) {
  const deadline = Date.now() + 10_000;
  while ((await fileCounts()).pieces !== count) {
    assert.ok(Date.now() < deadline, `waiting for ${count} pieces`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function assertReclaimed() {
  assert.equal((await fileCounts()).files, 0);
  await waitForPieces(0);
  assert.deepEqual(await fileCounts(), { files: 0, pieces: 0, uploads: 0 });
}

function fileUpload(fx: Fixture, bytes: number, key: string) {
  const upload = makeReferenceBlobUploader({ connectorInstanceId: INTERNAL_A, rsUrl: fx.rsUrl, uploadToken: OWNER_TOKEN });
  function* data() {
    for (let offset = 0; offset < bytes; offset += MIB) yield Buffer.alloc(Math.min(MIB, bytes - offset), offset / MIB);
  }
  return upload({
    connectorId: CONNECTOR_ID, content: data(), mimeType: "application/octet-stream",
    recordKey: key, sizeBytes: bytes, stream: "attachments",
  });
}

test("a large file round trips, exports and survives until its last record is deleted", async (t) => {
  const fx = await makeFixture(t, { withBlobStream: true });
  const size = 60 * MIB;
  const file = await fileUpload(fx, size, "large");
  assert.equal(file.size_bytes, size);
  if (!isPostgresStorageBackend()) {
    // The old reader turns NULL into an empty file. It rejects an integer instead.
    const stored = getDb().prepare("SELECT data, size_bytes FROM blobs WHERE blob_id = ?").get(file.blob_id);
    assert.deepEqual(stored, { data: -1, size_bytes: size });
  }
  await put(INTERNAL_A, "attachments", "large", { blob_ref: file });
  const address = `${fx.rsUrl}/v1/blobs/${file.blob_id}?instance_id=${INTERNAL_A}&connector_id=${CONNECTOR_ID}`;
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };
  const head = await fetch(address, { headers, method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(size));
  assert.equal(head.body, null);
  const read = await fetch(address, { headers });
  assert.equal(read.status, 200);
  assert.equal(read.headers.get("content-length"), String(size));
  const hash = createHash("sha256");
  assert.ok(read.body);
  // Let the socket fill repeatedly so the final bytes reach a paused reader.
  for await (const chunk of read.body) {
    hash.update(chunk);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(hash.digest("hex"), file.sha256);

  const dir = await mkdtemp(join(tmpdir(), "pdpp-export-file-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  await writeFile(join(dir, "credential.json"), JSON.stringify({ access_token: OWNER_TOKEN, resource: fx.rsUrl }));
  const run = await runExport(dir, "all");
  assert.equal(run.code, 0, run.stdout + run.stderr);
  const saved = run.contents?.sources.find((source) => source.connection_id === INTERNAL_A)?.files[0];
  assert.ok(saved);
  const exported = createHash("sha256");
  for await (const chunk of createReadStream(join(run.to, saved.path))) exported.update(chunk);
  assert.equal(exported.digest("hex"), file.sha256);

  assert.deepEqual(await fileUpload(fx, size, "second"), file);
  await put(INTERNAL_A, "attachments", "second", { blob_ref: file });
  const target = { connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A };
  const once = { files: 1, pieces: 60, uploads: 1 };
  await waitForPieces(60);
  assert.deepEqual(await fileCounts(), once);
  await deleteRecord(target, "attachments", "large");
  assert.deepEqual(await fileCounts(), once);
  await deleteRecord(target, "attachments", "second");
  await assertReclaimed();
});

test("stream and connection deletion reclaim every piece, including the short last one", async (t) => {
  const fx = await makeFixture(t, { withBlobStream: true });
  for (const key of ["stream", "connection"]) {
    const file = await fileUpload(fx, 8 * MIB + 1, key);
    await put(INTERNAL_A, "attachments", key, { blob_ref: file });
    assert.deepEqual(await fileCounts(), { files: 1, pieces: 9, uploads: 1 });
    if (key === "stream") {
      await deleteAllRecords({ connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A }, "attachments");
    } else if (isPostgresStorageBackend()) {
      await withPostgresTransaction((client) => deleteConnectionRecordRowsPostgres(client, INTERNAL_A));
    } else {
      getDb().transaction(() => deleteConnectionRecordRowsSqlite(INTERNAL_A))();
    }
    await assertReclaimed();
  }
});

test("a sender can retry a broken upload, and a file still arriving respects deletion and revocation", async (t) => {
  const fx = await makeFixture(t, { withBlobStream: true });
  const address = new URL("/v1/blobs", fx.rsUrl);
  address.search = new URLSearchParams({
    connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A, record_key: "retry", stream: "attachments",
  }).toString();
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/octet-stream" };
  const request = httpRequest(address, { headers, method: "POST" });
  request.on("error", () => undefined);
  t.after(() => { request.destroy(); });
  request.write(Buffer.alloc(9 * MIB));
  await waitForPieces(8);
  assert.deepEqual(await fileCounts(), { files: 0, pieces: 8, uploads: 1 });
  // Even a lease that appears to have expired cannot retire this process's live writer.
  if (isPostgresStorageBackend()) {
    await postgresQuery("UPDATE blob_uploads SET writer_until = 1");
  } else {
    getDb().exec("UPDATE blob_uploads SET writer_until = 1");
  }
  await clearBlobPieceBatch();
  assert.equal((await fileCounts()).pieces, 8, "cleanup leaves the current writer alone");
  request.destroy();
  await assertReclaimed();
  const file = await fileUpload(fx, 9 * MIB, "retry");
  await put(INTERNAL_A, "attachments", "retry", { blob_ref: file });

  for (const action of ["delete", "revoke"]) {
    address.searchParams.set("record_key", action === "delete" ? "retry" : "another");
    const next = httpRequest(address, { headers, method: "POST" });
    t.after(() => { next.destroy(); });
    const answered = new Promise<number | undefined>((resolve, reject) => {
      next.on("response", (reply) => { reply.resume(); resolve(reply.statusCode); });
      next.on("error", reject);
    });
    next.write(Buffer.alloc(9 * MIB, 255));
    await waitForPieces(action === "delete" ? 17 : 8);
    if (action === "delete") {
      await deleteRecord({ connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A }, "attachments", "retry");
    } else {
      const now = new Date().toISOString();
      await fx.store.updateStatus(INTERNAL_A, { revokedAt: now, status: "revoked", updatedAt: now });
    }
    next.end("last bytes");
    assert.equal(await answered, action === "delete" ? 200 : 409);
    await assertReclaimed();
  }
});

test("a file stored inline by an older server still reads in order", async (t) => {
  const fx = await makeFixture(t, { withBlobStream: true });
  const data = Buffer.alloc(8 * MIB + 17, 0x9e);
  data.write("last", data.length - 4);
  const sha = createHash("sha256").update(data).digest("hex");
  const id = `blob_sha256_${sha}`;
  if (isPostgresStorageBackend()) {
    await postgresPersistContentAddressedBlob({
      connectorId: CONNECTOR_ID, connectorInstanceId: INTERNAL_A, data, mimeType: "image/jpeg", recordKey: "legacy", stream: "attachments",
    });
  } else {
    exec(referenceQueries.blobsInsertBlob, [id, CONNECTOR_ID, INTERNAL_A, "attachments", "legacy", "image/jpeg", data.length, sha, data]);
    exec(referenceQueries.blobsInsertBinding, [id, CONNECTOR_ID, INTERNAL_A, "attachments", "legacy"]);
  }
  await put(INTERNAL_A, "attachments", "legacy", { blob_ref: { blob_id: id, mime_type: "image/jpeg", size_bytes: data.length } });
  const read = await fetch(`${fx.rsUrl}/v1/blobs/${id}?instance_id=${INTERNAL_A}&connector_id=${CONNECTOR_ID}`, {
    headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
  });
  assert.equal(read.status, 200);
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), data);
});

async function simulateFullDisk() {
  if (isPostgresStorageBackend()) {
    await postgresQuery(`CREATE FUNCTION full_disk() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'disk full' USING ERRCODE = '53100'; END; $$`);
    await postgresQuery("CREATE TRIGGER full_disk BEFORE DELETE ON blob_pieces FOR EACH ROW EXECUTE FUNCTION full_disk()");
  } else {
    getDb().exec("CREATE TEMP TRIGGER full_disk BEFORE DELETE ON blob_pieces BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  }
  return async () => {
    if (isPostgresStorageBackend()) await postgresQuery("DROP TRIGGER full_disk ON blob_pieces");
    else getDb().exec("DROP TRIGGER full_disk");
  };
}

test("deleting a file unlinks it before cleanup, and uploading the same bytes cannot revive an open read", async (t) => {
  const fx = await makeFixture(t, { withBlobStream: true });
  const size = 40 * MIB;
  const file = await fileUpload(fx, size, "first");
  await put(INTERNAL_A, "attachments", "first", { blob_ref: file });
  const address = `${fx.rsUrl}/v1/blobs/${file.blob_id}?instance_id=${INTERNAL_A}&connector_id=${CONNECTOR_ID}`;
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };
  const reader = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    httpRequest(address, { headers }, resolve).on("error", reject).end();
  });
  reader.on("error", () => undefined);
  t.after(() => { reader.destroy(); });
  assert.equal(reader.statusCode, 200);
  const recover = await simulateFullDisk();
  await deleteRecord({ connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A }, "attachments", "first");
  const after = await fileCounts();
  assert.equal(after.files, 0);
  assert.equal(after.pieces, 40, "deletion must not erase the bytes in its transaction");
  assert.equal((await fetch(address, { headers })).status, 404);
  const second = await fileUpload(fx, size, "second");
  assert.deepEqual(second, file);
  assert.deepEqual(await fileCounts(), { files: 1, pieces: 80, uploads: 2 });
  await recover();
  await put(INTERNAL_A, "attachments", "second", { blob_ref: second });
  let received = 0;
  await assert.rejects(async () => {
    for await (const chunk of reader) received += chunk.length;
  });
  assert.ok(received < size);
  assert.equal(reader.complete, false);
  await waitForPieces(40);
  const saved = await fetch(address, { headers });
  assert.ok(saved.body);
  const hash = createHash("sha256");
  for await (const chunk of saved.body) hash.update(chunk);
  assert.equal(hash.digest("hex"), file.sha256);
});

test("a full disk delays cleanup without delaying a delete or exposing a file", { timeout: 15000 }, async (t) => {
  const fx = await makeFixture(t, { withBlobStream: true });
  const file = await fileUpload(fx, 20 * MIB, "disk");
  await put(INTERNAL_A, "attachments", "disk", { blob_ref: file });
  const recover = await simulateFullDisk();
  await deleteRecord({ connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A }, "attachments", "disk");
  const logged = await new Promise<unknown>((resolve) => {
    t.after(startBlobCleanup(resolve));
  });
  assert.match(String(logged), /disk full/);
  assert.deepEqual(await fileCounts(), { files: 0, pieces: 20, uploads: 1 });
  await recover();
  await assertReclaimed();
});

test("a sender declaring one byte over 2 GiB gets a refusal before it sends the file", { timeout: 15000 }, async (t) => {
  const fx = await makeFixture(t, { withBlobStream: true });
  const oversize = new URL("/v1/blobs", fx.rsUrl);
  oversize.search = new URLSearchParams({
    connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A, record_key: "oversize", stream: "attachments",
  }).toString();
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(oversize, {
      headers: {
        Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/octet-stream", "Content-Length": 2048 * MIB + 1,
      },
      method: "POST",
    }, (reply) => { reply.resume(); resolve(reply.statusCode); });
    request.on("error", reject);
    t.after(() => { request.destroy(); });
    request.flushHeaders();
  });
  assert.equal(status, 413);
});

test("four slow uploads leave room for bulk work and a cancelled waiter gives up its place", { timeout: 20000 }, async (t) => {
  const fx = await makeFixture(t, { withBlobStream: true });
  const slow = (key: string) => {
    const url = new URL("/v1/blobs", fx.rsUrl);
    url.search = new URLSearchParams({
      connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A, record_key: key, stream: "attachments",
    }).toString();
    const request = httpRequest(url, {
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/octet-stream" }, method: "POST",
    });
    const answer = new Promise<number | undefined>((resolve) => {
      request.on("response", (reply) => { reply.resume(); resolve(reply.statusCode); });
      request.on("error", () => resolve(undefined));
    });
    t.after(() => { request.destroy(); });
    const started = new Promise<void>((resolve, reject) => {
      request.write(key, (error) => {
        if (error) return reject(error);
        request.write(Buffer.alloc(9 * MIB - 1, key.charCodeAt(0)));
        resolve();
      });
    });
    return { answer, request, started };
  };
  const a = slow("a");
  const b = slow("b");
  await waitForPieces(16);
  const c = slow("c");
  const d = slow("d");
  await Promise.all([a.started, b.started, c.started, d.started]);
  if (isPostgresStorageBackend()) {
    const result = await postgresBulkQuery("SELECT 1 AS still_available");
    assert.equal(result.rows[0]?.still_available, 1);
  }
  assert.deepEqual(await fileCounts(), { files: 0, uploads: 2, pieces: 16 });
  c.request.destroy();
  a.request.end();
  assert.equal(await a.answer, 200);
  await waitForPieces(25);
  d.request.end();
  assert.equal(await d.answer, 200);
  b.request.end();
  assert.equal(await b.answer, 200);
  assert.deepEqual(await fileCounts(), { files: 3, uploads: 3, pieces: 27 });
});

async function fillUploadTurns(t: TestContext, url: URL) {
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/octet-stream" };
  const hold = () => {
    const request = httpRequest(url, { headers, method: "POST" });
    t.after(() => { request.destroy(); });
    request.on("error", () => undefined);
    request.write(Buffer.alloc(9 * MIB));
    return request;
  };
  const first = hold();
  hold();
  await waitForPieces(16);
  return first;
}

test("an upload stays with the source it was sent for", { timeout: 15000 }, async (t) => {
  const fx = await makeFixture(t, { withBlobStream: true });
  const now = new Date().toISOString();
  await fx.store.updateStatus(INTERNAL_B, { status: "revoked", revokedAt: now, updatedAt: now });
  const url = new URL("/v1/blobs", fx.rsUrl);
  url.search = new URLSearchParams({
    connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A, record_key: "waiting", stream: "attachments",
  }).toString();
  const first = await fillUploadTurns(t, url);
  url.searchParams.delete("connector_instance_id");
  const realTimer = globalThis.setTimeout;
  const waiting = new Promise<void>((resolve) => {
    t.mock.method(globalThis, "setTimeout", ((...args: Parameters<typeof setTimeout>) => {
      if (args[1] === 60_000) resolve();
      return realTimer(...args);
    }) as typeof setTimeout);
  });
  const result = fetch(url, {
    body: BYTES, headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/octet-stream" }, method: "POST",
  });
  await waiting;
  await fx.store.deleteConnection(INTERNAL_A, {
    ownerSubjectId: OWNER_SUBJECT,
    purge: {
      deleteRecordRejectionsPostgres: async () => 0,
      deleteRecordRejectionsSqlite: () => 0,
      deleteRecordRowsPostgres: async () => 0,
      deleteRecordRowsSqlite: () => 0,
      enumerateStreams: async () => ({ connectorId: CONNECTOR_ID, connectorInstanceId: INTERNAL_A, streams: [] }),
      teardownProjection: async () => undefined,
    },
  });
  await fx.store.updateStatus(INTERNAL_B, { status: "active", revokedAt: null, updatedAt: now });
  first.destroy();
  const reply = await result;
  assert.equal(reply.status, 404, await reply.text());
  assert.equal((await fileCounts()).files, 0);
});

test("a queued sender is checked again before the server asks for its bytes", { timeout: 15000 }, async (t) => {
  const registry = createRunBlobUploadCredentialRegistry();
  const fx = await makeFixture(t, { withBlobStream: true, blobUploadCredentials: registry });
  registry.register({
    token: "queued-run", runId: "waiting", connectorId: CONNECTOR_ID, connectorInstanceId: INTERNAL_A, ownerSubjectId: OWNER_SUBJECT,
  });
  const url = new URL("/v1/blobs", fx.rsUrl);
  url.search = new URLSearchParams({
    connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A, record_key: "waiting", stream: "attachments",
  }).toString();
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/octet-stream" };
  const first = await fillUploadTurns(t, url);

  // Expire one wait. Change the sessions while the later requests are queued.
  const binding = { token: "new-run", connectorId: CONNECTOR_ID, connectorInstanceId: INTERNAL_A, ownerSubjectId: OWNER_SUBJECT };
  registry.register({ ...binding, runId: "original" });
  const session = fx.introspection.get(OWNER_TOKEN);
  assert.ok(session);
  fx.introspection.set("new-owner", session);
  fx.introspection.set("new-grant", session);
  const realTimer = globalThis.setTimeout;
  let waits = 0;
  t.mock.method(globalThis, "setTimeout", ((...args: Parameters<typeof setTimeout>) => {
    if (args[1] === 60_000) {
      waits += 1;
      if (waits === 1) args[1] = 1;
      else if (waits === 6) {
        fx.introspection.set("new-owner", { ...session, subject_id: "someone-else" });
        fx.introspection.set("new-grant", { ...session, grant_id: "someone-elses-grant" });
        registry.revoke({ runId: "original" });
        registry.register({ ...binding, runId: "replacement" });
        registry.revoke({ runId: "waiting" });
        fx.introspection.delete(OWNER_TOKEN);
        first.destroy();
      }
    }
    return realTimer(...args);
  }) as typeof setTimeout);
  const queued = (token: string) => new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(url, {
      headers: { ...headers, Authorization: `Bearer ${token}`, Expect: "100-continue", "Content-Length": 128 }, method: "POST",
    }, (reply) => {
      reply.resume();
      if (reply.statusCode === 503) assert.equal(reply.headers["retry-after"], "1");
      resolve(reply.statusCode);
    });
    request.once("continue", () => reject(new Error("asked for bytes before admission")));
    request.once("error", reject);
    t.after(() => { request.destroy(); });
    request.flushHeaders();
  });
  assert.equal(await queued(OWNER_TOKEN), 503);
  const senders = [OWNER_TOKEN, "queued-run", "new-run", "new-owner", "new-grant"];
  assert.deepEqual(await Promise.all(senders.map(queued)), [401, 401, 403, 403, 403]);
  assert.equal(waits, 6);
  assert.equal((await fileCounts()).files, 0);
});

async function uploadFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pdpp-sender-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const path = join(dir, "example.txt");
  await writeFile(path, BYTES);
  const server = createServer();
  t.after(() => closeHttpServer(server));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const upload = makeReferenceBlobUploader({ rsUrl: `http://127.0.0.1:${address.port}`, uploadToken: OWNER_TOKEN });
  return { path, server, upload };
}

test("a refused source closes even if the server never asks for bytes", async (t) => {
  const { path, server, upload } = await uploadFixture(t);
  server.on("checkContinue", (_request, reply) => reply.writeHead(401).end());
  const content = createReadStream(path);
  t.after(() => { content.destroy(); });
  await once(content, "open");
  await assert.rejects(upload({
    connectorId: CONNECTOR_ID, content, mimeType: "text/plain", recordKey: "refused", stream: "attachments",
  }), /401/);
  assert.equal(content.bytesRead, 0);
  assert.equal(content.closed, true);
  let opens = 0;
  await assert.rejects(upload({
    connectorId: CONNECTOR_ID,
    content: () => { opens += 1; return createReadStream(path); },
    mimeType: "text/plain", recordKey: "refused", stream: "attachments",
  }), /401/);
  assert.equal(opens, 0);
});

test("a reopened file starts at byte zero after an intermediary sends Continue", async (t) => {
  const { path, server, upload } = await uploadFixture(t);
  const sent: Buffer[] = [];
  let attempts = 0;
  server.on("request", (request, reply) => {
    attempts += 1;
    if (attempts === 1) {
      request.once("data", () => reply.writeHead(503, { "Retry-After": "0" }).end());
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      sent.push(Buffer.concat(chunks));
      if (sent.length === 1) reply.writeHead(503, { "Retry-After": "0" }).end();
      else reply.end(JSON.stringify({ object: "blob", blob_id: BLOB_ID, mime_type: "text/plain", size_bytes: BYTES.length, sha256: SHA }));
    });
  });
  const sources: ReturnType<typeof createReadStream>[] = [];
  const saved = await upload({
    connectorId: CONNECTOR_ID,
    content: () => {
      assert.ok(sources.every((source) => source.closed));
      const source = createReadStream(path, { highWaterMark: 1 });
      sources.push(source);
      return source;
    },
    mimeType: "text/plain", recordKey: "retry", sizeBytes: BYTES.length, stream: "attachments",
  });
  assert.equal(saved.sha256, SHA);
  assert.deepEqual(sent, [BYTES, BYTES]);
  assert.equal(sources.length, 3);
  assert.ok(sources.every((source) => source.closed));
});

test("a used stream is refused instead of being saved as an empty file", async (t) => {
  const { path, server, upload } = await uploadFixture(t);
  let ended = 0;
  server.on("request", (request, reply) => {
    request.once("data", () => reply.writeHead(503, { "Retry-After": "0" }).end());
    request.on("end", () => {
      ended += 1;
      reply.end(JSON.stringify({
        object: "blob", blob_id: BLOB_ID, mime_type: "text/plain", size_bytes: 0, sha256: createHash("sha256").digest("hex"),
      }));
    });
  });
  const same = createReadStream(path, { highWaterMark: 1 });
  await assert.rejects(upload({
    connectorId: CONNECTOR_ID, content: () => same, mimeType: "text/plain", recordKey: "same", stream: "attachments",
  }), /was not opened again/);
  assert.equal(ended, 0);
});

test("a refusal ends the upload while its source still waits for more", { timeout: 10_000 }, async (t) => {
  const { server, upload } = await uploadFixture(t);
  server.on("request", (request, reply) => {
    request.once("data", () => reply.writeHead(401).end());
  });
  let release: () => void = () => undefined;
  const more = new Promise<void>((resolve) => { release = resolve; });
  t.after(() => release());
  async function* slow() {
    yield BYTES;
    await more;
  }
  await Promise.all([slow(), Readable.from(slow())].map((content) => assert.rejects(upload({
    connectorId: CONNECTOR_ID, content, mimeType: "text/plain", recordKey: "slow", stream: "attachments",
  }), /401/)));
});

test("a server can close immediately after the declared last byte", async () => {
  const upload = makeReferenceBlobUploader({
    rsUrl: "http://localhost",
    uploadToken: OWNER_TOKEN,
    fetchFn: async (_url, init) => {
      assert.ok(init?.body instanceof ReadableStream);
      const reader = init.body.getReader();
      assert.deepEqual((await reader.read()).value, BYTES);
      await reader.cancel();
      return Response.json({ object: "blob", blob_id: BLOB_ID, mime_type: "text/plain", size_bytes: BYTES.length, sha256: SHA });
    },
  });
  const args = {
    connectorId: CONNECTOR_ID, mimeType: "text/plain", recordKey: "last", sizeBytes: BYTES.length, stream: "attachments",
  };
  const saved = await upload({ ...args, content: [BYTES, Buffer.alloc(0)] });
  assert.equal(saved.sha256, SHA);
  await assert.rejects(upload({ ...args, content: [BYTES, "extra"] }), /File size changed/);
});

test("a partially sent one-shot file closes without retrying its suffix", { timeout: 5000 }, async (t) => {
  const { path, server, upload } = await uploadFixture(t);
  let attempts = 0;
  server.on("request", (request, reply) => {
    attempts += 1;
    request.once("data", () => reply.writeHead(503, { "Retry-After": "0" }).end());
  });
  const content = createReadStream(path, { highWaterMark: 1 });
  await assert.rejects(upload({
    connectorId: CONNECTOR_ID, content, mimeType: "text/plain", recordKey: "partial", stream: "attachments",
  }), /503/);
  assert.equal(attempts, 1);
  assert.equal(content.closed, true);
});

test("a busy server can ask the sender to retry a one-shot stream without losing bytes", async (t) => {
  let attempts = 0;
  let reads = 0;
  const { server, upload } = await uploadFixture(t);
  server.on("checkContinue", (request, reply) => {
    attempts += 1;
    if (attempts === 1) {
      reply.writeHead(503, { "Retry-After": "0" }).end();
      return;
    }
    reply.writeContinue();
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const bytes = Buffer.concat(chunks);
      reply.end(JSON.stringify({
        object: "blob", blob_id: BLOB_ID, mime_type: "text/plain", size_bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      }));
    });
  });
  server.on("request", (_request, reply) => reply.writeHead(503, { "Retry-After": "0" }).end());
  function* content() { reads += 1; yield BYTES; }
  const saved = await upload({
    connectorId: CONNECTOR_ID, content: content(), mimeType: "text/plain", recordKey: "retry", stream: "attachments",
  });
  assert.equal(attempts, 2);
  assert.equal(reads, 1);
  assert.equal(saved.sha256, SHA);
});

test("cleanup respects another writer's lease even if a PostgreSQL client clock is a day ahead", async (t) => {
  const fx = await makeFixture(t, { withBlobStream: true });
  if (fx.backend === "postgres") {
    await postgresQuery(`INSERT INTO blob_uploads(upload_id, writer_until)
      VALUES ('remote', (extract(epoch FROM statement_timestamp()) * 1000)::bigint + 120000)`);
  } else {
    getDb().prepare("INSERT INTO blob_uploads(upload_id, writer_until) VALUES ('remote', ?)").run(Date.now() + 120000);
  }
  const fast = Date.now() + 24 * 60 * 60_000;
  const clock = fx.backend === "postgres" ? t.mock.method(Date, "now", () => fast) : null;
  try {
    assert.equal(await clearBlobPieceBatch(), false);
  } finally {
    clock?.mock.restore();
  }
  assert.equal((await fileCounts()).uploads, 1);
});
