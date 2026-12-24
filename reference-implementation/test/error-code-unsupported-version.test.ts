// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Mutation-killing coverage for the public `unsupported_version` typed-error
 * code (server/routes/ref-error-status.ts: `unsupported_version: 400`).
 *
 * Core responses identify the selected HTTP contract via `PDPP-Version`.
 * Requests can omit the field or send the Core identifier or the previously
 * advertised date. Other versions receive a typed `unsupported_version` 400.
 *
 * Prior to this test no `test/` file exercised the `unsupported_version` code
 * by name, so mutations to the negotiation branch (dropping the guard, altering
 * the status, or corrupting the code/type string) went undetected.
 *
 * Boots the real reference server once against the ephemeral Postgres database
 * the test harness provisions in `PDPP_TEST_POSTGRES_URL`. These are end-to-end
 * HTTP observations of the public contract.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { issueOwnerToken } from "../server/auth.ts";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

type StartedServer = Awaited<ReturnType<typeof startServer>>;
type StoppableServer = StartedServer["asServer"] | StartedServer["rsServer"];

interface ErrorEnvelope {
  error: { code: string; type: string; message: string };
}

const POSTGRES_URL = configuredPostgresTestUrl;

const CORE_VERSION = "0.1";
const LEGACY_VERSION = "2026-04-06";

function hasCloseAllConnections(server: object): server is { closeAllConnections: () => void } {
  return "closeAllConnections" in server && typeof server.closeAllConnections === "function";
}

async function closeStartedServer(server: StartedServer | undefined): Promise<void> {
  if (!server) {
    return;
  }
  const closeOne = (httpServer: StoppableServer) =>
    new Promise<void>((resolve) => {
      if (!httpServer) {
        resolve();
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve();
        }
      }, 2000);
      if (hasCloseAllConnections(httpServer)) {
        httpServer.closeAllConnections();
      }
      httpServer.close(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });
    });

  await Promise.allSettled([closeOne(server.asServer), closeOne(server.rsServer)]);
}

if (POSTGRES_URL) {
  test("PDPP-Version negotiation and the unsupported_version 400 envelope", async (t) => {
    const previousDatabaseUrl = process.env.PDPP_DATABASE_URL;
    process.env.PDPP_DATABASE_URL = POSTGRES_URL;
    const server = await startServer({
      asPort: 0,
      quiet: true,
      reconcilePolyfillManifests: false,
      rsPort: 0,
    });
    const rsUrl = `http://localhost:${server.rsPort}`;
    const streamsUrl = `${rsUrl}/v1/streams`;

    try {
      const authorization = `Bearer ${await issueOwnerToken("version-test-owner")}`;
      await t.test("a mismatched version is rejected with the typed 400 envelope", async () => {
        const resp = await fetch(streamsUrl, { headers: { authorization, "PDPP-Version": "1999-01-01" } });
        assert.equal(resp.status, 400, "mismatched version SHALL be rejected with HTTP 400");
        const body = (await resp.json()) as ErrorEnvelope;
        assert.equal(body.error.code, "unsupported_version");
        assert.equal(
          body.error.type,
          "invalid_request_error",
          "the 400 envelope SHALL advertise the invalid_request_error type"
        );
        assert.match(body.error.message, /1999-01-01/);
        assert.ok(body.error.message.includes(CORE_VERSION));
        assert.equal(resp.headers.get("PDPP-Version"), null);
      });

      for (const requestedVersion of [undefined, CORE_VERSION]) {
        await t.test(`a Core request with version ${requestedVersion ?? "omitted"} selects 0.1`, async () => {
          const headers = new Headers({ authorization });
          if (requestedVersion !== undefined) {
            headers.set("PDPP-Version", requestedVersion);
          }
          const resp = await fetch(streamsUrl, { headers });
          assert.equal(resp.status, 200);
          assert.equal(resp.headers.get("PDPP-Version"), CORE_VERSION);
          assert.equal(resp.headers.get("Cache-Control"), "private, no-store", "a cache must not keep a person's data");
          await resp.json();
        });
      }

      // Core API versioning: version validation does not override the
      // authentication requirements, so a request with no active token gets
      // the 401 Bearer challenge whatever version it names. Only an
      // authenticated request reaches the unsupported_version 400.
      for (const [label, headers] of [
        ["no token", {}],
        ["an unknown token", { authorization: "Bearer not-a-real-token" }],
      ] as const) {
        await t.test(`an unknown version with ${label} still gets the 401 Bearer challenge`, async () => {
          const resp = await fetch(streamsUrl, { headers: { ...headers, "PDPP-Version": "1999-01-01" } });
          assert.equal(resp.status, 401);
          assert.match(resp.headers.get("WWW-Authenticate") ?? "", /^Bearer\b/);
          assert.equal(resp.headers.get("PDPP-Version"), null, "no contract was selected, so no version field");
          await resp.json();
        });

        await t.test(`a supported version with ${label} gets the 401 with the selected version`, async () => {
          const resp = await fetch(streamsUrl, { headers: { ...headers, "PDPP-Version": CORE_VERSION } });
          assert.equal(resp.status, 401);
          assert.equal(resp.headers.get("PDPP-Version"), CORE_VERSION);
          await resp.json();
        });
      }

      // Core rules 8.16-7, 8.L2036a-c: the 401 challenge carries the
      // resource_metadata pointer, and an inactive bearer gets it whatever
      // the version field says, including a malformed one.
      for (const version of [undefined, CORE_VERSION, LEGACY_VERSION, "1999-01-01", "", '"0.1"', "0.1, 0.1"]) {
        await t.test(`an inactive bearer with version ${JSON.stringify(version)} gets 401 invalid_token`, async () => {
          const headers = new Headers({ authorization: "Bearer not-a-real-token" });
          if (version !== undefined) {
            headers.set("PDPP-Version", version);
          }
          const resp = await fetch(streamsUrl, { headers });
          assert.equal(resp.status, 401);
          const challenge = resp.headers.get("WWW-Authenticate") ?? "";
          assert.match(challenge, /^Bearer\b/);
          assert.match(challenge, /error="invalid_token"/);
          // A trusted metadata URL exists for this server (localhost), so the
          // rejected-token challenge carries the pointer too.
          assert.match(challenge, /resource_metadata="[^"]+"/);
          // Core 8.L2434b: an inactive token with no established cause is `authentication_error`.
          const body = (await resp.json()) as ErrorEnvelope;
          assert.equal(body.error.code, "authentication_error");
        });
      }

      await t.test("a request with no credential and version 0.1 gets the 401 challenge with a metadata pointer", async () => {
        const resp = await fetch(streamsUrl, { headers: { "PDPP-Version": CORE_VERSION } });
        assert.equal(resp.status, 401);
        assert.match(resp.headers.get("WWW-Authenticate") ?? "", /^Bearer\b.*resource_metadata="[^"]+"/);
        assert.equal(resp.headers.get("PDPP-Version"), CORE_VERSION);
        await resp.json();
      });

      // Core API versioning: a syntactically valid identifier this RS does
      // not support is "HTTP 400 and error code `unsupported_version`"; an
      // invalid field (empty, quoted, a list or a repeated field line) is
      // "HTTP 400 and error code `invalid_request`". For a version-field
      // error "the structured error's `param` MUST be `PDPP-Version`".
      for (const [version, code] of [
        ["0.1.0", "unsupported_version"],
        ["v0.1", "unsupported_version"],
        ["", "invalid_request"],
        ['"0.1"', "invalid_request"],
        ["0.1, 0.1", "invalid_request"],
      ] as const) {
        await t.test(`an authenticated request with version ${JSON.stringify(version)} gets 400 ${code}`, async () => {
          const resp = await fetch(streamsUrl, { headers: { authorization, "PDPP-Version": version } });
          assert.equal(resp.status, 400);
          const body = (await resp.json()) as ErrorEnvelope & { error: { param?: string } };
          assert.equal(body.error.code, code);
          assert.equal(body.error.param, "PDPP-Version");
          assert.equal(resp.headers.get("PDPP-Version"), null);
        });
      }

      // The six Core resource operations. Each must check the credential
      // before the version field, and answer a bad version only to a caller
      // that is signed in.
      const coreRoutes = [
        ["GET", "/v1/streams"],
        ["GET", "/v1/streams/version-test"],
        ["GET", "/v1/streams/version-test/records"],
        ["GET", "/v1/streams/version-test/records/rec_1"],
        ["GET", "/v1/blobs/blob_version_test"],
        ["DELETE", "/v1/streams/version-test/records/rec_1"],
      ] as const;
      for (const [method, path] of coreRoutes) {
        await t.test(`${method} ${path}: bad version, no credential: 401 Bearer, no version field`, async () => {
          const resp = await fetch(`${rsUrl}${path}`, { method, headers: { "PDPP-Version": "1999-01-01" } });
          assert.equal(resp.status, 401);
          assert.match(resp.headers.get("WWW-Authenticate") ?? "", /^Bearer\b.*resource_metadata="[^"]+"/);
          assert.equal(resp.headers.get("PDPP-Version"), null);
          await resp.json();
        });

        await t.test(`${method} ${path}: bad version, unknown token: 401 invalid_token with pointer`, async () => {
          const resp = await fetch(`${rsUrl}${path}`, {
            method,
            headers: { authorization: "Bearer not-a-real-token", "PDPP-Version": "1999-01-01" },
          });
          assert.equal(resp.status, 401);
          const challenge = resp.headers.get("WWW-Authenticate") ?? "";
          assert.match(challenge, /error="invalid_token"/);
          assert.match(challenge, /resource_metadata="[^"]+"/);
          assert.equal(resp.headers.get("PDPP-Version"), null);
          assert.equal(((await resp.json()) as ErrorEnvelope).error.code, "authentication_error");
        });

        for (const [version, code] of [
          ["1999-01-01", "unsupported_version"],
          // Core: `0.1.0`, `v0.1` and `2026-04-06` are not aliases for `0.1`.
          [LEGACY_VERSION, "unsupported_version"],
          ["0.1.0", "unsupported_version"],
          ["v0.1", "unsupported_version"],
          ["", "invalid_request"],
          ['"0.1"', "invalid_request"],
          ["0.1, 0.1", "invalid_request"],
        ] as const) {
          await t.test(`${method} ${path}: bad version ${JSON.stringify(version)}, signed in: 400 ${code}`, async () => {
            const resp = await fetch(`${rsUrl}${path}`, { method, headers: { authorization, "PDPP-Version": version } });
            assert.equal(resp.status, 400);
            const body = (await resp.json()) as ErrorEnvelope & { error: { param?: string } };
            assert.equal(body.error.code, code);
            assert.equal(body.error.param, "PDPP-Version");
            assert.equal(resp.headers.get("PDPP-Version"), null);
          });
        }
      }

      // Record detail checks its instance selector before authentication in
      // the route chain (the selector rewrite must run before the token
      // check), but must still answer in the order: sign-in, version, selector.
      const detailUrl = `${rsUrl}/v1/streams/version-test/records/rec_1`;
      const badSelector = "?connector_instance_id=x";
      await t.test("record detail: bad selector, no credential: 401, not the selector 400", async () => {
        for (const version of [undefined, "1999-01-01"]) {
          const headers = new Headers();
          if (version !== undefined) {
            headers.set("PDPP-Version", version);
          }
          const resp = await fetch(`${detailUrl}${badSelector}`, { headers });
          assert.equal(resp.status, 401, `version ${version ?? "omitted"}`);
          assert.match(resp.headers.get("WWW-Authenticate") ?? "", /^Bearer\b/);
          await resp.json();
        }
      });

      await t.test("record detail: bad selector, unknown token, bad version: 401", async () => {
        const resp = await fetch(`${detailUrl}${badSelector}`, {
          headers: { authorization: "Bearer not-a-real-token", "PDPP-Version": "1999-01-01" },
        });
        assert.equal(resp.status, 401);
        assert.match(resp.headers.get("WWW-Authenticate") ?? "", /error="invalid_token"/);
        await resp.json();
      });

      await t.test("record detail: bad selector and bad version, signed in: the version 400 comes first", async () => {
        const resp = await fetch(`${detailUrl}${badSelector}`, {
          headers: { authorization, "PDPP-Version": "1999-01-01" },
        });
        assert.equal(resp.status, 400);
        const body = (await resp.json()) as ErrorEnvelope & { error: { param?: string } };
        assert.equal(body.error.code, "unsupported_version");
        assert.equal(body.error.param, "PDPP-Version");
      });

      await t.test("record detail: bad selector, signed in, good version: still the selector 400", async () => {
        const resp = await fetch(`${detailUrl}${badSelector}`, { headers: { authorization } });
        assert.equal(resp.status, 400);
        const body = (await resp.json()) as ErrorEnvelope & { error: { param?: string } };
        assert.equal(body.error.code, "invalid_request");
        assert.equal(body.error.param, "instance_id");
      });

      await t.test("protected-resource discovery ignores an unknown version", async () => {
        const url = `${rsUrl}/.well-known/oauth-protected-resource`;
        const baseline = await fetch(url);
        assert.equal(baseline.status, 200);
        const metadata = await baseline.json();

        const resp = await fetch(url, { headers: { "PDPP-Version": "1999-01-01" } });
        assert.equal(resp.status, 200);
        assert.equal(resp.headers.get("PDPP-Version"), null);
        assert.deepEqual(await resp.json(), metadata);
      });

      await t.test("MCP gives its normal bearer challenge with an unknown version", async () => {
        const url = `${rsUrl}/mcp`;
        const baseline = await fetch(url);
        assert.equal(baseline.status, 401);
        const challenge = baseline.headers.get("WWW-Authenticate");
        assert.match(challenge ?? "", /^Bearer\b/);
        const body = (await baseline.json()) as ErrorEnvelope;

        const resp = await fetch(url, { headers: { "PDPP-Version": "1999-01-01" } });
        assert.equal(resp.status, 401);
        assert.equal(resp.headers.get("PDPP-Version"), null);
        assert.equal(resp.headers.get("WWW-Authenticate"), challenge);
        const versionedBody = (await resp.json()) as ErrorEnvelope;
        assert.equal(versionedBody.error.code, body.error.code);
      });

      await t.test("owner control does not emit a Core version", async () => {
        const resp = await fetch(`${rsUrl}/v1/owner/control`, { headers: { authorization } });
        assert.equal(resp.status, 200);
        assert.equal(resp.headers.get("PDPP-Version"), null);
        await resp.json();
      });
    } finally {
      await closeStartedServer(server);
      await closePostgresStorage();
      closeDb();
      if (previousDatabaseUrl === undefined) {
        delete process.env.PDPP_DATABASE_URL;
      } else {
        process.env.PDPP_DATABASE_URL = previousDatabaseUrl;
      }
    }
  });
} else {
  test("unsupported_version typed error (skipped: PDPP_TEST_POSTGRES_URL unset)", { skip: true }, () => undefined);
}
