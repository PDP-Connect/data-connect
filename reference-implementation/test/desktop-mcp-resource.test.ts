// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { startServer } from "../server/index.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";

test("desktop console proxies the configured MCP resource address", async () => {
  const routePath = "../../apps/console/src/app/well-known/oauth-protected-resource/[[...path]]/route.ts";
  const { GET } = await import(routePath);
  const saved = { ...process.env };
  try {
    const endpointPath = "../../apps/console/src/app/(console)/connect/remote-access.ts";
    const { mcpEndpoint } = await import(endpointPath);
    for (const [consoleUrl, publicOrigin] of [
      ["http://127.0.0.1:7664", undefined],
      ["http://127.0.0.1:7664/", undefined],
      ["http://127.0.0.1:7664/app", undefined],
      ["http://127.0.0.1:7664", "http://127.0.0.1:7665"],
      ["http://127.0.0.1:7664", "https://example.test"],
    ] as const) {
      process.env.CONSOLE_PUBLIC_URL = consoleUrl;
      if (publicOrigin) process.env.PDPP_REFERENCE_ORIGIN = publicOrigin;
      else delete process.env.PDPP_REFERENCE_ORIGIN;
      const server = await startServer({ asPort: 0, rsPort: 0, dbPath: ":memory:", quiet: true, ignoreAmbientPublicUrls: false, ...TEST_INTROSPECTION_SERVER_OPTS });
      try {
        process.env.PDPP_RS_URL = `http://127.0.0.1:${server.rsPort}`;
        const shownOrigin = new URL(publicOrigin ?? consoleUrl).origin;
        const response = await GET(new Request(`${shownOrigin}/.well-known/oauth-protected-resource/mcp`), { params: Promise.resolve({ path: ["mcp"] }) });
        assert.equal(response.status, 200);
        const metadata = await response.json() as { resource: string; authorization_servers: string[] };
        assert.equal(metadata.resource, mcpEndpoint(publicOrigin ?? consoleUrl));
        assert.deepEqual(metadata.authorization_servers, [shownOrigin]);
        if (!publicOrigin || new URL(publicOrigin).protocol === "http:") {
          const diagnosticsResponse = await fetch(`http://127.0.0.1:${server.asPort}/_ref/deployment`);
          assert.equal(diagnosticsResponse.status, 200);
          const diagnostics = await diagnosticsResponse.json() as { mcp_resource: string | null };
          assert.equal(diagnostics.mcp_resource, metadata.resource);
        }
      } finally {
        await closeTestServer(server);
      }
    }
  } finally {
    for (const name of ["CONSOLE_PUBLIC_URL", "PDPP_REFERENCE_ORIGIN", "PDPP_RS_URL"]) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

test("a configured authorization server wins over the desktop console URL", async () => {
  const saved = { ...process.env };
  process.env.CONSOLE_PUBLIC_URL = "http://127.0.0.1:7664";
  process.env.AS_PUBLIC_URL = "https://auth.example.com";
  delete process.env.PDPP_REFERENCE_ORIGIN;
  const server = await startServer({ asPort: 0, rsPort: 0, dbPath: ":memory:", quiet: true, ignoreAmbientPublicUrls: false, ...TEST_INTROSPECTION_SERVER_OPTS });
  try {
    const response = await fetch(`http://127.0.0.1:${server.asPort}/.well-known/oauth-authorization-server`);
    assert.equal(response.status, 200);
    const metadata = await response.json() as { issuer: string };
    assert.equal(metadata.issuer, "https://auth.example.com");
  } finally {
    await closeTestServer(server);
    for (const name of ["CONSOLE_PUBLIC_URL", "PDPP_REFERENCE_ORIGIN", "AS_PUBLIC_URL"]) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});
