// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { classifyServerAddress } from "./server-address.ts";

function report(origin: string, resource?: string, consoleOrigin = origin) {
  return {
    environment: [
      { name: "PDPP_REFERENCE_ORIGIN", value: origin, provenance: "present", secret: false },
      { name: "CONSOLE_PUBLIC_URL", value: consoleOrigin, provenance: "present", secret: false },
    ],
    mcp_resource: resource,
  } as const;
}

const unknown = { kind: "unknown" };

test("direct mode gives the declared RS endpoint when the reference origin is the AS", () => {
  const resource = "http://localhost:7663/mcp";
  const diagnostics = report("http://localhost:7662", resource);
  const shown = classifyServerAddress(diagnostics);
  assert.deepEqual(shown, { kind: "this-computer", address: "http://localhost:7663", mcpUrl: resource });
  assert.notEqual(shown.mcpUrl, "http://localhost:7662/mcp");
});

test("desktop uses the declared resource when the configured console origin differs", () => {
  const resource = "http://127.0.0.1:41234/mcp";
  const diagnostics = report("http://127.0.0.1:41234", resource, "http://127.0.0.1:41235");
  assert.deepEqual(classifyServerAddress(diagnostics), {
    kind: "this-computer", address: "http://127.0.0.1:41234", mcpUrl: resource,
  });
});

test("the composed default still gives the console's MCP address", () => {
  const origin = "http://localhost:3002";
  const resource = `${origin}/mcp`;
  assert.deepEqual(classifyServerAddress(report(origin, resource)), {
    kind: "this-computer", address: origin, mcpUrl: resource,
  });
});

test("a declared public resource survives a forwarded localhost request and preserves its path", () => {
  const resource = "https://data.example/prefix/mcp";
  const diagnostics = report("http://localhost:3002", resource);
  assert.deepEqual(classifyServerAddress(diagnostics), {
    kind: "public", address: "https://data.example", mcpUrl: resource,
  });
});

test("a local-network resource leaves internet reachability unknown", () => {
  assert.deepEqual(classifyServerAddress(report("http://localhost:3002", "http://192.168.50.12/mcp")), unknown);
});

test("failed and incomplete reads leave the address unknown", () => {
  assert.deepEqual(classifyServerAddress(null), unknown);
  assert.deepEqual(classifyServerAddress(report("https://configured.example")), unknown);
  assert.deepEqual(classifyServerAddress({ mcp_resource: null }), unknown);
});

test("an unusable declared resource leaves the address unknown", () => {
  for (const resource of ["not a URL", "https://example.test", "https://example.test/mcp?x=1", "http://0.0.0.0:3002/mcp"]) {
    assert.deepEqual(classifyServerAddress(report("http://localhost:3002", resource)), unknown);
  }
});
