// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs } from "../scripts/repair/verify-client-domains.ts";
import * as spine from "../lib/spine.ts";
import { readAppHistory } from "../lib/app-history.ts";
import {
  type ClientVerificationEntry,
  sqliteClientDomainVerificationStore,
  verifyClientDomains,
} from "../server/client-domain-verification.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { systemScope } from "../server/person-scope.ts";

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
    assert.deepEqual(summary, { alreadyEvidenced: 1, failed: 5, remaining: 0, skipped: 1, verified: 2 });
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
    const apps = await spine.listAppAccessSqlite(OWNER, NOW);
    const history = await readAppHistory(OWNER, { first: "2026-11-24", last: "2026-11-25", offset: 0 }, "sqlite");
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
    assert.deepEqual(await named.result, { alreadyEvidenced: 0, failed: 0, remaining: 0, skipped: 0, verified: 0 });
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
    assert.deepEqual(await limited.result, { alreadyEvidenced: 1, failed: 1, remaining: 7, skipped: 0, verified: 0 });
    assert.equal(limited.fixture.calls.length, 1);
    await assert.rejects(run({ issuer: null }).result, /issuer/);
  } finally {
    closeDb();
  }
});

test("the command's defaults are bounded and read the issuer from the environment", () => {
  const args = parseArgs(["--apply", "--client", "https://a.example/c.json", "--client", "https://b.example/c.json"], { AS_PUBLIC_URL: ISSUER });
  assert.deepEqual(args, { apply: true, clients: ["https://a.example/c.json", "https://b.example/c.json"], issuer: ISSUER, limit: 25, pauseMs: 500, sqlitePath: null, timeoutMs: 5000 });
  assert.equal(parseArgs([], {}).apply, false);
  assert.throws(() => parseArgs(["--limit", "100000"], {}), /--limit/);
});
