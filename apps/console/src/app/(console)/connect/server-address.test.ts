// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { classifyServerAddress } from "./server-address.ts";

function environment(bind: string | null, origin: string | null) {
  return [
    { name: "PDPP_BIND_HOST", value: bind, provenance: bind === null ? "absent" : "present", secret: false },
    { name: "PDPP_REFERENCE_ORIGIN", value: origin, provenance: origin === null ? "absent" : "present", secret: false },
  ] as const;
}
const noRoutes = { routes: [], journalScan: "ok", journalUnreadable: 0, operationsAvailable: true };
const loopback = environment("127.0.0.1", "http://localhost:7662");
const unknown = { kind: "unknown" };

test("explicit loopback binding and a successful read with no published route prove local-only access", () => {
  assert.deepEqual(classifyServerAddress(loopback, noRoutes), { kind: "this-computer", address: "http://localhost:7662", mcpUrl: null });
  assert.deepEqual(classifyServerAddress(environment("::1", null), noRoutes), { kind: "this-computer", address: null, mcpUrl: null });
});

test("a local-network address leaves internet reachability unknown", () => {
  const network = "http://192.168.50.12:7662";
  assert.deepEqual(classifyServerAddress(environment("192.168.50.12", network), noRoutes), unknown);
  assert.deepEqual(classifyServerAddress(environment("127.0.0.1", network), noRoutes), unknown);
});

test("a reported public origin is enough with either bind host or an unavailable route read", () => {
  for (const bind of ["127.0.0.1", null]) {
    assert.deepEqual(classifyServerAddress(environment(bind, "https://data.example:443/"), null), {
      kind: "public", address: "https://data.example", mcpUrl: "https://data.example/mcp",
    });
  }
});

test("a published route takes precedence over the loopback origin a forwarded session may use", () => {
  const state = { ...noRoutes, routes: [{ published: "https://public.example" }] };
  const expected = { kind: "public", address: "https://public.example", mcpUrl: "https://public.example/mcp" };
  assert.deepEqual(classifyServerAddress(loopback, state), expected);
  assert.deepEqual(classifyServerAddress(null, state), expected);
});

test("failed and incomplete reads leave the address unknown", () => {
  assert.deepEqual(classifyServerAddress(null, noRoutes), unknown);
  assert.deepEqual(classifyServerAddress(loopback, null), unknown);
  assert.deepEqual(classifyServerAddress(loopback, { ...noRoutes, operationsAvailable: false }), unknown);
  assert.deepEqual(classifyServerAddress(loopback, { ...noRoutes, routes: [{}] }), unknown);
  assert.deepEqual(classifyServerAddress(environment(null, "http://localhost:7662"), noRoutes), unknown);
  assert.deepEqual(classifyServerAddress(loopback.slice(0, 1), noRoutes), unknown);
});

test("only desktop can use the configured console URL as a fallback", () => {
  const rows = [...loopback, {
    name: "CONSOLE_PUBLIC_URL", value: "http://127.0.0.1:41234/a?b=1",
    provenance: "present", secret: false,
  } as const];
  assert.deepEqual(classifyServerAddress(rows, null, true), {
    kind: "this-computer", address: "http://127.0.0.1:41234", mcpUrl: "http://127.0.0.1:41234/mcp",
  });
  assert.equal(classifyServerAddress(rows, noRoutes).mcpUrl, null);
  assert.deepEqual(classifyServerAddress(loopback, noRoutes, true), unknown);
  assert.deepEqual(classifyServerAddress(rows, { routes: [{ published: "https://route.example/path" }] }, true), {
    kind: "public", address: "https://route.example", mcpUrl: "https://route.example/mcp",
  });
  assert.deepEqual(classifyServerAddress([...environment("127.0.0.1", "https://advertised.example"), rows[2]!], noRoutes, true), {
    kind: "public", address: "https://advertised.example", mcpUrl: "https://advertised.example/mcp",
  });
});
