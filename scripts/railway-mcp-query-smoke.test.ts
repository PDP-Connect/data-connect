// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Offline tests for the Railway MCP smoke script. The HTTP driver uses fixture
// responses to check request ordering and owner identity without a live stack.

import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";

import { extractCsrfFieldValue, findSetCookiePair } from "./lib/owner-session.ts";
import {
  assertSeedRecordsPresent,
  buildSeedNdjson,
  classifyAnonymousMcpStatus,
  extractRecordsFromQueryResult,
  mcpInitializeMessage,
  mcpQueryRecordsMessage,
  mcpToolsListMessage,
  parseArgs,
  parseMcpResponseText,
  pkceChallenge,
  runLiveSmoke,
  SEED_CONNECTOR_ID,
  SEED_RECORDS,
  SEED_STREAM,
} from "./railway-mcp-query-smoke.ts";

const DETERMINISTIC_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T/;
const MISSING_REASON_PATTERN = /missing/;
const MCP_ERROR_REASON_PATTERN = /MCP error/;

test("seed corpus: keys and data.id agree (ingestRecord identity rule)", () => {
  assert.ok(SEED_RECORDS.length >= 1);
  for (const record of SEED_RECORDS) {
    assert.equal(typeof record.key, "string");
    assert.equal(record.data.id, record.key, "data.id must equal key or ingest rejects it");
    assert.match(record.emitted_at, DETERMINISTIC_ISO_PATTERN, "deterministic ISO emitted_at");
  }
});

test("buildSeedNdjson: one JSON record per line, round-trips", () => {
  const ndjson = buildSeedNdjson();
  const lines = ndjson.split("\n");
  assert.equal(lines.length, SEED_RECORDS.length);
  const parsed = lines.map((line) => JSON.parse(line));
  assert.deepEqual(parsed, SEED_RECORDS);
  // No trailing newline so the operation's non-empty-line filter sees exactly N.
  assert.ok(!ndjson.endsWith("\n"));
});

test("buildSeedNdjson: deterministic across calls (byte-identical)", () => {
  assert.equal(buildSeedNdjson(), buildSeedNdjson());
});

test("findSetCookiePair: extracts the named pair, ignores attributes/others", () => {
  const headers = [
    "pdpp_owner_csrf=abc123; Path=/; HttpOnly; SameSite=Lax",
    "pdpp_owner_session=sess999; Path=/; Secure; HttpOnly",
  ];
  assert.equal(findSetCookiePair(headers, "pdpp_owner_csrf"), "pdpp_owner_csrf=abc123");
  assert.equal(findSetCookiePair(headers, "pdpp_owner_session"), "pdpp_owner_session=sess999");
  assert.equal(findSetCookiePair(headers, "missing"), null);
});

test("extractCsrfFieldValue: reads the hidden _csrf input", () => {
  const html = '<form><input type="hidden" name="_csrf" value="tok-42" /><input name="password"></form>';
  assert.equal(extractCsrfFieldValue(html), "tok-42");
  assert.equal(extractCsrfFieldValue("<form>no csrf here</form>"), null);
});

test("mcp framing: initialize/tools.list/query_records are well-formed JSON-RPC", () => {
  const init = mcpInitializeMessage(7);
  assert.equal(init.jsonrpc, "2.0");
  assert.equal(init.id, 7);
  assert.equal(init.method, "initialize");

  const list = mcpToolsListMessage(8);
  assert.equal(list.method, "tools/list");

  const query = mcpQueryRecordsMessage(SEED_STREAM, { sort: "-emitted_at", limit: 10 }, 9);
  assert.equal(query.method, "tools/call");
  assert.equal(query.params.name, "query_records");
  const queryArguments = query.params.arguments as { limit: number; sort: string; stream: string };
  assert.equal(queryArguments.stream, SEED_STREAM);
  assert.equal(queryArguments.sort, "-emitted_at");
  assert.equal(queryArguments.limit, 10);
});

test("parseMcpResponseText: handles application/json", () => {
  const rpc = parseMcpResponseText("application/json", '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}');
  assert.equal((rpc?.result as { ok?: boolean } | undefined)?.ok, true);
});

test("parseMcpResponseText: handles SSE text/event-stream framing", () => {
  const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n';
  const rpc = parseMcpResponseText("text/event-stream", sse);
  assert.equal((rpc?.result as { ok?: boolean } | undefined)?.ok, true);
});

test("parseMcpResponseText: empty body yields null", () => {
  assert.equal(parseMcpResponseText("application/json", ""), null);
});

test("extractRecordsFromQueryResult: bare array, {data}, {records}, and empty", () => {
  const asArray = { result: { structuredContent: { data: [{ key: "a" }] } } };
  assert.deepEqual(extractRecordsFromQueryResult(asArray), [{ key: "a" }]);

  const asData = { result: { structuredContent: { data: { data: [{ key: "b" }] } } } };
  assert.deepEqual(extractRecordsFromQueryResult(asData), [{ key: "b" }]);

  const asRecords = { result: { structuredContent: { data: { records: [{ key: "c" }] } } } };
  assert.deepEqual(extractRecordsFromQueryResult(asRecords), [{ key: "c" }]);

  assert.deepEqual(extractRecordsFromQueryResult({ result: {} }), []);
});

test("assertSeedRecordsPresent: passes when all seeded keys are returned", () => {
  const rpc = {
    result: {
      structuredContent: {
        data: { data: SEED_RECORDS.map((r) => ({ key: r.key, data: r.data })) },
      },
    },
  };
  const verdict = assertSeedRecordsPresent(rpc);
  assert.equal(verdict.ok, true);
  assert.deepEqual(
    verdict.foundKeys,
    SEED_RECORDS.map((r) => r.key)
  );
});

test("assertSeedRecordsPresent: matches on data.id when key is absent", () => {
  const rpc = {
    result: { structuredContent: { data: SEED_RECORDS.map((r) => ({ data: r.data })) } },
  };
  assert.equal(assertSeedRecordsPresent(rpc).ok, true);
});

test("assertSeedRecordsPresent: fails when a seeded key is missing", () => {
  const rpc = { result: { structuredContent: { data: [{ key: SEED_RECORDS[0]?.key }] } } };
  const verdict = assertSeedRecordsPresent(rpc);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason ?? "", MISSING_REASON_PATTERN);
});

test("assertSeedRecordsPresent: fails on an MCP tool error", () => {
  const rpc = { result: { isError: true, content: [{ type: "text", text: "nope" }] } };
  const verdict = assertSeedRecordsPresent(rpc);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason ?? "", MCP_ERROR_REASON_PATTERN);
});

test("classifyAnonymousMcpStatus: 401/403 refuse, 2xx is a hard failure", () => {
  assert.deepEqual(classifyAnonymousMcpStatus(401), { refused: true, code: "unauthorized" });
  assert.deepEqual(classifyAnonymousMcpStatus(403), { refused: true, code: "forbidden" });
  assert.equal(classifyAnonymousMcpStatus(200).refused, false);
  assert.equal(classifyAnonymousMcpStatus(204).refused, false);
  assert.equal(classifyAnonymousMcpStatus(500).refused, true);
});

test("pkceChallenge: deterministic base64url S256 of the verifier", () => {
  // RFC 7636 Appendix B reference vector.
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  assert.equal(pkceChallenge(verifier), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("parseArgs: parses origin, owner-password, subject, json, help", () => {
  const parsed = parseArgs([
    "node",
    "script",
    "--origin",
    "https://x.up.railway.app",
    "--owner-password",
    "secret",
    "--subject",
    "owner_x",
    "--json",
  ]);
  assert.equal(parsed.origin, "https://x.up.railway.app");
  assert.equal(parsed.ownerPassword, "secret");
  assert.equal(parsed.subjectId, "owner_x");
  assert.equal(parsed.json, true);
  assert.equal(parseArgs(["node", "script", "--help"]).help, true);
});

test("parseArgs: --no-seed sets noSeed; absent leaves it falsy", () => {
  assert.equal(parseArgs(["node", "script", "--origin", "x", "--no-seed"]).noSeed, true);
  assert.equal(parseArgs(["node", "script", "--origin", "x"]).noSeed, undefined);
});

test.each([[], [""], [" \t "], ["--no-seed"], ["-h"]])("parseArgs: rejects malformed --subject %j", (...values) => {
  assert.throws(() => parseArgs(["node", "script", "--subject", ...values]), /--subject requires an owner subject ID/);
});

test("seed constants are wired to the spotify fixture connector", () => {
  assert.equal(SEED_CONNECTOR_ID, "https://registry.pdpp.dev/connectors/spotify");
  assert.equal(SEED_STREAM, "top_artists");
});

const SMOKE_ORIGIN = "http://127.0.0.1:43210";
const OWNER_A = "fixture-owner-a";
const OWNER_B = "fixture-owner-b";
type SmokeReply = readonly [route: string, response: Response, check?: (init?: RequestInit) => void];

function stubSmokeFetch(replies: SmokeReply[]) {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, SMOKE_ORIGIN);
    const call = `${init?.method ?? "GET"} ${url.pathname}`;
    const next = replies.shift();
    assert.ok(next, `unexpected request: ${call}`);
    assert.equal(call, next[0]);
    next[2]?.(init);
    return next[1];
  }));
}

function ownerLoginReplies(): SmokeReply[] {
  return [
    ["GET /owner/login", new Response('<input type="hidden" name="_csrf" value="fixture-csrf" />', {
      headers: { "set-cookie": "pdpp_owner_csrf=fixture-csrf" },
    })],
    ["POST /owner/login", new Response(null, {
      status: 303, headers: { "set-cookie": "pdpp_owner_session=fixture-session-a" },
    })],
  ];
}

function ownerBearerReply(subject?: string): SmokeReply {
  return ["POST /oauth/owner_bearer", Response.json({ access_token: "fixture-console-bearer", subject_id: subject })];
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test.each([true, false])("explicit wrong subject stops before fixture writes (seed=%s)", async (seed) => {
  const replies = [...ownerLoginReplies(), ownerBearerReply(OWNER_A)];
  stubSmokeFetch(replies);
  await assert.rejects(
    runLiveSmoke({ origin: SMOKE_ORIGIN, ownerPassword: "fixture-password-a", subjectId: OWNER_B, seed }),
    /authenticated owner does not match the requested subject/i
  );
  assert.deepEqual(replies, []);
});

test("an explicit subject requires the server to report the bearer owner", async () => {
  const replies = [...ownerLoginReplies(), ownerBearerReply()];
  stubSmokeFetch(replies);
  await assert.rejects(
    runLiveSmoke({ origin: SMOKE_ORIGIN, ownerPassword: "fixture-password-a", subjectId: OWNER_A }),
    /did not identify the authenticated owner/i
  );
  assert.deepEqual(replies, []);
});

function seedReplies(): SmokeReply[] {
  return [
    ["POST /connectors", new Response(null, { status: 201 })],
    [`POST /v1/ingest/${SEED_STREAM}`, Response.json({ records_accepted: SEED_RECORDS.length })],
  ];
}

function mcpQueryReplies(): SmokeReply[] {
  const requestUri = "urn:fixture:smoke:consent";
  const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
  return [
    ["POST /mcp", new Response(null, { status: 401 })],
    ["POST /oauth/register", Response.json({ client_id: "fixture-client" }, { status: 201 })],
    ["GET /oauth/authorize", redirect(`/consent?request_uri=${encodeURIComponent(requestUri)}`)],
    ["GET /consent", new Response("")],
    ["POST /consent/review", Response.json({ approval_review: {}, approval_review_revision: "fixture-revision", request_uri: requestUri })],
    ["POST /consent/approve", redirect("https://client.example/callback?code=fixture-code")],
    ["POST /oauth/token", Response.json({ access_token: "fixture-client-token" })],
    ["POST /mcp", Response.json({ result: {} })],
    ["POST /mcp", Response.json({ result: { tools: [{ name: "query_records" }] } })],
    ["POST /mcp", Response.json({ result: { structuredContent: { data: SEED_RECORDS } } })],
  ];
}

test.each([
  { seed: true, subjectId: OWNER_A },
  { seed: false, subjectId: OWNER_A },
  { seed: true, subjectId: undefined },
  { seed: false, subjectId: undefined },
])("authenticated smoke reaches its scoped query ($seed, $subjectId)", async ({ seed, subjectId }) => {
  const replies = [
    ...ownerLoginReplies(),
    ...(seed || subjectId ? [ownerBearerReply(subjectId)] : []),
    ...(seed ? seedReplies() : []),
    ...mcpQueryReplies(),
  ];
  stubSmokeFetch(replies);
  await runLiveSmoke({ origin: SMOKE_ORIGIN, ownerPassword: "fixture-password-a", subjectId, seed });
  assert.deepEqual(replies, []);
});

test("open seeding still uses owner_local by default", async () => {
  const replies: SmokeReply[] = [
    ["POST /oauth/device_authorization", Response.json({ device_code: "fixture-device", user_code: "fixture-user" })],
    ["POST /device/approve", new Response(null), (init) => {
      assert.equal(JSON.parse(String(init?.body)).subject_id, "owner_local");
    }],
    ["POST /oauth/token", Response.json({ access_token: "fixture-device-token" })],
    ...seedReplies(),
    ...mcpQueryReplies(),
  ];
  stubSmokeFetch(replies);
  await runLiveSmoke({ origin: SMOKE_ORIGIN, ownerPassword: "" });
  assert.deepEqual(replies, []);
});

test("open no-seed with an explicit subject stops before any request", async () => {
  stubSmokeFetch([]);
  await assert.rejects(
    runLiveSmoke({ origin: SMOKE_ORIGIN, ownerPassword: "", subjectId: OWNER_A, seed: false }),
    /an explicit subject in --no-seed mode requires owner sign-in/i
  );
  assert.equal(vi.mocked(fetch).mock.calls.length, 0);
});

test("open no-seed without an explicit subject still runs the scoped query", async () => {
  const replies = mcpQueryReplies();
  stubSmokeFetch(replies);
  await runLiveSmoke({ origin: SMOKE_ORIGIN, ownerPassword: "", seed: false });
  assert.deepEqual(replies, []);
});
