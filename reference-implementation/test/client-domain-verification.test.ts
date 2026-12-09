// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { openStore, parseArgs, type VerifyClientDomainsArgs } from "../scripts/repair/verify-client-domains.ts";
import * as spine from "../lib/spine.ts";
import { readAppHistory } from "../lib/app-history.ts";
import {
  type ClientVerificationEntry,
  sqliteClientDomainVerificationStore,
  verifyClientDomains,
} from "../server/client-domain-verification.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { systemScope } from "../server/person-scope.ts";
import { closePostgresStorage, initPostgresStorage } from "../server/postgres-storage.ts";

const OWNER = "verify_owner";
const NOW = "2026-12-04T12:00:00.000Z";
const ISSUED = "2026-06-01T00:00:00.000Z";
const ISSUER = "https://dc.example.test";
const HOST = "https://chatgpt.fixture.test";
const ids = {
  valid: `${HOST}/oauth/valid/client.json`,
  second: `${HOST}/oauth/second/client.json`,
  redirects: `${HOST}/oauth/redirects/client.json`,
  down: `${HOST}/oauth/down/client.json`,
  serverError: `${HOST}/oauth/error/client.json`,
  mismatch: `${HOST}/oauth/mismatch/client.json`,
  foreignRedirect: `${HOST}/oauth/foreign/client.json`,
  signalled: `${HOST}/oauth/signalled/client.json`,
  hosted: `${ISSUER}/oauth/client-metadata/abc`,
};

function document(clientId: string, patch: Record<string, unknown> = {}) {
  return { client_id: clientId, client_name: "ChatGPT", redirect_uris: [`${new URL(clientId).origin}/callback`], token_endpoint_auth_method: "none", ...patch };
}
function fixtureFetch() {
  const calls: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const respond = (url: string): Response => {
    switch (url) {
      case ids.redirects:
        return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/client.json" } });
      case ids.serverError:
        return new Response("nope", { status: 500 });
      case ids.mismatch:
        return Response.json(document(ids.valid));
      case ids.foreignRedirect:
        return Response.json(document(url, { redirect_uris: ["https://evil.example/callback"] }));
      default:
        return Response.json(document(url));
    }
  };
  const fetchImpl = async (input: unknown): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setImmediate(resolve));
    inFlight -= 1;
    if (url === ids.down) {
      throw new TypeError("fetch failed");
    }
    return respond(url);
  };
  return {
    calls,
    get maxInFlight() {
      return maxInFlight;
    },
    deps: {
      dnsLookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl,
    } as never,
  };
}

function seedGrant(clientId: string, index: number, signal: string | null = null, subject = OWNER) {
  getDb()
    .prepare(`INSERT INTO grants(grant_id, subject_id, client_id, grant_json, access_mode, issued_at, status, trust_signal_json) VALUES (?, ?, ?, '{}', 'continuous', ?, 'active', ?)`)
    .run(`verify_grant_${index}`, subject, clientId, ISSUED, signal);
  getDb()
    .prepare(`INSERT INTO spine_events(event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,actor_type,actor_id,subject_id,object_type,object_id,status,client_id,data_json,version)
      VALUES (?,?,'disclosure.served','2026-11-24T10:00:00.000Z','2026-11-24T10:00:00.000Z','test',?,'client','c',?,'query','q','succeeded',?,'{}','1')`)
    .run(`verify_event_${index}`, 8000 + index, `verify_trace_${index}`, subject, clientId);
}
function seedAll() {
  const clients = [ids.valid, ids.second, ids.redirects, ids.down, ids.serverError, ids.mismatch, ids.foreignRedirect, ids.signalled, ids.hosted, "cli_generated_id", "http://insecure.fixture.test/client.json"];
  for (const [index, clientId] of clients.entries()) {
    seedGrant(clientId, index, clientId === ids.signalled ? JSON.stringify({ status: "domain_control_verified", subject: clientId }) : null);
  }
}
const recordedRows = () => getDb().prepare("SELECT client_id, method, issuer, verified_at FROM client_domain_verifications ORDER BY client_id").all() as Record<string, string>[];
function run(overrides: Partial<Parameters<typeof verifyClientDomains>[0]> = {}) {
  const fixture = fixtureFetch();
  const log: ClientVerificationEntry[] = [];
  const result = verifyClientDomains({
    scope: systemScope("test"),
    apply: true,
    issuer: ISSUER,
    limit: 25,
    log: (entry) => log.push(entry),
    now: () => new Date(NOW),
    pauseMs: 0,
    store: sqliteClientDomainVerificationStore(getDb() as never),
    timeoutMs: 1000,
    fetchDependencies: fixture.deps,
    ...overrides,
  });
  return { fixture, log, result };
}
const outcomes = (log: ClientVerificationEntry[]) => Object.fromEntries(log.map((entry) => [entry.client_id, entry.outcome]));

test("a client whose metadata validates is recorded; one that fails, redirects or is unreachable stays unverified", async () => {
  initDb();
  try {
    seedAll();
    const { fixture, log, result } = run();
    const summary = await result;
    assert.deepEqual(outcomes(log), {
      [ids.valid]: "verified",
      [ids.second]: "verified",
      [ids.redirects]: "failed",
      [ids.down]: "failed",
      [ids.serverError]: "failed",
      [ids.mismatch]: "failed",
      [ids.foreignRedirect]: "failed",
      [ids.hosted]: "skipped",
    });
    assert.deepEqual(summary, { alreadyEvidenced: 1, failed: 5, remaining: 0, resumeAfter: null, skipped: 1, unmatchedClients: [], verified: 2 });
    assert.deepEqual(recordedRows().map((row) => [row.client_id, row.method, row.issuer, row.verified_at]), [
      [ids.second, "https_document_refetch", ISSUER, NOW],
      [ids.valid, "https_document_refetch", ISSUER, NOW],
    ]);
    const reasons = Object.fromEntries(log.flatMap((entry) => (entry.outcome === "failed" ? [[entry.client_id, entry.reason]] : [])));
    assert.match(reasons[ids.redirects] ?? "", /redirect/);
    assert.match(reasons[ids.down] ?? "", /fetch failed/);
    assert.match(reasons[ids.foreignRedirect] ?? "", /redirect/i);
    assert.equal(fixture.maxInFlight, 1, "one client at a time");

    // Apps and Activity both say verified for exactly the recorded clients, and for nothing else.
    const apps = await spine.listAppAccessSqlite(personScopeFromCheckedSubject(OWNER, "owner_session"), NOW);
    const history = await readAppHistory(personScopeFromCheckedSubject(OWNER, "owner_session"), { first: "2026-11-24", last: "2026-11-25", offset: 0 }, "sqlite");
    assert.equal(history.mode, "days");
    if (history.mode !== "days") return;
    const verified = (list: { client_id: string; domain_control_verified: boolean }[]) => list.filter((row) => row.domain_control_verified).map((row) => row.client_id).sort();
    const expected = [ids.second, ids.signalled, ids.valid].sort();
    assert.deepEqual(verified(apps), expected);
    assert.deepEqual(verified(history.identities), expected);
  } finally {
    closeDb();
  }
});

test("a generated or non-https client ID is never fetched or recorded", async () => {
  initDb();
  try {
    seedAll();
    const { fixture, result } = run();
    await result;
    assert.ok(!fixture.calls.some((url) => url.includes("cli_generated_id") || url.startsWith("http://")));
    assert.ok(!recordedRows().some((row) => row.client_id === "cli_generated_id" || row.client_id?.startsWith("http://")));
    // Naming one explicitly does not change that.
    const named = run({ only: ["cli_generated_id", "http://insecure.fixture.test/client.json"] });
    assert.deepEqual(await named.result, {
      alreadyEvidenced: 0,
      failed: 0,
      remaining: 0,
      resumeAfter: null,
      skipped: 0,
      unmatchedClients: ["cli_generated_id", "http://insecure.fixture.test/client.json"],
      verified: 0,
    });
    assert.equal(named.fixture.calls.length, 0);
  } finally {
    closeDb();
  }
});

test("running it again changes nothing and fetches nothing it already settled", async () => {
  initDb();
  try {
    seedAll();
    await run().result;
    const before = recordedRows();
    const again = run({ now: () => new Date("2027-01-01T00:00:00.000Z") });
    const summary = await again.result;
    // Only the clients that failed are tried again; the verified ones and the signalled one are not fetched.
    assert.deepEqual(new Set(again.fixture.calls), new Set([ids.redirects, ids.down, ids.serverError, ids.mismatch, ids.foreignRedirect]));
    assert.equal(summary.verified, 0);
    assert.deepEqual(recordedRows(), before);
  } finally {
    closeDb();
  }
});

test("a dry run fetches and reports but writes nothing; a run is bounded by its limit", async () => {
  initDb();
  try {
    seedAll();
    const dry = run({ apply: false });
    const summary = await dry.result;
    assert.equal(summary.verified, 2);
    assert.ok(dry.log.some((entry) => entry.outcome === "would_verify"));
    assert.deepEqual(recordedRows(), []);
    const limited = run({ limit: 1 });
    assert.deepEqual(await limited.result, { alreadyEvidenced: 1, failed: 1, remaining: 7, resumeAfter: ids.down, skipped: 0, unmatchedClients: [], verified: 0 });
    assert.equal(limited.fixture.calls.length, 1);
    await assert.rejects(run({ issuer: null }).result, /issuer/);
  } finally {
    closeDb();
  }
});

test("the command's defaults are bounded and read the issuer from the environment", () => {
  const args = parseArgs(["--apply", "--client", "https://a.example/c.json", "--client", "https://b.example/c.json"], { AS_PUBLIC_URL: ISSUER });
  assert.deepEqual(args, { apply: true, clients: ["https://a.example/c.json", "https://b.example/c.json"], issuer: ISSUER, limit: 25, pauseMs: 500, sqlitePath: null, startAfter: null, timeoutMs: 5000 });
  assert.equal(parseArgs(["--start-after", "https://a.example/c.json"], {}).startAfter, "https://a.example/c.json");
  assert.equal(parseArgs([], {}).apply, false);
  assert.throws(() => parseArgs(["--limit", "100000"], {}), /--limit/);
});

test("a rerun can move past clients that keep failing: --start-after resumes where the last batch ended", async () => {
  initDb();
  try {
    seedAll();
    const sorted = [ids.valid, ids.second, ids.redirects, ids.down, ids.serverError, ids.mismatch, ids.foreignRedirect, ids.hosted].sort();
    const seen: string[] = [];
    let cursor: string | null = null;
    // Everything that fails stays pending, so without a cursor every page would be the same first one.
    for (let page = 0; page < 10; page += 1) {
      const next = run({ apply: false, limit: 3, startAfter: cursor });
      const summary = await next.result;
      seen.push(...next.log.map((entry) => entry.client_id));
      cursor = summary.resumeAfter;
      if (cursor === null) break;
    }
    assert.deepEqual(seen, sorted.filter((id) => ![ids.signalled].includes(id)));
    assert.equal(cursor, null);
    // A cursor past the end tries nothing and says nothing remains.
    const past = run({ apply: false, startAfter: "https://zzz.example/c.json" });
    assert.deepEqual(await past.result, { alreadyEvidenced: 1, failed: 0, remaining: 0, resumeAfter: null, skipped: 0, unmatchedClients: [], verified: 0 });
  } finally {
    closeDb();
  }
});

test("an issuer that is not an http(s) URL fails loudly instead of silently skipping the issuer-hosted check", async () => {
  initDb();
  try {
    seedAll();
    for (const issuer of ["dc.example.test", "not a url", "mailto:ops@example.test"]) {
      await assert.rejects(run({ issuer }).result, /issuer/i);
      await assert.rejects(run({ issuer, apply: false }).result, /issuer/i);
    }
    assert.deepEqual(recordedRows(), []);
  } finally {
    closeDb();
  }
});

test("an apply run refuses a database that has no evidence table; a dry run reads it as no evidence", async () => {
  initDb();
  try {
    seedAll();
    getDb().exec("DROP TABLE client_domain_verifications");
    await assert.rejects(run().result, /client_domain_verifications does not exist/);
    const dry = run({ apply: false });
    assert.equal((await dry.result).verified, 2);
  } finally {
    closeDb();
  }
});

function fileArgs(sqlitePath: string, apply: boolean): VerifyClientDomainsArgs {
  return { apply, clients: [], issuer: ISSUER, limit: 25, pauseMs: 0, sqlitePath, startAfter: null, timeoutMs: 1000 };
}
const fileHash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

test("a dry run against a SQLite file writes nothing: the file is byte-for-byte unchanged and no schema work happens", async () => {
  const dir = mkdtempSync(join(tmpdir(), "verify-client-domains-"));
  try {
    for (const dropTable of [false, true]) {
      const path = join(dir, dropTable ? "older.sqlite" : "current.sqlite");
      initDb(path);
      seedAll();
      if (dropTable) getDb().exec("DROP TABLE client_domain_verifications");
      closeDb();
      const dataFiles = () => readdirSync(dir).filter((name) => !/-(wal|shm)$/.test(name)).sort();
      const before = { bytes: fileHash(path), files: dataFiles() };
      const opened = openStore(fileArgs(path, false), {});
      try {
        const fixture = fixtureFetch();
        const summary = await verifyClientDomains({
          scope: systemScope("test"),
          apply: false,
          issuer: ISSUER,
          limit: 25,
          log: () => undefined,
          pauseMs: 0,
          store: opened.store,
          timeoutMs: 1000,
          fetchDependencies: fixture.deps,
        });
        assert.equal(summary.verified, 2);
      } finally {
        await opened.close();
      }
      // SQLite's own -wal/-shm bookkeeping files may appear next to a WAL-mode file a reader opens; they hold no data.
      assert.deepEqual({ bytes: fileHash(path), files: dataFiles() }, before);
      assert.ok(!existsSync(`${path}-wal`) || statSync(`${path}-wal`).size === 0, "a dry run leaves no data in the write-ahead log");
    }
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the command never creates a SQLite file", () => {
  const dir = mkdtempSync(join(tmpdir(), "verify-client-domains-"));
  try {
    const missing = join(dir, "nope", "missing.sqlite");
    for (const apply of [false, true]) {
      assert.throws(() => openStore(fileArgs(missing, apply), {}), /never creates/);
    }
    assert.deepEqual(readdirSync(dir), []);
    assert.throws(() => openStore(fileArgs(null as never, false), {}), /PDPP_DATABASE_URL/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function runAgainst(opened: ReturnType<typeof openStore>, apply: boolean) {
  const fixture = fixtureFetch();
  try {
    return await verifyClientDomains({
      scope: systemScope("test"),
      apply,
      issuer: ISSUER,
      limit: 25,
      log: () => undefined,
      now: () => new Date(NOW),
      pauseMs: 0,
      store: opened.store,
      timeoutMs: 1000,
      fetchDependencies: fixture.deps,
    });
  } finally {
    await opened.close();
  }
}

test("a SQLite file and PDPP_DATABASE_URL together are refused before either database is opened", () => {
  const dir = mkdtempSync(join(tmpdir(), "verify-client-domains-"));
  try {
    const path = join(dir, "target.sqlite");
    initDb(path);
    seedAll();
    closeDb();
    const before = fileHash(path);
    for (const apply of [false, true]) {
      assert.throws(() => openStore(fileArgs(path, apply), { PDPP_DATABASE_URL: "postgres://unreachable.invalid/db" }), /Both PDPP_DATABASE_URL and --sqlite/);
    }
    assert.equal(fileHash(path), before);
    assert.deepEqual(readdirSync(dir).filter((name) => !/-(wal|shm)$/.test(name)), ["target.sqlite"]);
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--apply on an older SQLite file without the evidence table refuses and leaves the file byte-for-byte unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "verify-client-domains-"));
  try {
    const path = join(dir, "older.sqlite");
    initDb(path);
    seedAll();
    getDb().exec("DROP TABLE client_domain_verifications");
    closeDb();
    const before = fileHash(path);
    await assert.rejects(async () => runAgainst(openStore(fileArgs(path, true), {}), true), /client_domain_verifications does not exist/);
    assert.equal(fileHash(path), before, "no migration ran and the table was not created");
    initDb(path);
    const recreated = getDb().prepare("SELECT 1 FROM sqlite_master WHERE name = 'client_domain_verifications'").all().length;
    closeDb();
    assert.equal(recreated, 1, "sanity: initDb would have created it, which is what the refusal must not do");
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--apply on a current SQLite file writes only the verification rows and does not touch the schema", async () => {
  const dir = mkdtempSync(join(tmpdir(), "verify-client-domains-"));
  try {
    const path = join(dir, "current.sqlite");
    initDb(path);
    seedAll();
    const schema = () => JSON.stringify(getDb().prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all());
    const before = schema();
    closeDb();
    const summary = await runAgainst(openStore(fileArgs(path, true), {}), true);
    assert.equal(summary.verified, 2);
    initDb(path);
    assert.equal(schema(), before);
    assert.deepEqual(recordedRows().map((row) => row.client_id), [ids.second, ids.valid]);
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a limit of 0 is refused: it tries nothing, so it has no place to resume from", async () => {
  assert.throws(() => parseArgs(["--limit", "0"], {}), /--limit/);
  initDb();
  try {
    seedAll();
    await assert.rejects(run({ apply: false, limit: 0 }).result, /limit/);
    await assert.rejects(run({ apply: false, limit: 0, startAfter: ids.down }).result, /limit/);
    // Whatever the limit, a cursor is only ever a client that was actually tried.
    for (const limit of [1, 2, 3]) {
      const next = run({ apply: false, limit });
      const summary = await next.result;
      assert.equal(summary.resumeAfter, summary.remaining > 0 ? next.log.at(-1)?.client_id : null);
    }
  } finally {
    closeDb();
  }
});

test("a missing, empty or flag-looking argument is refused before any database is chosen", () => {
  for (const argv of [
    ["--sqlite"],
    ["--sqlite", "--apply"],
    ["--sqlite", ""],
    ["--client"],
    ["--client", "--apply"],
    ["--issuer", "--apply"],
    ["--issuer"],
    ["--start-after"],
    ["--start-after", "--limit", "5"],
    ["--limit", "--apply"],
    ["--pause-ms"],
    ["--timeout-ms", "--apply"],
  ]) {
    assert.throws(() => parseArgs(argv, {}), /needs a value|must be an integer/, JSON.stringify(argv));
  }
  // An unknown argument, a typo, and the --flag=value spelling are not silently ignored.
  for (const argv of [["--sqlite=/data/db.sqlite"], ["--aply"], ["stray"], ["--apply", "--limit=5"]]) {
    assert.throws(() => parseArgs(argv, {}), /Unknown argument/, JSON.stringify(argv));
  }
  // A single-valued flag given twice is ambiguous.
  assert.throws(() => parseArgs(["--sqlite", "a.db", "--sqlite", "b.db"], {}), /more than once/);
  assert.throws(() => parseArgs(["--issuer", "https://a.example", "--issuer", "https://b.example"], {}), /more than once/);
  // Valid spellings still parse, and --client may repeat.
  assert.deepEqual(parseArgs(["--sqlite", "a.db", "--apply", "--client", "x", "--client", "y"], {}).clients, ["x", "y"]);
});

/** A pg pool double that records what is asked of it. */
function fakePostgres() {
  const log: string[] = [];
  const pools: string[] = [];
  let released = 0;
  let ended = 0;
  const client = {
    query: async (sql: string) => {
      log.push(sql);
      return { rows: [], rowCount: 0 };
    },
    release: () => {
      released += 1;
    },
  };
  return {
    log,
    pools,
    get released() {
      return released;
    },
    get ended() {
      return ended;
    },
    createPool: (connectionString: string) => {
      pools.push(connectionString);
      return {
        connect: async () => client,
        end: async () => {
          ended += 1;
        },
      } as never;
    },
  };
}

test("a Postgres dry run is one read-only transaction on the URL exactly as given; --apply is not", async () => {
  const url = "postgres://ops@db.example/pdpp?options=-c%20search_path%3Dpdpp%20-c%20statement_timeout%3D5000&sslmode=require";
  const dry = fakePostgres();
  const opened = openStore({ ...fileArgs(null as never, false), sqlitePath: null }, { PDPP_DATABASE_URL: url }, { createPool: dry.createPool });
  await opened.store.readClients(systemScope("test"));
  await opened.close();
  assert.deepEqual(dry.pools, [url], "the URL, with its own options, is passed through untouched");
  assert.equal(dry.log[0], "BEGIN READ ONLY");
  assert.equal(dry.log.at(-1), "ROLLBACK");
  assert.equal(dry.released, 1);
  assert.equal(dry.ended, 1);

  const live = fakePostgres();
  const applying = openStore({ ...fileArgs(null as never, true), sqlitePath: null }, { PDPP_DATABASE_URL: url }, { createPool: live.createPool });
  await applying.store.readClients(systemScope("test"));
  await applying.close();
  assert.ok(!live.log.some((sql) => /BEGIN|ROLLBACK/.test(sql)));
  assert.deepEqual(live.pools, [url]);
});

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

test("a Postgres dry run's store cannot write", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(POSTGRES_URL);
  const url = POSTGRES_URL;
  await initPostgresStorage({ backend: "postgres", databaseUrl: url });
  await closePostgresStorage();
  const opened = openStore({ ...fileArgs(null as never, false), sqlitePath: null }, { PDPP_DATABASE_URL: url });
  try {
    await opened.store.readClients(systemScope("test"));
    await assert.rejects(
      opened.store.record({ client_id: "https://readonly.fixture.test/c.json", issuer: ISSUER, method: "https_document_refetch", verified_at: NOW }),
      /read-only transaction/
    );
  } finally {
    await opened.close();
  }
});

test("--apply opens no read-write handle until the evidence table is known to exist", async () => {
  const dir = mkdtempSync(join(tmpdir(), "verify-client-domains-"));
  try {
    const path = join(dir, "older.sqlite");
    initDb(path);
    seedAll();
    getDb().exec("DROP TABLE client_domain_verifications");
    closeDb();
    // The read-write open is the only one that sets a busy timeout, so a call to pragma means a writer was opened.
    const { SqliteDriver } = await import("../server/sqlite-driver.ts");
    const pragma = mock.method(SqliteDriver.prototype as unknown as { pragma: (source: string) => unknown }, "pragma");
    try {
      assert.throws(() => openStore(fileArgs(path, true), {}), /client_domain_verifications does not exist/);
      assert.equal(pragma.mock.callCount(), 0, "a table that is not there is found out on a read-only handle");
    } finally {
      pragma.mock.restore();
    }
    // With the table present, the writer is opened.
    initDb(path);
    closeDb();
    const opened = openStore(fileArgs(path, true), {});
    await opened.close();
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
