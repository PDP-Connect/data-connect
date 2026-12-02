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
    for (const publicOrigin of [undefined, "https://example.test"]) {
      process.env.CONSOLE_PUBLIC_URL = "http://127.0.0.1:7664";
      if (publicOrigin) process.env.PDPP_REFERENCE_ORIGIN = publicOrigin;
      else delete process.env.PDPP_REFERENCE_ORIGIN;
      const server = await startServer({ asPort: 0, rsPort: 0, dbPath: ":memory:", quiet: true, ignoreAmbientPublicUrls: false, ...TEST_INTROSPECTION_SERVER_OPTS });
      try {
        process.env.PDPP_RS_URL = `http://127.0.0.1:${server.rsPort}`;
        const shownOrigin = publicOrigin ?? process.env.CONSOLE_PUBLIC_URL;
        const response = await GET(new Request(`${shownOrigin}/.well-known/oauth-protected-resource/mcp`), { params: Promise.resolve({ path: ["mcp"] }) });
        assert.equal(response.status, 200);
        const metadata = await response.json() as { resource: string; authorization_servers: string[] };
        assert.equal(metadata.resource, `${shownOrigin}/mcp`);
        assert.deepEqual(metadata.authorization_servers, [shownOrigin]);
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
