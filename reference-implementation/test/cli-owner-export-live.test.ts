// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** `pdpp owner-agent export` against a live scratch server: it says "complete" only when nothing is missing. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { exec, referenceQueries } from "../lib/db.ts";
import { postgresPersistContentAddressedBlob } from "../server/postgres-records.ts";
import { isPostgresStorageBackend } from "../server/postgres-storage.ts";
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
  const literal = { id: "made-up-0", name: "Made up 0", ["__proto__"]: { nested: [{ ["__proto__"]: "kept" }] } };
  await put(INTERNAL_A, "parents", literal.id, literal);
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
  assert.deepEqual(rows.find((row) => row.id === literal.id)?.data, literal);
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
