// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit coverage for the UNTESTED CLI request/response read-model shapers:
 *   - appendQuery (`cli/lib/common.js`): builds a URL with query params, SKIPPING
 *     undefined/null/empty-string values and coercing the rest to strings
 *     (overwriting an existing same-named param).
 *   - extractReferenceQueryMetadata (`cli/lib/fetch.js`): reads the reference
 *     `Request-Id` / `PDPP-Reference-Trace-Id` response headers into
 *     `{request_id, reference_trace_id}` (null when absent).
 *   - attachReferenceQueryMetadata (`cli/lib/fetch.js`): merges those into a
 *     plain-object response body (only the keys that are present); leaves
 *     non-object bodies (null / array) untouched.
 *
 * These tests need no DB or server; the transport tests replace Fetch with in-memory responses.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { runProvider } from "../cli/commands/provider.ts";
import { parseArgs } from "../cli/lib/args.ts";
import { appendQuery } from "../cli/lib/common.ts";
import { attachReferenceQueryMetadata, extractReferenceQueryMetadata, fetchJson } from "../cli/lib/fetch.ts";

// Real Fetch Headers built from a plain map.
function headers(map: Record<string, string> = {}): Headers {
  return new Headers(map);
}

// --- appendQuery ------------------------------------------------------------

test("appendQuery: appends provided params and coerces values to strings", () => {
  assert.equal(appendQuery("https://rs.example.com/p", { a: "1", b: 2 }), "https://rs.example.com/p?a=1&b=2");
});

test("appendQuery: skips undefined, null, and empty-string values", () => {
  assert.equal(
    appendQuery("https://rs.example.com/p", { a: "", b: null, c: undefined, d: "keep" }),
    "https://rs.example.com/p?d=keep",
    "only non-empty values are set"
  );
});

test("appendQuery: overwrites an existing same-named query param", () => {
  assert.equal(appendQuery("https://rs.example.com/p?a=old", { a: "new" }), "https://rs.example.com/p?a=new");
});

test("appendQuery: an empty params object leaves the URL unchanged", () => {
  assert.equal(appendQuery("https://rs.example.com/p?x=1", {}), "https://rs.example.com/p?x=1");
});

// --- extractReferenceQueryMetadata ------------------------------------------

test("extractReferenceQueryMetadata: reads both reference headers", () => {
  assert.deepEqual(
    extractReferenceQueryMetadata(headers({ "PDPP-Reference-Trace-Id": "trace_1", "Request-Id": "req_1" })),
    { reference_trace_id: "trace_1", request_id: "req_1" }
  );
});

test("extractReferenceQueryMetadata: absent headers => null fields", () => {
  assert.deepEqual(extractReferenceQueryMetadata(headers({})), { reference_trace_id: null, request_id: null });
  assert.deepEqual(
    extractReferenceQueryMetadata(undefined),
    { reference_trace_id: null, request_id: null },
    "undefined headers safe"
  );
});

// --- attachReferenceQueryMetadata -------------------------------------------

test("attachReferenceQueryMetadata: merges present reference metadata into a plain-object body", () => {
  assert.deepEqual(
    attachReferenceQueryMetadata(
      { object: "list" },
      headers({ "PDPP-Reference-Trace-Id": "trace_1", "Request-Id": "req_1" })
    ),
    { object: "list", reference_trace_id: "trace_1", request_id: "req_1" }
  );
});

test("attachReferenceQueryMetadata: attaches only the metadata keys that are present", () => {
  assert.deepEqual(
    attachReferenceQueryMetadata({ object: "list" }, headers({ "Request-Id": "req_only" })),
    { object: "list", request_id: "req_only" },
    "reference_trace_id omitted when its header is absent"
  );
});

test("attachReferenceQueryMetadata: with only the trace header, request_id is OMITTED (no undefined key)", () => {
  // Only the trace header is present, so the "nothing to attach" early return is
  // skipped, but request_id must NOT be added as an undefined-valued key.
  const out = attachReferenceQueryMetadata({ object: "list" }, headers({ "PDPP-Reference-Trace-Id": "trace_only" }));
  assert.deepEqual(out, { object: "list", reference_trace_id: "trace_only" }, `out: ${JSON.stringify(out)}`);
  assert.equal("request_id" in out, false, "request_id key must be absent, not undefined");
});

test("attachReferenceQueryMetadata: returns the body unchanged when no reference metadata is present", () => {
  const body = { object: "list" };
  assert.equal(attachReferenceQueryMetadata(body, headers({})), body, "same reference back when nothing to attach");
});

test("attachReferenceQueryMetadata: leaves non-object bodies untouched", () => {
  assert.equal(attachReferenceQueryMetadata(null, headers({ "Request-Id": "r" })), null, "null passthrough");
  const arr = [1, 2, 3];
  assert.equal(attachReferenceQueryMetadata(arr, headers({ "Request-Id": "r" })), arr, "array passthrough (same ref)");
});

test("parseArgs keeps the entire value after an inline flag's first equals sign", () => {
  const { flags, positionals } = parseArgs(["--purpose=Check category=monthly", "--", "record=one"]);
  assert.equal(flags.purpose, "Check category=monthly");
  assert.deepEqual(positionals, ["record=one"]);
});

test("unsupported output format is rejected before a registration request", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("registration must not start");
  });
  await assert.rejects(runProvider(["register", "-", "--rs-url", "https://reference.invalid", "--format=wrong"]), {
    name: "PdppUsageError",
    message: "Unsupported format: wrong",
    exitCode: 2,
  });
  assert.equal(request.mock.callCount(), 0);
  for (const format of ["json", "jsonl", "table"]) {
    assert.equal(parseArgs([`--format=${format}`]).flags.format, format);
  }
  for (const formatFlag of ["--format=", "--format"]) {
    assert.throws(() => parseArgs([formatFlag]), {
      name: "PdppUsageError",
      message: "Unsupported format: ",
      exitCode: 2,
    });
  }
});

for (const formatFlag of ["--format=", "--format"]) {
  test(`empty or bare ${formatFlag} is rejected before a registration request`, async (t) => {
    const request = t.mock.method(globalThis, "fetch", async () => {
      throw new Error("registration must not start");
    });
    await assert.rejects(runProvider(["register", "-", "--rs-url", "https://reference.invalid", formatFlag]), {
      name: "PdppUsageError",
      message: "Unsupported format: ",
      exitCode: 2,
    });
    assert.equal(request.mock.callCount(), 0);
  });
}

test("a successful response whose body stops arriving reports a typed network error", async (t) => {
  t.mock.method(globalThis, "fetch", async () => unfinishedResponse(200));
  await assert.rejects(fetchJson("https://reference.invalid"), {
    name: "PdppCliError",
    message: "Network request failed: connection ended",
    exitCode: 1,
  });
});

for (const [status, exitCode] of [[401, 3], [403, 4], [404, 5]] as const) {
  test(`an interrupted error body keeps HTTP ${status}, its exit code and request IDs`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => unfinishedResponse(status));
    await assert.rejects(fetchJson("https://reference.invalid"), {
      name: "PdppHttpError",
      status,
      exitCode,
      requestId: "fixture-request",
      referenceTraceId: "fixture-trace",
    });
  });
}

function unfinishedResponse(status: number): Response {
  return new Response(new ReadableStream({
    start(controller) {
      controller.error(new TypeError("connection ended"));
    },
  }), {
    status,
    headers: { "Request-Id": "fixture-request", "PDPP-Reference-Trace-Id": "fixture-trace" },
  });
}
