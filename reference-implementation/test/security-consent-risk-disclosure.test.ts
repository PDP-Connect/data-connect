// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Regression tests for the harden-reference-auth-surfaces P1 follow-up
// "consent-risk disclosure invariants" (§8). Pins:
//
//   1. A wildcard stream request (`streams: [{ name: '*' }]`) is rendered as
//      an explicit "all streams" disclosure on the hosted consent page, not
//      as a bare `*`. When the source manifest is known, the resolved stream
//      count and stream names appear in the rendered HTML.
//   2. A request with `access_mode: "continuous"` and no explicit retention
//      bound surfaces a distinct continuous-access risk affordance and an
//      explicit "no expiry" disclosure.
//   3. The withdrawn `ai_training` purpose is ordinary access that permits no
//      training; a request for a processing permission is refused with a typed
//      PDPP error envelope (`error.code` set, status 4xx).
//
// Spec: openspec/changes/harden-reference-auth-surfaces/specs/
//       reference-implementation-architecture/spec.md
//       (Requirement: "Hosted consent UI SHALL disclose effective access risk")

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalConnectorKey } from "../server/connector-key.ts";
import { startServer } from "../server/index.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REFERENCE_IMPL_DIR = join(__dirname, "..");
const OWNER_SUBJECT_ID = "owner_local";
const NOW = "2026-05-31T00:00:00.000Z";

// `startServer`'s inferred asServer/rsServer type comes from a framework
// `.listen()` call whose TS overload resolves to an http2-shaped type, but at
// runtime these are plain node:http/https servers, so `closeAllConnections`
// (added Node 18.2+) and the single-error-arg `close` callback genuinely
// exist and are safe to declare here. Established pattern, see
// connector-instance-admission-routes.test.ts.
type TestServer = Awaited<ReturnType<typeof startServer>> & {
  asServer: { close: (cb: (err?: Error) => void) => void; closeAllConnections: () => void };
  rsServer: { close: (cb: (err?: Error) => void) => void; closeAllConnections: () => void };
};

interface SpotifyManifest {
  connector_id: string;
  streams: { name: string; description?: string }[];
}

interface ParResponse {
  request_uri: string;
}

async function closeServer(server: TestServer): Promise<void> {
  server.asServer.closeAllConnections();
  server.rsServer.closeAllConnections();
  const closeOne = (srv: TestServer["asServer"]) =>
    new Promise<void>((resolve) => {
      let settled = false;
      const t = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve();
        }
      }, 2000);
      srv.close(() => {
        if (!settled) {
          settled = true;
          clearTimeout(t);
          resolve();
        }
      });
    });
  await Promise.allSettled([closeOne(server.asServer), closeOne(server.rsServer)]);
}

async function withHarness(
  fn: (ctx: { asUrl: string; spotifyManifest: SpotifyManifest }) => Promise<void>
): Promise<void> {
  const spotifyManifest = JSON.parse(
    readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/spotify.json"), "utf8")
  ) as SpotifyManifest;
  const server = (await startServer({
    asPort: 0,
    dbPath: ":memory:",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
  })) as TestServer;
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const registerResp = await fetch(`${asUrl}/connectors`, {
      body: JSON.stringify(spotifyManifest),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(registerResp.status, 201);
    await seedSpotifyInstance(spotifyManifest);
    await fn({ asUrl, spotifyManifest });
  } finally {
    await closeServer(server);
  }
}

async function seedSpotifyInstance(spotifyManifest: SpotifyManifest): Promise<void> {
  const connectorId = canonicalConnectorKey(spotifyManifest.connector_id);
  assert.ok(connectorId, "spotify manifest must resolve to a canonical connector key");
  await createSqliteConnectorInstanceStore().upsert({
    connectorId,
    connectorInstanceId: "cin_security_consent_risk_spotify",
    createdAt: NOW,
    displayName: "Security Consent Risk Spotify",
    ownerSubjectId: OWNER_SUBJECT_ID,
    sourceBinding: { account_hint: "security-consent-risk@example.com" },
    sourceBindingKey: "security-consent-risk@example.com",
    sourceKind: "account",
    status: "active",
    updatedAt: NOW,
  });
}

async function initiate(
  asUrl: string,
  spotifyManifest: SpotifyManifest,
  overrides: Record<string, unknown> = {}
): Promise<ParResponse> {
  const body = {
    authorization_details: [
      {
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "Consent risk disclosure regression",
        source: { id: spotifyManifest.connector_id, kind: "connector" },
        streams: [{ fields: ["*"], name: "top_artists" }],
        type: "https://pdpp.dev/data-access",
        ...overrides,
      },
    ],
    client_id: "concert_recommendation_app",
  };
  const resp = await fetch(`${asUrl}/oauth/par`, {
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  if (resp.status !== 201) {
    throw new Error(`PAR failed (${resp.status}): ${await resp.text()}`);
  }
  return (await resp.json()) as ParResponse;
}

test("security: consent-risk disclosure invariants", async (t) => {
  await t.test(
    'wildcard stream request renders an explicit "all streams" disclosure with resolved names and count',
    async () => {
      await withHarness(async ({ asUrl, spotifyManifest }) => {
        const par = await initiate(asUrl, spotifyManifest, {
          access_mode: "single_use",
          streams: [{ fields: ["*"], name: "*" }],
        });
        const consentResp = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(par.request_uri)}`);
        assert.equal(consentResp.status, 200);
        const html = (await consentResp.text()).replace(/<\/?bdi>/gu, "");

        // The HTML SHALL NOT render a bare `*` as a stream name.
        assert.equal(
          /<span[^>]*>\s*\*\s*<\/span>/.test(html),
          false,
          "consent HTML rendered a bare `*` as if it were a precise stream name"
        );

        // The HTML SHALL indicate that all streams for the source are in scope.
        const kinds = html.match(/<section class="hosted-ui-consent-kinds[\s\S]*?<\/section>/)?.[0];
        assert.ok(kinds);
        assert.match(kinds, /data-approval-breadth/);
        assert.doesNotMatch(kinds, /class="hosted-ui-warning"|>!</);
        assert.equal((html.match(/Types it adds later are not included/g) ?? []).length, 1, "say the all-kinds warning once");
        const lower = kinds.toLowerCase();
        assert.ok(lower.includes(`all ${spotifyManifest.streams.length} types of data this source offers today`), 'consent HTML SHALL include an explicit "all streams" disclosure');

        // The resolved stream count and resolved stream names SHALL appear when
        // the source manifest is known.
        assert.ok(
          kinds.includes(`All ${spotifyManifest.streams.length} types`),
          `consent HTML SHALL include the resolved stream count (${spotifyManifest.streams.length})`
        );
        for (const stream of spotifyManifest.streams) {
          assert.ok(
            kinds.includes(stream.name.replaceAll("_", " ").replace(/^./, c => c.toUpperCase())),
            `consent HTML SHALL include resolved stream name "${stream.name}"`
          );
        }
      });
    }
  );

  await t.test(
    "continuous-access request states how long the access lasts",
    async () => {
      await withHarness(async ({ asUrl, spotifyManifest }) => {
        const par = await initiate(asUrl, spotifyManifest, {
          access_mode: "continuous",
          // No retention block: this is the no-expiry case.
          streams: [{ fields: ["*"], name: "top_artists" }],
        });
        const consentResp = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(par.request_uri)}`);
        assert.equal(consentResp.status, 200);
        const html = (await consentResp.text()).replace(/<\/?bdi>/gu, "");
        const duration = html.match(/<section class="hosted-ui-consent-duration[\s\S]*?<\/section>/)?.[0];
        assert.ok(duration);
        assert.match(duration, /Until you remove it\./);
        assert.doesNotMatch(duration, /class="hosted-ui-warning"|>!<|Ongoing access/);
      });
    }
  );

  await t.test("processing permissions fail closed before consent, while an empty set permits ordinary access", async () => {
    await withHarness(async ({ asUrl, spotifyManifest }) => {
      const metadata = await (await fetch(`${asUrl}/.well-known/oauth-authorization-server`)).json() as { pdpp_processing_permissions_supported?: string[] };
      assert.deepEqual(metadata.pdpp_processing_permissions_supported ?? [], []);
      for (const processing_permissions of [
        null,
        "https://pdpp.dev/processing/ai_training",
        {},
        [1],
        ["relative"],
        ["https://example.com/unknown"],
        ["https://pdpp.dev/processing/ai_training"],
        ["https://pdpp.dev/processing/ai_training", "https://pdpp.dev/processing/ai_training"],
      ]) {
        const resp = await fetch(`${asUrl}/oauth/par`, {
          body: JSON.stringify({
            client_id: "concert_recommendation_app",
            authorization_details: [{
              type: "https://pdpp.dev/data-access",
              source: { id: spotifyManifest.connector_id },
              access_mode: "continuous",
              purpose_code: "https://pdpp.dev/purpose/personalization",
              purpose_description: "Recommend concerts",
              streams: [{ name: "top_artists", fields: ["*"] }],
              processing_permissions,
            }],
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        });
        assert.equal(resp.status, 400);
        const body = await resp.json() as { error: { code: string }; request_uri?: string };
        assert.equal(body.error.code, "invalid_authorization_details", JSON.stringify(body));
        assert.equal(body.request_uri, undefined);
      }
      const par = await initiate(asUrl, spotifyManifest, { processing_permissions: [] });
      const consent = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(par.request_uri)}`);
      assert.equal(consent.status, 200);
      assert.doesNotMatch(await consent.text(), /ai_training_consented|I explicitly agree to AI training use/);
    });
  });

  await t.test("the withdrawn training purpose is ordinary access, and the page says it permits no training", async () => {
    await withHarness(async ({ asUrl, spotifyManifest }) => {
      const purpose_code = "https://pdpp.dev/purpose/ai_training";
      // Outside Appendix A, so the owner must get a description to read.
      await assert.rejects(initiate(asUrl, spotifyManifest, { purpose_code, purpose_description: undefined }), /PAR failed \(400\).*purpose_description/);
      await assert.rejects(initiate(asUrl, spotifyManifest, {
        purpose_code,
        purpose_description: "Recommend concerts",
        processing_permissions: ["https://pdpp.dev/processing/ai_training"],
      }), /PAR failed \(400\).*processing permissions/);
      const par = await initiate(asUrl, spotifyManifest, { purpose_code, purpose_description: "Recommend concerts" });
      const consent = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(par.request_uri)}`);
      assert.equal(consent.status, 200);
      const page = await consent.text();
      assert.match(page, /“Recommend concerts”\. Allowing this does not give it permission to train AI models on your data\./);
      assert.doesNotMatch(page, /ai_training_consented/);
    });
  });
});
