// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { getPdppCacheLayout, writePdppSecretFile } from "../src/cache-layout.ts";
import { runCli } from "../src/index.ts";
import { buildReadRequest, runRead } from "../src/read/commands.ts";

const PROVIDER = "https://provider.test";

test("read help advertises grant-scoped read commands", async () => {
  const captured = captureIo();
  const code = await runCli(["read", "--help"], captured.io);

  assert.equal(code, 0);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(captured.stdout(), /read schema/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(captured.stdout(), /read streams/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(captured.stdout(), /read query-records/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(captured.stdout(), /read fetch/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(captured.stdout(), /read search/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(captured.stdout(), /read aggregate/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(captured.stdout(), /read schema .*--stream <name>.*--connection-id <cin>/s);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.doesNotMatch(captured.stdout(), /connector-instance-id/);
});

test("read schema maps compact stream and connection selectors through cached grant", async () => {
  const cacheRoot = await makeCredentialCache("schema-token");
  const calls: { url: URL; init: Record<string, unknown> }[] = [];
  const originalFetch = globalThis.fetch;
  // biome-ignore lint/suspicious/useAwait: mocks the fetch(...) => Promise<Response> contract; async is required to satisfy the type even though this mock body never awaits.
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ url, init });

    assert.equal(url.pathname, "/v1/schema");
    assert.equal(url.searchParams.get("view"), "compact");
    assert.equal(url.searchParams.get("stream"), "messages");
    assert.equal(url.searchParams.get("connection_id"), "cin_slack");
    assert.equal(init.headers.Authorization, "Bearer schema-token");

    return jsonResponse(200, {
      object: "schema",
      detail: "compact",
      connectors: [{ stream_count: 1, streams: [{ name: "messages" }] }],
    });
  };

  try {
    const captured = captureIo();
    const code = await runCli(
      [
        "read",
        "schema",
        PROVIDER,
        "--view",
        "compact",
        "--stream",
        "messages",
        "--connection-id",
        "cin_slack",
        "--cache-root",
        cacheRoot,
      ],
      captured.io
    );

    assert.equal(code, 0);
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(captured.stdout()).detail, "compact");
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    assert.doesNotMatch(captured.stdout(), /schema-token/);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

test("read query-records uses cached grant, builds query params, and writes warnings to stderr", async () => {
  const cacheRoot = await makeCredentialCache("query-token");
  const calls: { url: URL; init: Record<string, unknown> }[] = [];
  const originalFetch = globalThis.fetch;
  // biome-ignore lint/suspicious/useAwait: mocks the fetch(...) => Promise<Response> contract; async is required to satisfy the type even though this mock body never awaits.
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ url, init });

    assert.equal(url.pathname, "/v1/streams/messages/records");
    assert.equal(url.searchParams.get("connection_id"), "cin_slack");
    assert.equal(url.searchParams.get("limit"), "1");
    assert.equal(url.searchParams.getAll("fields").join(","), "id,text");
    assert.equal(url.searchParams.get("count"), "exact");
    assert.equal(url.searchParams.get("filter[sent_at][gte]"), "2026-01-01T00:00:00Z");
    assert.equal(init.headers.Authorization, "Bearer query-token");

    return jsonResponse(200, {
      object: "list",
      data: [{ id: "m1", text: "hello" }],
      has_more: false,
      next_cursor: null,
      meta: { warnings: [{ code: "count_downgraded", message: "exact count unavailable" }] },
    });
  };

  try {
    const captured = captureIo();
    const code = await runCli(
      [
        "read",
        "query-records",
        PROVIDER,
        "messages",
        "--connection-id",
        "cin_slack",
        "--limit",
        "1",
        "--fields",
        "id,text",
        "--count",
        "exact",
        "--filter-json",
        '{"sent_at":{"gte":"2026-01-01T00:00:00Z"}}',
        "--cache-root",
        cacheRoot,
      ],
      captured.io
    );

    assert.equal(code, 0);
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(captured.stdout()).data, [{ id: "m1", text: "hello" }]);
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    assert.match(captured.stderr(), /warning: count_downgraded/);
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    assert.doesNotMatch(captured.stdout(), /query-token/);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

test("read fetch forwards projection fields through cached grant", async () => {
  const cacheRoot = await makeCredentialCache("fetch-token");
  const calls: { url: URL; init: Record<string, unknown> }[] = [];
  const originalFetch = globalThis.fetch;
  // biome-ignore lint/suspicious/useAwait: mocks the fetch(...) => Promise<Response> contract (or Response.text()/json()); async is required to satisfy the type even though this mock body never awaits.
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ url, init });

    assert.equal(url.pathname, "/v1/streams/messages/records/messages%3Am1");
    assert.equal(url.searchParams.get("connection_id"), "cin_slack");
    assert.equal(url.searchParams.getAll("fields").join(","), "id,sent_at");
    assert.equal(init.headers.Authorization, "Bearer fetch-token");

    return jsonResponse(200, { object: "record", data: { id: "messages:m1", sent_at: "2026-06-09T00:00:00Z" } });
  };

  try {
    const captured = captureIo();
    const code = await runCli(
      [
        "read",
        "fetch",
        PROVIDER,
        "messages",
        "messages:m1",
        "--connection-id",
        "cin_slack",
        "--fields",
        "id,sent_at",
        "--cache-root",
        cacheRoot,
      ],
      captured.io
    );

    assert.equal(code, 0);
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(captured.stdout()).data, { id: "messages:m1", sent_at: "2026-06-09T00:00:00Z" });
  } finally {
    globalThis.fetch = originalFetch;
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

test("read field-window forwards bounded field reads through cached grant", async () => {
  const cacheRoot = await makeCredentialCache("field-window-token");
  const calls: { url: URL; init: Record<string, unknown> }[] = [];
  const originalFetch = globalThis.fetch;
  // biome-ignore lint/suspicious/useAwait: mocks the fetch(...) => Promise<Response> contract (or Response.text()/json()); async is required to satisfy the type even though this mock body never awaits.
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ url, init });

    assert.equal(url.pathname, "/v1/streams/messages/records/messages%3Am1/field-window");
    assert.equal(url.searchParams.get("connection_id"), "cin_slack");
    assert.equal(url.searchParams.get("field"), "text");
    assert.equal(url.searchParams.get("q"), "Hyperlane");
    assert.equal(url.searchParams.get("offset_chars"), "0");
    assert.equal(url.searchParams.get("limit_chars"), "512");
    assert.equal(url.searchParams.get("before_chars"), "100");
    assert.equal(url.searchParams.get("after_chars"), "200");
    assert.equal(init.headers.Authorization, "Bearer field-window-token");

    return jsonResponse(200, {
      object: "field_window",
      data: {
        text: "bounded Hyperlane evidence",
        window: { complete: false, next_offset_chars: 512 },
      },
    });
  };

  const captured = captureIo();
  try {
    const code = await runCli(
      [
        "read",
        "field-window",
        PROVIDER,
        "messages",
        "messages:m1",
        "--field",
        "text",
        "--q",
        "Hyperlane",
        "--offset-chars",
        "0",
        "--limit-chars",
        "512",
        "--before-chars",
        "100",
        "--after-chars",
        "200",
        "--connection-id",
        "cin_slack",
        "--cache-root",
        cacheRoot,
      ],
      captured.io
    );
    assert.equal(code, 0);
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(captured.stdout()).data.text, "bounded Hyperlane evidence");
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    assert.doesNotMatch(captured.stdout(), /field-window-token/);
    assert.equal(captured.stderr(), "");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

test("read search routes modes and stream scopes through cached grant", async () => {
  const cacheRoot = await makeCredentialCache("search-token");
  const calls: { url: URL; init: Record<string, unknown> }[] = [];
  const originalFetch = globalThis.fetch;
  // biome-ignore lint/suspicious/useAwait: mocks the fetch(...) => Promise<Response> contract (or Response.text()/json()); async is required to satisfy the type even though this mock body never awaits.
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ url, init });

    assert.equal(url.pathname, "/v1/search/hybrid");
    assert.equal(url.searchParams.get("q"), "pdpp");
    assert.equal(url.searchParams.get("connection_id"), "cin_slack");
    assert.deepEqual(url.searchParams.getAll("streams"), ["messages", "channels"]);
    assert.equal(url.searchParams.get("limit"), "3");
    assert.equal(init.headers.Authorization, "Bearer search-token");

    return jsonResponse(200, { object: "list", data: [{ id: "messages:m1" }] });
  };

  try {
    const captured = captureIo();
    const code = await runCli(
      [
        "read",
        "search",
        PROVIDER,
        "pdpp",
        "--mode",
        "hybrid",
        "--streams",
        "messages,channels",
        "--connection-id",
        "cin_slack",
        "--limit",
        "3",
        "--cache-root",
        cacheRoot,
      ],
      captured.io
    );

    assert.equal(code, 0);
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(captured.stdout()).data, [{ id: "messages:m1" }]);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

test("read search preserves bounded evidence descriptors and read continuation in JSON", async () => {
  const cacheRoot = await makeCredentialCache("evidence-token");
  const originalFetch = globalThis.fetch;
  const hit = {
    id: "cin_slack/messages:m1",
    stream: "messages",
    record_key: "m1",
    connection_id: "cin_slack",
    snippet: { field: "text", text: "…Hyperlane…" },
    evidence_excerpts: [
      {
        object: "evidence_excerpt",
        field_path: "text",
        preview_text: "…using Hyperlane or LayerZero?…",
        truncated: true,
        provenance: "lexical_match",
        read: {
          object: "field_window_read",
          method: "GET",
          route: "/v1/streams/messages/records/m1/field-window",
          stream: "messages",
          record_id: "m1",
          field: "text",
          connection_id: "cin_slack",
        },
      },
    ],
  };
  // biome-ignore lint/suspicious/useAwait: mocks the fetch(...) => Promise<Response> contract (or Response.text()/json()); async is required to satisfy the type even though this mock body never awaits.
  globalThis.fetch = async (input) => {
    assert.equal(new URL(input).pathname, "/v1/search");
    return jsonResponse(200, { object: "list", data: [hit] });
  };

  try {
    const captured = captureIo();
    const code = await runCli(["read", "search", PROVIDER, "Hyperlane", "--cache-root", cacheRoot], captured.io);

    assert.equal(code, 0);
    // The CLI must NOT strip the evidence descriptor — a CLI user inspecting a
    // search result gets the bounded preview AND the read continuation needed
    // to follow it, matching MCP/REST parity.
    const [record] = JSON.parse(captured.stdout()).data;
    const [excerpt] = record.evidence_excerpts;
    assert.equal(excerpt.preview_text, "…using Hyperlane or LayerZero?…");
    assert.equal(excerpt.truncated, true);
    assert.equal(excerpt.read.route, "/v1/streams/messages/records/m1/field-window");
    assert.equal(excerpt.read.field, "text");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

test("read commands reject owner-token flags without sending a request", async () => {
  const cacheRoot = await makeCredentialCache("client-read-token");
  const calls: { url: URL; init: Record<string, unknown> }[] = [];
  const originalFetch = globalThis.fetch;
  // biome-ignore lint/suspicious/useAwait: mocks the fetch(...) => Promise<Response> contract (or Response.text()/json()); async is required to satisfy the type even though this mock body never awaits.
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ url, init });

    assert.equal(url.searchParams.has("owner_token"), false);
    assert.equal(init.headers.Authorization, "Bearer client-read-token");

    return jsonResponse(200, { object: "schema", connectors: [] });
  };

  try {
    const captured = captureIo();
    const code = await runCli(
      ["read", "schema", PROVIDER, "--owner-token", "owner-secret", "--cache-root", cacheRoot],
      captured.io
    );

    assert.equal(code, 2);
    assert.equal(calls.length, 0);
    assert.equal(JSON.parse(captured.stderr()).param, "owner-token");
    assert.ok(!captured.stderr().includes("owner-secret"));
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    assert.doesNotMatch(captured.stdout(), /owner-secret|client-read-token/);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

test("read aggregate builds group_by_time aggregate requests from cached grant", async () => {
  const cacheRoot = await makeCredentialCache("aggregate-token");
  const calls: { url: URL; init: Record<string, unknown> }[] = [];
  const originalFetch = globalThis.fetch;
  // biome-ignore lint/suspicious/useAwait: mocks the fetch(...) => Promise<Response> contract (or Response.text()/json()); async is required to satisfy the type even though this mock body never awaits.
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ url, init });

    assert.equal(url.pathname, "/v1/streams/messages/aggregate");
    assert.equal(url.searchParams.get("connection_id"), "cin_slack");
    assert.equal(url.searchParams.get("metric"), "count");
    assert.equal(url.searchParams.get("group_by_time"), "sent_at");
    assert.equal(url.searchParams.get("granularity"), "day");
    assert.equal(init.headers.Authorization, "Bearer aggregate-token");

    return jsonResponse(200, { object: "aggregation", metric: "count", value: 12 });
  };

  try {
    const captured = captureIo();
    const code = await runCli(
      [
        "read",
        "aggregate",
        PROVIDER,
        "messages",
        "--metric",
        "count",
        "--group-by-time",
        "sent_at",
        "--granularity",
        "day",
        "--connection-id",
        "cin_slack",
        "--cache-root",
        cacheRoot,
      ],
      captured.io
    );

    assert.equal(code, 0);
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(captured.stdout()).value, 12);
    assert.equal(captured.stderr(), "");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

// Response shapes follow server/request-helpers.ts and the canonical list envelope.
for (const format of ["json", "jsonl", "table"]) {
  for (const allowPartial of [false, true]) {
    test(`partial_results preserves rows in ${format}, allow-partial=${allowPartial}`, async () => {
      await withReadResponse({ object: "list", data: [{ id: "returned-row" }], has_more: false, next_cursor: null, meta: { warnings: [{ code: "partial_results" }] } },
        ["--format", format, "--data", ...(allowPartial ? ["--allow-partial"] : [])], (code, captured) => {
          assert.equal(code, allowPartial ? 0 : 7);
          // A refused read writes no rows: stdout is data only for a read that is whole or accepted as partial.
          if (allowPartial) assert.ok(captured.stdout().includes("returned-row"));
          else assert.equal(captured.stdout(), "");
          assert.ok(captured.stderr().includes(allowPartial ? "partial_results" : "incomplete_results"));
          if (format === "json" && !allowPartial) assert.equal(JSON.parse(captured.stderr()).code, "incomplete_results");
        });
    });
  }
}

for (const format of ["json", "jsonl", "table"]) {
  for (const allowPartial of [false, true]) {
    for (const nextCursor of [undefined, "next-page", 123, "  "]) {
      const usable = nextCursor === "next-page";
      test(`has_more in ${format}, allow-partial=${allowPartial}, cursor=${JSON.stringify(nextCursor)}`, async () => {
        await withReadResponse({ object: "list", data: [{ id: "returned-row" }], has_more: true, next_cursor: nextCursor },
          ["--format", format, ...(allowPartial ? ["--allow-partial"] : [])], (code, captured) => {
            assert.equal(code, usable ? 0 : 7);
            if (usable) {
              assert.ok(captured.stdout().includes("returned-row"));
              assert.ok(captured.stdout().includes(nextCursor));
            } else {
              assert.equal(captured.stdout(), "");
              assert.ok(captured.stderr().includes("incomplete_results"));
            }
          });
      });
    }
  }
}

const badRecordPages = [
  ["non-boolean has_more", { object: "list", has_more: "false", next_cursor: null }],
  ["repeated requested cursor", { object: "list", has_more: true, next_cursor: "  opaque cursor  " }],
  ["non-list body", { object: "record", has_more: false, next_cursor: null }],
  ["terminal continuation", { object: "list", has_more: false, next_cursor: "next-page" }],
  ["terminal blank cursor", { object: "list", has_more: false, next_cursor: "  " }],
  ["terminal non-string cursor", { object: "list", has_more: false, next_cursor: 123 }],
] as const;

for (const allowPartial of [false, true]) {
  const partialFlags = allowPartial ? ["--allow-partial"] : [];
  test(`query-records accepts a terminal null cursor, allow-partial=${allowPartial}`, async () => {
    const terminal = { object: "list", data: [{ id: "terminal-row" }], has_more: false, next_cursor: null };
    await withReadResponse(terminal, partialFlags, (code, captured) => {
      assert.equal(code, 0);
      assert.deepEqual(JSON.parse(captured.stdout()), terminal);
      assert.equal(captured.stderr(), "");
    });
  });

  for (const [label, malformed] of badRecordPages) {
    test(`query-records refuses ${label}, allow-partial=${allowPartial}`, async () => {
      await withReadResponse({ data: [{ id: "never-print-this-row" }], ...malformed },
        ["--cursor", "  opaque cursor  ", ...partialFlags], (code, captured, url) => {
          assert.equal(url.searchParams.get("cursor"), "  opaque cursor  ");
          assert.equal(code, 7);
          assert.equal(captured.stdout(), "");
          assert.deepEqual(JSON.parse(captured.stderr()), {
            code: "incomplete_results",
            message: "Invalid list response",
            status: 200,
            param: null,
            request_id: "req_fixture",
            retryable: false,
          });
        });
    });
  }
}

test("manual pagination keeps a printed valid page and does not print the next malformed response", async () => {
  const cacheRoot = await makeCredentialCache("fixture-token");
  const captured = captureIo();
  const requests: Array<string | null> = [];
  const reply = (input: string | URL | Request) => {
    const cursor = new URL(input instanceof Request ? input.url : input).searchParams.get("cursor");
    requests.push(cursor);
    const page = cursor === null
      ? { object: "list", data: [{ id: "first-row" }], has_more: true, next_cursor: "second-page" }
      : { object: "record", data: [{ id: "bad-row" }], has_more: false, next_cursor: null };
    return Promise.resolve(new Response(JSON.stringify(page)));
  };
  const argv = ["query-records", PROVIDER, "messages", "--cache-root", cacheRoot, "--allow-partial"];
  try {
    assert.equal(await runRead(argv, captured.io, reply), 0);
    const first = captured.stdout();
    assert.deepEqual(requests, [null]);
    assert.equal(JSON.parse(first).data[0].id, "first-row");
    assert.equal(await runRead([...argv, "--cursor", "second-page"], captured.io, reply), 7);
    assert.deepEqual(requests, [null, "second-page"]);
    assert.equal(captured.stdout(), first);
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

for (const [command, args, flags] of [
  ["schema", [], {}], ["streams", [], {}], ["query-records", ["messages"], {}],
  ["fetch", ["messages", "id"], {}], ["field-window", ["messages", "id"], { field: "text" }],
  ["search", ["query"], {}], ["aggregate", ["messages"], { metric: "count" }],
]) {
  test(`${command} forwards explicit source selectors and rejects unknown flags`, () => {
    const selectors = command === "search" ? { "connection-id": "cin_two" } : { "connector-id": "chat", "connection-id": "cin_two" };
    const url = new URL(buildReadRequest(command, args, { ...flags, ...selectors }, PROVIDER).url);
    assert.equal(url.searchParams.get("connector_id"), command === "search" ? null : "chat");
    assert.equal(url.searchParams.get("connection_id"), "cin_two");
    if (command === "search") {
      assert.throws(() => buildReadRequest(command, args, { "connector-id": "chat" }, PROVIDER),
        (error) => error.details.param === "connector-id");
    }
    assert.throws(() => buildReadRequest(command, args, { ...flags, typo: "ignored" }, PROVIDER),
      (error) => error.details.param === "typo" && error.message.includes("Valid flags:"));
    assert.throws(() => buildReadRequest(command, args, { ...flags, "connection-id": " " }, PROVIDER),
      (error) => error.details.param === "connection-id" && error.message.includes("Missing value"));
    assert.throws(() => buildReadRequest(command, [...args, "surplus"], flags, PROVIDER),
      (error) => error.message === "Unexpected argument: surplus");
  });
}

for (const [command, args, flags, param, message] of [
  ["query-records", ["messages"], { fields: "," }, "fields", /Empty entry in --fields at position 1/],
  ["query-records", ["messages"], { fields: "id,,text" }, "fields", /Empty entry in --fields at position 2/],
  ["query-records", ["messages"], { fields: "id, " }, "fields", /Empty entry in --fields at position 2/],
  ["fetch", ["messages", "id"], { fields: ",id" }, "fields", /Empty entry in --fields at position 1/],
  ["search", ["query"], { streams: "," }, "streams", /Empty entry in --streams at position 1/],
  ["search", ["query"], { streams: "messages,,mail" }, "streams", /Empty entry in --streams at position 2/],
  ["query-records", ["messages"], { "filter-json": "{}" }, "filter-json", /--filter-json must name at least one field/],
  ["query-records", ["messages"], { "filter-json": '{"status":null}' }, "filter-json", /--filter-json for field "status"/],
  ["query-records", ["messages"], { "filter-json": '{"status":[]}' }, "filter-json", /--filter-json for field "status"/],
  ["query-records", ["messages"], { "filter-json": '{"status":["open",""]}' }, "filter-json", /one scalar value per field and operator/],
  ["query-records", ["messages"], { "filter-json": '{"status":["open","closed"]}' }, "filter-json", /one scalar value per field and operator/],
  ["query-records", ["messages"], { "filter-json": '{"status":{"gte":["a","b"]}}' }, "filter-json", /one scalar value per field and operator/],
  ["query-records", ["messages"], { "filter-json": '{"sent_at":{}}' }, "filter-json", /field "sent_at".*no operator/],
  ["query-records", ["messages"], { "filter-json": '{"sent_at":{"gte":null}}' }, "filter-json", /field "sent_at" operator "gte"/],
  ["query-records", ["messages"], { "filter-json": '{"sent_at":{"gte":[]}}' }, "filter-json", /field "sent_at" operator "gte"/],
  ["query-records", ["messages"], { "filter-json": '{"":"open"}' }, "filter-json", /Empty field name in --filter-json/],
  ["query-records", ["messages"], { "filter-json": '{"sent_at":{"":"2026-01-01"}}' }, "filter-json", /Empty operator in --filter-json for field "sent_at"/],
]) {
  test(`${command} refuses empty composite selector ${JSON.stringify(flags)}`, () => {
    assert.throws(
      () => buildReadRequest(command, args, flags, PROVIDER),
      (error) => error.details.param === param && message.test(error.message)
    );
  });
}

test("query-records preserves scalar selectors, including 0, false, empty and whitespace strings", () => {
  const url = new URL(
    buildReadRequest(
      "query-records",
      ["messages"],
      {
        fields: "id, text",
        "filter-json": '{"count":0,"read":false,"status":["open"],"note":"","label":" ","other":{"gte":""},"sent_at":{"gte":"2026-01-01T00:00:00Z"}}',
      },
      PROVIDER
    ).url
  );
  assert.deepEqual(url.searchParams.getAll("fields"), ["id", "text"]);
  assert.equal(url.searchParams.get("filter[count]"), "0");
  assert.equal(url.searchParams.get("filter[read]"), "false");
  assert.deepEqual(url.searchParams.getAll("filter[status]"), ["open"]);
  assert.equal(url.searchParams.get("filter[note]"), "");
  assert.equal(url.searchParams.get("filter[label]"), " ");
  assert.equal(url.searchParams.get("filter[other][gte]"), "");
  assert.equal(url.searchParams.get("filter[sent_at][gte]"), "2026-01-01T00:00:00Z");
});

for (const [argv, message] of [
  [["query-records", PROVIDER, "messages", "--connection-id="], "Missing value for --connection-id"],
  [["query-records", PROVIDER, "messages", "--connector-id="], "Missing value for --connector-id"],
  [["query-records", PROVIDER, "messages", "--allow-partial", "false"], "Unexpected argument: false"],
  [["search", PROVIDER, "two", "words"], "Unexpected argument: words"],
]) {
  test(`read refuses ${argv.slice(3).join(" ")} without sending a request`, async () => {
    const cacheRoot = await makeCredentialCache("fixture-token");
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = () => {
      requests += 1;
      return Promise.resolve(jsonResponse(200, { data: [] }));
    };
    try {
      const captured = captureIo();
      assert.equal(await runCli(["read", ...argv, "--cache-root", cacheRoot], captured.io), 2);
      const error = JSON.parse(captured.stderr());
      assert.equal(error.code, "invalid_argument");
      assert.equal(error.message, message);
      assert.equal(requests, 0);
    } finally {
      globalThis.fetch = originalFetch;
      await rm(cacheRoot, { recursive: true, force: true });
    }
  });
}

test("inline selector values preserve equals signs", async () => {
  await withReadResponse({ object: "list", data: [], has_more: false, next_cursor: null }, ["--connection-id=opaque=connection"], (code, _captured, url) => {
    assert.equal(code, 0);
    assert.equal(url.searchParams.get("connection_id"), "opaque=connection");
  });
});

test("read rejects command-specific unknown flags before fetching or loading credentials", async () => {
  const captured = captureIo();
  assert.equal(await runCli(["read", "query-records", PROVIDER, "messages", "--q", "ignored"], captured.io), 2);
  const error = JSON.parse(captured.stderr());
  assert.equal(error.code, "invalid_argument");
  assert.equal(error.param, "q");
  assert.ok(error.message.includes("--q"));
  assert.ok(error.message.includes("--connector-id"));
});

test("read query-records passes both explicit source selectors unchanged", async () => {
  await withReadResponse({ object: "list", data: [], has_more: false, next_cursor: null }, ["--connector-id", "https://registry.test/connectors/chat", "--connection-id", "cin_two"],
    (code, _captured, url) => {
      assert.equal(code, 0);
      assert.equal(url.searchParams.get("connector_id"), "https://registry.test/connectors/chat");
      assert.equal(url.searchParams.get("connection_id"), "cin_two");
    });
});

for (const [status, expected] of [[401, 3], [403, 4], [400, 1]]) {
  test(`read HTTP ${status} preserves typed diagnostics and Request-Id`, async () => {
    const choices = [{ connector_id: "chat", connection_id: "cin_one" }, { connector_id: "chat", connection_id: "cin_two" }];
    await withReadResponse({ error: { code: "ambiguous_connection", message: "Choose a connection", param: "connection_id", available_connections: choices } },
      [], (code, captured) => {
        assert.equal(code, expected);
        assert.deepEqual(JSON.parse(captured.stderr()), { code: "ambiguous_connection", message: "Choose a connection", status,
          param: "connection_id", request_id: "req_fixture", retryable: false, available_connections: choices });
      }, status);
  });
}

test("read text errors list available choices on one line", async () => {
  await withReadResponse({ error: { code: "ambiguous_connection", message: "Choose", available_connections: [{ connection_id: "cin_two" }] } },
    ["--format", "table"], (code, captured) => {
      assert.equal(code, 1);
      assert.ok(captured.stderr().includes("cin_two"));
      assert.ok(captured.stderr().includes("req_fixture"));
      assert.equal(captured.stderr().trim().split("\n").length, 1);
    }, 400);
});

test("read network failures have a distinct retryable diagnostic", async () => {
  await withReadResponse(null, [], (code, captured) => {
    assert.equal(code, 6);
    assert.equal(JSON.parse(captured.stderr()).code, "network_error");
    assert.equal(JSON.parse(captured.stderr()).retryable, true);
  });
});

test("read response-body network failures have the network exit code", async () => {
  const cacheRoot = await makeCredentialCache("fixture-token");
  try {
    const captured = captureIo();
    const code = await runRead(["streams", PROVIDER, "--cache-root", cacheRoot], captured.io, async () => ({
      status: 200,
      text: async () => { throw new Error("response interrupted"); },
    }));
    assert.equal(code, 6);
    assert.equal(JSON.parse(captured.stderr()).code, "network_error");
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

test("bare --allow-partial before the positionals does not swallow the provider URL", async () => {
  await withReadResponse({ object: "list", data: [{ id: "returned-row" }], has_more: false, next_cursor: null, meta: { warnings: [{ code: "partial_results" }] } }, [], (code, captured, url) => {
    assert.equal(code, 0);
    assert.equal(url.pathname, "/v1/streams/messages/records");
    assert.ok(captured.stdout().includes("returned-row"));
  }, 200, ["--allow-partial"]);
});

test("a switch never consumes the next argument, even a literal false", async () => {
  const cacheRoot = await makeCredentialCache("fixture-token");
  const originalFetch = globalThis.fetch;
  const requestedUrls: URL[] = [];
  globalThis.fetch = (input) => {
    requestedUrls.push(new URL(input));
    return Promise.resolve(
      jsonResponse(200, { object: "list", data: [], meta: { warnings: [{ code: "partial_results" }] } })
    );
  };
  try {
    const captured = captureIo();
    const code = await runCli(["read", "search", PROVIDER, "--allow-partial", "false", "--cache-root", cacheRoot],
      captured.io);
    assert.equal(code, 0);
    assert.equal(requestedUrls[0]?.searchParams.get("q"), "false");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

for (const [value, expectedCode] of [["true", 0], ["false", 7], ["yes", 2]]) {
  test(`--allow-partial=${value} exits ${expectedCode} on partial_results`, async () => {
    await withReadResponse({ object: "list", data: [{ id: "returned-row" }], has_more: false, next_cursor: null, meta: { warnings: [{ code: "partial_results" }] } },
      [`--allow-partial=${value}`], (code, captured) => {
        assert.equal(code, expectedCode);
        if (expectedCode === 2) {
          assert.equal(JSON.parse(captured.stderr()).param, "allow-partial");
        }
      });
  });
}

test("partial_results stays incomplete when the page also has a usable next_cursor", async () => {
  await withReadResponse(
    { object: "list", data: [{ id: "returned-row" }], has_more: true, next_cursor: "next-page", meta: { warnings: [{ code: "partial_results" }] } },
    [], (code, captured) => {
      assert.equal(code, 7);
      assert.equal(captured.stdout(), "");
      assert.equal(JSON.parse(captured.stderr()).code, "incomplete_results");
    });
});

async function withReadResponse(body, flags, check, status = 200, beforePositionals = []) {
  const cacheRoot = await makeCredentialCache("fixture-token");
  const originalFetch = globalThis.fetch;
  let requestedUrl;
  globalThis.fetch = async (input) => {
    requestedUrl = new URL(input);
    if (body === null) throw new Error("connection reset");
    return new Response(JSON.stringify(body), { status, headers: { "Request-Id": "req_fixture" } });
  };
  try {
    const captured = captureIo();
    const code = await runCli(
      ["read", "query-records", ...beforePositionals, PROVIDER, "messages", "--cache-root", cacheRoot, ...flags],
      captured.io
    );
    check(code, captured, requestedUrl);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(cacheRoot, { recursive: true, force: true });
  }
}

async function makeCredentialCache(accessToken) {
  const cacheRoot = await mkdtemp(join(tmpdir(), "pdpp-cli-read-"));
  const layout = getPdppCacheLayout(cacheRoot);
  writePdppSecretFile(
    layout.credentialFile(PROVIDER),
    `${JSON.stringify(
      {
        provider_url: PROVIDER,
        authorization_server: PROVIDER,
        scope: "pdpp:read",
        client: { client_id: "test-client" },
        credential: { access_token: accessToken, token_type: "Bearer" },
        created_at: "2026-06-08T00:00:00.000Z",
      },
      null,
      2
    )}\n`
  );
  return cacheRoot;
}

function captureIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: {
        write: (chunk) => {
          stdout += chunk;
        },
      },
      stderr: {
        write: (chunk) => {
          stderr += chunk;
        },
      },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

function jsonResponse(status, body) {
  return {
    status,
    statusText: status >= 200 && status < 300 ? "OK" : "Error",
    headers: {
      get(name) {
        if (name.toLowerCase() === "content-type") {
          return "application/json";
        }
        return null;
      },
    },
    // biome-ignore lint/suspicious/useAwait: mocks the fetch(...) => Promise<Response> contract (or Response.text()/json()); async is required to satisfy the type even though this mock body never awaits.
    async text() {
      return JSON.stringify(body);
    },
  };
}

// Reading everything out, page by page: --data must not throw away the way on.
test("--data keeps the way to the next page: a has_more page names its cursor on stderr", async () => {
  await withReadResponse(
    { object: "list", data: [{ id: "first-row" }], has_more: true, next_cursor: "second-page" },
    ["--data", "--format", "jsonl"],
    (code, captured) => {
      assert.equal(code, 0);
      assert.ok(captured.stdout().includes("first-row"));
      assert.ok(captured.stderr().includes("second-page"), `stderr was: ${captured.stderr()}`);
    }
  );
});

test("--data keeps the sync token of a terminal changes page on stderr", async () => {
  await withReadResponse(
    { object: "list", data: [{ id: "changed-row" }], has_more: false, next_changes_since: "sync-token-2" },
    ["--data", "--format", "jsonl", "--changes-since", "beginning"],
    (code, captured) => {
      assert.equal(code, 0);
      assert.ok(captured.stdout().includes("changed-row"));
      assert.ok(captured.stderr().includes("sync-token-2"), `stderr was: ${captured.stderr()}`);
    }
  );
});

test("search refuses a page that repeats the requested cursor", async () => {
  const cacheRoot = await makeCredentialCache("fixture-token");
  const captured = captureIo();
  const reply = () =>
    Promise.resolve(
      new Response(JSON.stringify({ object: "list", data: [{ id: "hit-1" }], has_more: true, next_cursor: "c1" }))
    );
  try {
    const code = await runRead(["search", PROVIDER, "q", "--cursor", "c1", "--cache-root", cacheRoot], captured.io, reply);
    assert.equal(code, 7);
    assert.equal(captured.stdout(), "");
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

test("search does not end with success on a non-JSON 200 body", async () => {
  const cacheRoot = await makeCredentialCache("fixture-token");
  const captured = captureIo();
  const reply = () => Promise.resolve(new Response("<html>upstream error</html>", { status: 200 }));
  try {
    const code = await runRead(["search", PROVIDER, "q", "--cache-root", cacheRoot], captured.io, reply);
    assert.notEqual(code, 0);
    assert.equal(captured.stdout(), "");
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

test("ordinary search page shape uses the shared continuation check without discarding legacy pages", async () => {
  const cacheRoot = await makeCredentialCache("fixture-token");
  try {
    for (const [body, status] of [
      [{ object: "list", data: [] }, 0],
      [{ object: "list", data: [], has_more: false, next_cursor: null }, 0],
      [{ object: "list", data: [], has_more: true, next_cursor: "c2" }, 0],
      [{ object: "list", data: [], has_more: false, next_cursor: "c2" }, 7],
      [{ object: "list", data: {}, has_more: false }, 7],
      [{ object: "list", data: [], has_more: "false" }, 7],
      [{ object: "record", data: [] }, 7],
    ] as const) {
      const captured = captureIo();
      const code = await runRead(["search", PROVIDER, "q", "--cache-root", cacheRoot], captured.io,
        () => Promise.resolve(new Response(JSON.stringify(body))));
      assert.equal(code, status);
      if (status === 0) assert.deepEqual(JSON.parse(captured.stdout()), body);
      else assert.equal(captured.stdout(), "");
    }
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

test("a terminal --data read prints only rows, with no continuation line", async () => {
  await withReadResponse({ object: "list", data: [{ id: "ordinary-row" }], has_more: false, next_cursor: null },
    ["--data"], (code, captured) => {
      assert.equal(code, 0);
      assert.deepEqual(JSON.parse(captured.stdout()), [{ id: "ordinary-row" }]);
      assert.equal(captured.stderr(), "");
    });
});

test("ordinary JSON read commands refuse empty and non-JSON success bodies", async () => {
  const cacheRoot = await makeCredentialCache("fixture-token");
  try {
    for (const [command, args] of [
      ["schema", []], ["streams", []], ["query-records", ["messages"]],
      ["fetch", ["messages", "row"]], ["field-window", ["messages", "row", "--field", "text"]],
      ["search", ["q"]], ["aggregate", ["messages", "--metric", "count"]],
    ] as const) {
      for (const raw of ["", "<html>not JSON</html>"]) {
        const captured = captureIo();
        const code = await runRead([command, PROVIDER, ...args, "--cache-root", cacheRoot], captured.io,
          () => Promise.resolve(new Response(raw, { status: 200 })));
        assert.equal(code, 7);
        assert.equal(captured.stdout(), "");
      }
    }
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }
});
