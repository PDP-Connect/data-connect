// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
// Regression tests for the P0 device-code-exposure fix.
//
// Pins five invariants:
//   1. /_ref/approvals never echoes the live device_code as approval_id.
//   2. /_ref/approvals consent entries do not echo the live device_code via
//      `request_uri` (which embeds it). user_code is also stripped.
//   3. /_ref/traces/<traceId> for a pending consent does not echo the
//      device_code or user_code.
//   4. /_ref/traces/<traceId> for a pending owner-device flow does not
//      echo the device_code or user_code.
//   5. The dashboard's `approval_id` based approve flow round-trips for
//      both consent and owner-device kinds without ever exposing the
//      live device_code via a public read surface.
//
// Spec: openspec/changes/harden-reference-auth-surfaces/specs/
//       reference-implementation-architecture/spec.md (§7 follow-up).
import test from "node:test";
import { fileURLToPath } from "node:url";
import { accessTokenIdOf } from "../lib/access-token-id.ts";

import { canonicalConnectorKey } from "../server/connector-key.ts";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";

const REGEXP_1 = /^urn:pdpp:pending-consent:/;
const REGEXP_2 = /^urn:pdpp:pending-consent:/;
const REGEXP_3 = /^urn:pdpp:pending-consent:/;

const __dirname = dirname(fileURLToPath(import.meta.url));
const REFERENCE_IMPL_DIR = join(__dirname, "..");
const OWNER_SUBJECT_ID = "owner_local";
const NOW = "2026-05-31T00:00:00.000Z";

interface TestHttpServer {
  close: (callback: () => void) => void;
  closeAllConnections?: () => void;
}

interface TestServerHandle {
  asPort: number;
  asServer: TestHttpServer;
  rsServer: TestHttpServer;
}

interface SpotifyManifest {
  connector_id: string;
}

interface HarnessContext {
  asUrl: string;
  spotifyManifest: SpotifyManifest;
}

interface FetchJsonResult {
  body: unknown;
  raw: string;
  status: number;
}

interface ConsentPar {
  request_uri: string;
  trace_id: string | null;
}

interface DeviceAuthorization {
  device_code: string;
  user_code: string;
}

interface ApprovalEntry {
  approval_id: string;
  kind: string;
  request_uri: string | null;
  user_code: string | null;
}

interface ApprovalsList {
  data: ApprovalEntry[];
  object: string;
}

interface TraceEvent {
  data?: Record<string, unknown> | null;
  event_type: string;
  object_id: string;
  object_type: string;
}

interface TraceDetail {
  data: TraceEvent[];
}

interface TraceSummary {
  id?: string;
  trace_id?: string;
}

interface TracesList {
  data: TraceSummary[];
}

interface ApproveResponse {
  grant_id: string;
  token: string;
}

interface TokenResponse {
  access_token: string;
}

async function closeServer(server: TestServerHandle): Promise<void> {
  server.asServer.closeAllConnections?.();
  server.rsServer.closeAllConnections?.();
  const closeOne = (srv: TestHttpServer) =>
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

async function fetchJson(url: string, opts: RequestInit = {}): Promise<FetchJsonResult> {
  const resp = await fetch(url, opts);
  let body: unknown = null;
  const text = await resp.text();
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    /* non-json */
  }
  return { body, raw: text, status: resp.status };
}

async function withHarness(fn: (ctx: HarnessContext) => Promise<void>): Promise<void> {
  const spotifyManifest = JSON.parse(
    readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/spotify.json"), "utf8")
  ) as SpotifyManifest;
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
  });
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
    connectorInstanceId: "cin_security_device_code_spotify",
    createdAt: NOW,
    displayName: "Security Device Code Spotify",
    ownerSubjectId: OWNER_SUBJECT_ID,
    sourceBinding: { account_hint: "security-device-code@example.com" },
    sourceBindingKey: "security-device-code@example.com",
    sourceKind: "account",
    status: "active",
    updatedAt: NOW,
  });
}

async function startConsentPar(asUrl: string, spotifyManifest: SpotifyManifest): Promise<ConsentPar> {
  const resp = await fetch(`${asUrl}/oauth/par`, {
    body: JSON.stringify({
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/personalization",
          purpose_description: "Device-code-exposure regression smoke",
          source: { id: spotifyManifest.connector_id, kind: "connector" },
          streams: [{ name: "top_artists", view: "basic" }],
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_id: "concert_recommendation_app",
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(resp.status, 201);
  const traceId = resp.headers.get("PDPP-Reference-Trace-Id");
  const body = (await resp.json()) as { request_uri: string };
  return { ...body, trace_id: traceId };
}

async function startOwnerDeviceFlow(asUrl: string, clientId = "cli_longview"): Promise<DeviceAuthorization> {
  const resp = await fetch(`${asUrl}/oauth/device_authorization`, {
    body: new URLSearchParams({ client_id: clientId }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.equal(resp.status, 200);
  return resp.json() as Promise<DeviceAuthorization>;
}

test("GET /_ref/approvals/:approval_id projects a live consent without device-flow credentials", async () => {
  await withHarness(async ({ asUrl, spotifyManifest }) => {
    const consentPar = await startConsentPar(asUrl, spotifyManifest);
    const consentDeviceCode = consentPar.request_uri.replace(REGEXP_1, "");
    const { body: rawApprovals } = await fetchJson(`${asUrl}/_ref/approvals`);
    const approvals = rawApprovals as ApprovalsList;
    const consentEntry = approvals.data.find((entry) => entry.kind === "consent");
    assert.ok(consentEntry, "expected a pending consent approval");
    if (!consentEntry) {
      throw new Error("unreachable: assert.ok would have thrown");
    }

    const detailResp = await fetch(`${asUrl}/_ref/approvals/${encodeURIComponent(consentEntry.approval_id)}`);
    const detailRaw = await detailResp.text();
    assert.equal(detailResp.status, 200, detailRaw);
    const detail = JSON.parse(detailRaw) as { approval_id: string; kind: string; purpose: { description: string } };
    assert.equal(detail.approval_id, consentEntry.approval_id);
    assert.equal(detail.kind, "consent");
    assert.equal(detail.purpose.description, "Device-code-exposure regression smoke");
    assert.ok(!detailRaw.includes(consentDeviceCode), "detail leaked device_code");
    assert.ok(!detailRaw.includes(consentPar.request_uri), "detail leaked request_uri");
    assert.ok(!detailRaw.includes("params_json"), "detail leaked raw pending payload");

    const reviewResp = await fetch(`${asUrl}/consent/review`, {
      body: JSON.stringify({ approval_id: consentEntry.approval_id, subject_id: "owner_local" }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    });
    const reviewText = await reviewResp.text();
    assert.equal(reviewResp.status, 200, reviewText);
    const review = JSON.parse(reviewText) as { approval_review_revision: string; request_uri: string };
    assert.equal(review.request_uri, consentPar.request_uri);

    const approveResp = await fetch(`${asUrl}/consent/approve`, {
      body: JSON.stringify({
        approval_review_revision: review.approval_review_revision,
        confirm_reviewed_decision: "1", request_uri: review.request_uri,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(approveResp.status, 200);
    const terminalResp = await fetch(`${asUrl}/_ref/approvals/${encodeURIComponent(consentEntry.approval_id)}`);
    assert.equal(terminalResp.status, 404, "terminal approvals must not render a review projection");
  });
});

test("GET /_ref/approvals/:approval_id does not project expired consent approvals", async () => {
  await withHarness(async ({ asUrl, spotifyManifest }) => {
    await startConsentPar(asUrl, spotifyManifest);
    const { body: rawApprovals } = await fetchJson(`${asUrl}/_ref/approvals`);
    const approvals = rawApprovals as ApprovalsList;
    const consentEntry = approvals.data.find((entry) => entry.kind === "consent");
    assert.ok(consentEntry, "expected a pending consent approval");
    if (!consentEntry) {
      throw new Error("unreachable: assert.ok would have thrown");
    }

    getDb()
      .prepare("UPDATE pending_consents SET expires_at = ? WHERE approval_id = ?")
      .run("2026-08-11T00:00:00.000Z", consentEntry.approval_id);

    const expiredResp = await fetch(`${asUrl}/_ref/approvals/${encodeURIComponent(consentEntry.approval_id)}`);
    assert.equal(expiredResp.status, 404, "expired approvals must not render a review projection");
  });
});

test("security: device-code exposure on _ref read surfaces", async (t) => {
  await t.test("/_ref/approvals never echoes device_code, request_uri, or user_code", async () => {
    await withHarness(async ({ asUrl, spotifyManifest }) => {
      const consentPar = await startConsentPar(asUrl, spotifyManifest);
      const device = await startOwnerDeviceFlow(asUrl);

      const { status, body: rawBody, raw } = await fetchJson(`${asUrl}/_ref/approvals`);
      const body = rawBody as ApprovalsList;
      assert.equal(status, 200);
      assert.equal(body.object, "list");

      // The consent-flow `device_code` is the second segment of the
      // request_uri returned by PAR. The owner-device flow returns it
      // directly. Neither value SHALL appear anywhere in the response
      // body — not as approval_id, not in request_uri, not in any
      // grant_preview field.
      const consentDeviceCode = consentPar.request_uri.replace(REGEXP_1, "");
      assert.ok(consentDeviceCode.length > 0);
      assert.ok(!raw.includes(consentDeviceCode), "consent device_code leaked into _ref/approvals body");
      assert.ok(!raw.includes(device.device_code), "owner-device device_code leaked into _ref/approvals body");
      assert.ok(!raw.includes(device.user_code), "owner-device user_code leaked into _ref/approvals body");

      // Spot-check that the projected approval_id is not the device_code.
      for (const entry of body.data) {
        assert.notEqual(entry.approval_id, consentDeviceCode);
        assert.notEqual(entry.approval_id, device.device_code);
        assert.equal(entry.request_uri, null, `${entry.kind} request_uri must be null`);
        assert.equal(entry.user_code, null, `${entry.kind} user_code must be null`);
        assert.ok(typeof entry.approval_id === "string" && entry.approval_id.length > 0);
      }

      // Both kinds present.
      const consentEntry = body.data.find((e) => e.kind === "consent");
      const deviceEntry = body.data.find((e) => e.kind === "owner_device");
      assert.ok(consentEntry, "expected a consent entry");
      assert.ok(deviceEntry, "expected an owner_device entry");
    });
  });

  await t.test("/_ref/traces/:traceId redacts device_code and user_code on pending_consent events", async () => {
    await withHarness(async ({ asUrl, spotifyManifest }) => {
      const consentPar = await startConsentPar(asUrl, spotifyManifest);
      const consentDeviceCode = consentPar.request_uri.replace(REGEXP_2, "");
      const traceId = consentPar.trace_id;
      assert.ok(traceId, "PAR did not return trace_id header");

      const { status, body: rawBody, raw } = await fetchJson(`${asUrl}/_ref/traces/${encodeURIComponent(traceId)}`);
      const body = rawBody as TraceDetail;
      assert.equal(status, 200);
      assert.ok(Array.isArray(body.data));
      const submitted = body.data.find(
        (e: TraceEvent) => e.event_type === "request.submitted" && e.object_type === "pending_consent"
      );
      assert.ok(submitted, "expected a request.submitted event for pending_consent");

      // The live device_code SHALL NOT appear as object_id, and the
      // user_code SHALL NOT appear in the data payload.
      assert.notEqual(submitted.object_id, consentDeviceCode);
      assert.equal(submitted.object_id, "<redacted-device-code>");
      assert.ok(!raw.includes(consentDeviceCode), "device_code leaked into trace body");

      if (submitted.data && typeof submitted.data === "object" && "user_code" in submitted.data) {
        assert.equal(submitted.data.user_code, "<redacted-bearer>");
      }
    });
  });

  await t.test("/_ref/traces/:traceId redacts device_code and user_code on owner_device_auth events", async () => {
    await withHarness(async ({ asUrl }) => {
      const device = await startOwnerDeviceFlow(asUrl);
      // Look up the device flow's trace via the spine search helper.
      const tracesResp = await fetchJson(`${asUrl}/_ref/traces`);
      const tracesRespBody = tracesResp.body as TracesList;
      assert.equal(tracesResp.status, 200);
      assert.ok(Array.isArray(tracesRespBody.data) && tracesRespBody.data.length > 0);

      // Find the trace that corresponds to the owner-device-auth flow by
      // probing each trace's events.
      let matched: { id: string; body: TraceDetail; owner: TraceEvent } | null = null;
      for (const summary of tracesRespBody.data) {
        const id = summary.id || summary.trace_id;
        if (!id) {
          continue;
        }
        // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
        const { body: rawBody } = await fetchJson(`${asUrl}/_ref/traces/${encodeURIComponent(id)}`);
        const body = rawBody as TraceDetail;
        // biome-ignore lint/suspicious/noUnnecessaryConditions: Runtime guard protects an untyped external/test boundary.
        const owner = body?.data?.find?.((e: TraceEvent) => e.object_type === "owner_device_auth");
        if (owner) {
          matched = { body, id, owner };
          break;
        }
      }
      assert.ok(matched, "expected a trace with an owner_device_auth event");
      if (!matched) {
        throw new Error("unreachable: assert.ok would have thrown");
      }

      const raw = JSON.stringify(matched.body);
      assert.ok(!raw.includes(device.device_code), "owner-device device_code leaked into trace body");
      assert.ok(!raw.includes(device.user_code), "owner-device user_code leaked into trace body");
      assert.equal(matched.owner.object_id, "<redacted-device-code>");
      if (matched.owner.data && typeof matched.owner.data === "object" && "user_code" in matched.owner.data) {
        assert.equal(matched.owner.data.user_code, "<redacted-bearer>");
      }
    });
  });

  await t.test("approve-by-approval_id round-trips for consent", async () => {
    await withHarness(async ({ asUrl, spotifyManifest }) => {
      const consentPar = await startConsentPar(asUrl, spotifyManifest);
      const consentDeviceCode = consentPar.request_uri.replace(REGEXP_3, "");

      const { body: rawApprovals } = await fetchJson(`${asUrl}/_ref/approvals`);
      const approvals = rawApprovals as ApprovalsList;
      const consentEntry = approvals.data.find((e: ApprovalEntry) => e.kind === "consent");
      assert.ok(consentEntry);
      if (!consentEntry) {
        throw new Error("unreachable: assert.ok would have thrown");
      }

      const reviewResp = await fetch(`${asUrl}/consent/review`, {
        body: JSON.stringify({ approval_id: consentEntry.approval_id, subject_id: "owner_local" }),
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "POST",
      });
      const reviewText = await reviewResp.text();
      assert.equal(reviewResp.status, 200, reviewText);
      const review = JSON.parse(reviewText) as { approval_review_revision: string; request_uri: string };
      assert.equal(review.request_uri, consentPar.request_uri);

      const approveResp = await fetch(`${asUrl}/consent/approve`, {
        body: JSON.stringify({
          approval_review_revision: review.approval_review_revision,
          confirm_reviewed_decision: "1", request_uri: review.request_uri,
        }),
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(approveResp.status, 200);
      const approveBody = (await approveResp.json()) as ApproveResponse;
      assert.ok(approveBody.grant_id);
      assert.ok(approveBody.token);

      // Sanity: the live device_code never surfaced through the public
      // read path (we proved that already in the prior tests, but this
      // test confirms the alternate approve path does not require it).
      assert.ok(consentDeviceCode.length > 0);
      assert.ok(!JSON.stringify(approvals).includes(consentDeviceCode));
    });
  });

  await t.test("approve-by-approval_id round-trips for owner_device", async () => {
    await withHarness(async ({ asUrl }) => {
      const device = await startOwnerDeviceFlow(asUrl);
      const { body: rawApprovals } = await fetchJson(`${asUrl}/_ref/approvals`);
      const approvals = rawApprovals as ApprovalsList;
      const deviceEntry = approvals.data.find((e: ApprovalEntry) => e.kind === "owner_device");
      assert.ok(deviceEntry);
      if (!deviceEntry) {
        throw new Error("unreachable: assert.ok would have thrown");
      }

      const approveBy = (fields: Record<string, string>) =>
        fetch(`${asUrl}/device/approve`, {
          body: new URLSearchParams({ approval_id: deviceEntry.approval_id, subject_id: "owner_local", ...fields }).toString(),
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          method: "POST",
        });
      const exchange = () =>
        fetch(`${asUrl}/oauth/token`, {
          body: new URLSearchParams({
            client_id: "cli_longview",
            device_code: device.device_code,
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          }).toString(),
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          method: "POST",
        });

      // Without the code the device shows, or with another code, the request is not approved.
      const noCode = await approveBy({});
      assert.equal(noCode.status, 400, "approve by approval_id without the user code is refused");
      assert.match(await noCode.text(), /user_code_required|code/i);
      const wrongCode = await approveBy({ user_code: "ZZZZ-ZZZZ" });
      assert.equal(wrongCode.status, 400, "approve by approval_id with a wrong user code is refused");
      const stillPending = await exchange();
      assert.notEqual(stillPending.status, 200, "the device is still not approved after refused attempts");

      const approveResp = await approveBy({ user_code: device.user_code });
      assert.equal(approveResp.status, 200);

      // Token can now be exchanged using the device_code the *client*
      // received from device_authorization (it never came from a public
      // read surface).
      const tokenResp = await fetch(`${asUrl}/oauth/token`, {
        body: new URLSearchParams({
          client_id: "cli_longview",
          device_code: device.device_code,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(tokenResp.status, 200);
      const tokenBody = (await tokenResp.json()) as TokenResponse;
      assert.ok(tokenBody.access_token);
    });
  });
});

// ─── Device approval: wrong-code limits, expiry and owner scope at the approve boundary ─────────────────────
// Risk: a six-hex-digit user code could be walked, and an approval could land on a closed, expired or
// unauthenticated request. Oracle: the HTTP outcome of each approve, and what the device's token poll then sees.

test("device approval limits wrong codes and keeps expiry and owner scope at the approve boundary", async (t) => {
  const approveVia = (asUrl: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(`${asUrl}/device/approve`, {
      body: new URLSearchParams({ subject_id: "owner_local", ...fields }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
      method: "POST",
    });
  const pollToken = async (asUrl: string, device: DeviceAuthorization) => {
    const resp = await fetch(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: "cli_longview",
        device_code: device.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    return { body: (await resp.json()) as { error?: string }, status: resp.status };
  };
  const pendingEntry = async (asUrl: string, count = 1) => {
    const { body } = await fetchJson(`${asUrl}/_ref/approvals`);
    return (body as ApprovalsList).data.filter((e) => e.kind === "owner_device").slice(-count);
  };

  await t.test("five wrong codes by approval_id close the request, and the right code then approves nothing", async () => {
    await withHarness(async ({ asUrl }) => {
      const device = await startOwnerDeviceFlow(asUrl);
      const [entry] = await pendingEntry(asUrl);
      assert.ok(entry);
      const statuses: number[] = [];
      for (const wrong of ["AAAAA1", "AAAAA2", "AAAAA3", "AAAAA4", "AAAAA5"]) {
        statuses.push((await approveVia(asUrl, { approval_id: entry.approval_id, user_code: wrong })).status);
      }
      assert.deepEqual(statuses, [400, 400, 400, 400, 429]);
      const right = await approveVia(asUrl, { approval_id: entry.approval_id, user_code: device.user_code });
      assert.equal(right.status, 404, "the closed request cannot be approved with its own code");
      const polled = await pollToken(asUrl, device);
      assert.notEqual(polled.status, 200);
      assert.equal(polled.body.error, "expired_token", "the device is told the request expired");
    });
  });

  await t.test("a code for another request does not approve this one, and leaves that one approvable", async () => {
    await withHarness(async ({ asUrl }) => {
      const first = await startOwnerDeviceFlow(asUrl);
      const second = await startOwnerDeviceFlow(asUrl);
      // The approvals list order is not the creation order, so find each request by its device code.
      const approvalIdOf = (d: DeviceAuthorization) =>
        (getDb().prepare("SELECT approval_id FROM owner_device_auth WHERE device_code = ?").get(d.device_code) as { approval_id: string })
          .approval_id;
      const firstEntry = { approval_id: approvalIdOf(first) };
      const secondEntry = { approval_id: approvalIdOf(second) };
      assert.notEqual(firstEntry.approval_id, secondEntry.approval_id);
      const crossed = await approveVia(asUrl, { approval_id: firstEntry.approval_id, user_code: second.user_code });
      assert.equal(crossed.status, 400);
      assert.notEqual((await pollToken(asUrl, first)).status, 200);
      assert.notEqual((await pollToken(asUrl, second)).status, 200);
      assert.equal((await approveVia(asUrl, { approval_id: secondEntry.approval_id, user_code: second.user_code })).status, 200);
    });
  });

  await t.test("a request past its expiry is not approved, even with its right code", async () => {
    await withHarness(async ({ asUrl }) => {
      const device = await startOwnerDeviceFlow(asUrl);
      const [entry] = await pendingEntry(asUrl);
      assert.ok(entry);
      getDb()
        .prepare("UPDATE owner_device_auth SET expires_at = ? WHERE device_code = ?")
        .run(new Date(Date.now() - 60_000).toISOString(), device.device_code);
      const resp = await approveVia(asUrl, { approval_id: entry.approval_id, user_code: device.user_code });
      assert.notEqual(resp.status, 200);
      const polled = await pollToken(asUrl, device);
      assert.notEqual(polled.status, 200, "no token was minted for an expired request");
    });
  });

  // Risk: with owner sign-in off, the form's own `subject_id` named the owner whose budget a guess spent, so
  // a caller who changed it on every request got a fresh budget each time and could walk the code space.
  // A name other than the install's person is refused before any code is checked, so it spends nothing and
  // finds nothing; the person's own budget is the only one, and five guesses still end on the sixth.
  await t.test("with owner sign-in off, a changed subject_id does not give a fresh budget", async () => {
    await withHarness(async ({ asUrl }) => {
      const device = await startOwnerDeviceFlow(asUrl);
      const statuses: number[] = [];
      for (let i = 1; i <= 5; i += 1) {
        statuses.push((await approveVia(asUrl, { user_code: `CCCCC${i}` })).status);
        assert.equal((await approveVia(asUrl, { subject_id: `rotating_${i}`, user_code: `DDDDD${i}` })).status, 403);
      }
      assert.deepEqual(statuses, [400, 400, 400, 400, 400]);
      assert.equal(
        (await approveVia(asUrl, { user_code: "CCCCC6" })).status,
        429,
        "the sixth wrong guess is refused, and the other names did not add any"
      );
      assert.equal(
        (await approveVia(asUrl, { subject_id: "rotating_7", user_code: device.user_code })).status,
        403,
        "the right code under another name is refused, not checked"
      );
      assert.equal((await approveVia(asUrl, { user_code: device.user_code })).status, 429, "and the person's budget is spent");
      assert.notEqual((await pollToken(asUrl, device)).status, 200);
    });
  });

  // Risk: a form that named another account used to take the grant there, outside every person. Every grant
  // belongs to the person the request is decided for. Naming that person is the same thing; naming anyone else is
  // refused, with no grant, rather than quietly giving the grant to someone the caller did not name.
  await t.test("with owner sign-in off, a form naming another account is refused and no grant is issued", async () => {
    await withHarness(async ({ asUrl }) => {
      const device = await startOwnerDeviceFlow(asUrl);
      const refused = await approveVia(asUrl, { subject_id: "named_account", user_code: device.user_code });
      assert.equal(refused.status, 403);
      assert.notEqual((await pollToken(asUrl, device)).status, 200, "no token was issued to the named account");
      const denied = await fetch(`${asUrl}/device/deny`, {
        body: new URLSearchParams({ subject_id: "named_account", user_code: device.user_code }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(denied.status, 403, "a deny naming another account is refused too");
      assert.equal((await approveVia(asUrl, { subject_id: "owner_local", user_code: device.user_code })).status, 200);
      const polled = await pollToken(asUrl, device);
      assert.equal(polled.status, 200);
      const tokenId = (polled.body as { access_token?: string }).access_token;
      assert.ok(tokenId);
      const row = getDb().prepare("SELECT subject_id FROM tokens WHERE token_id = ?").get(accessTokenIdOf(tokenId)) as { subject_id: string } | undefined;
      assert.equal(row?.subject_id, "owner_local", "naming the install's own person is the same as not naming one");
    });
  });

  // Risk: the operation treats case, spaces and hyphens as the same code, but the code-only paths looked the raw
  // text up, so a right code typed in lower case failed and used one of the owner's places.
  await t.test("a right code typed in lower case approves and uses no place", async () => {
    await withHarness(async ({ asUrl }) => {
      for (let i = 0; i < 7; i += 1) {
        const device = await startOwnerDeviceFlow(asUrl);
        const typed = i % 2 === 0 ? device.user_code.toLowerCase() : ` ${device.user_code.toLowerCase()} `;
        assert.equal((await approveVia(asUrl, { user_code: typed })).status, 200, `approval ${i} by ${typed}`);
      }
    });
  });

  await t.test("wrong codes without an approval_id are budgeted per owner, then the owner is refused for a while", async () => {
    await withHarness(async ({ asUrl }) => {
      const device = await startOwnerDeviceFlow(asUrl);
      const statuses: number[] = [];
      for (const wrong of ["BBBBB1", "BBBBB2", "BBBBB3", "BBBBB4", "BBBBB5"]) {
        statuses.push((await approveVia(asUrl, { user_code: wrong })).status);
      }
      assert.deepEqual(statuses, [400, 400, 400, 400, 400], "the budget is five guesses");
      assert.equal((await approveVia(asUrl, { user_code: device.user_code })).status, 429, "then refused even with the right code");
      assert.notEqual((await pollToken(asUrl, device)).status, 200);
    });
  });

  await t.test("a right code with no approval_id gives its place in the budget back", async () => {
    await withHarness(async ({ asUrl }) => {
      for (let i = 0; i < 7; i += 1) {
        const device = await startOwnerDeviceFlow(asUrl);
        assert.equal((await approveVia(asUrl, { user_code: device.user_code })).status, 200, `approval ${i}`);
      }
    });
  });

  await t.test("every entry that checks a code shares the owner's budget: approve, deny and the page lookup", async () => {
    await withHarness(async ({ asUrl }) => {
      const denyVia = (fields: Record<string, string>) =>
        fetch(`${asUrl}/device/deny`, {
          body: new URLSearchParams({ subject_id: "owner_local", ...fields }).toString(),
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          method: "POST",
        });
      const lookup = async (userCode: string) =>
        (
          await fetch(`${asUrl}/device/lookup`, {
            body: new URLSearchParams({ user_code: userCode }).toString(),
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            method: "POST",
          })
        ).status;
      const device = await startOwnerDeviceFlow(asUrl);
      // A right code is refunded at every entry, so looking up and denying-by-wrong-id any number of times is fine.
      for (let i = 0; i < 7; i += 1) assert.equal(await lookup(device.user_code), 200);
      // Wrong codes at three different entries spend one budget of five.
      assert.equal((await denyVia({ user_code: "DDDDD1" })).status, 400);
      assert.equal((await denyVia({ user_code: "DDDDD2" })).status, 400);
      assert.equal(await lookup("DDDDD3"), 404, "an unknown code gets the enter-a-code page again");
      assert.equal((await approveVia(asUrl, { user_code: "DDDDD4" })).status, 400);
      assert.equal((await denyVia({ user_code: "DDDDD5" })).status, 400);
      // Spent: the right code is now refused by every entry, and the request is untouched.
      assert.equal((await denyVia({ user_code: device.user_code })).status, 429, "deny by code is refused");
      assert.equal((await approveVia(asUrl, { user_code: device.user_code })).status, 429);
      assert.equal(await lookup(device.user_code), 429, "the page lookup is refused");
      const [entry] = await pendingEntry(asUrl);
      assert.ok(entry, "the request is still pending");
      assert.notEqual((await pollToken(asUrl, device)).status, 200);
      // A deny by approval_id names its request and needs no code, so it still works.
      assert.equal((await denyVia({ approval_id: entry.approval_id })).status, 200);
    });
  });

  await t.test("opening the device page changes nothing: no code is looked up and no place in the budget is taken", async () => {
    await withHarness(async ({ asUrl }) => {
      const device = await startOwnerDeviceFlow(asUrl);
      const places = () =>
        (getDb().prepare("SELECT COALESCE(SUM(reserved), 0) AS reserved FROM owner_device_code_guesses").get() as { reserved: number })
          .reserved;
      const before = places();
      const pages = new Set<string>();
      // A prefetch, a link preview or a crafted link: many opens, with right, wrong and no codes.
      for (const code of [device.user_code, "EEEEE1", "EEEEE2", "EEEEE3", "EEEEE4", "EEEEE5", "EEEEE6", "EEEEE7", ""]) {
        const resp = await fetch(`${asUrl}/device${code ? `?user_code=${code}` : ""}`);
        assert.equal(resp.status, 200, `a page for ${code || "no code"}`);
        const html = await resp.text();
        assert.doesNotMatch(html, /action="\/device\/approve"/);
        // The page does not depend on whether the code is right, so it cannot be used to test codes.
        if (code) pages.add(html.replace(/value="[^"]*"/g, "").replace(/\s+/g, " "));
      }
      assert.equal(pages.size, 1, "the page is the same for a right code and a wrong one");
      assert.equal(places(), before, "no open took a place in the budget");
      // The owner's real code-only approval still works afterwards, and the request is still pending.
      assert.equal((await approveVia(asUrl, { user_code: device.user_code })).status, 200);
    });
  });

  await t.test("a refusal says when the owner may try again, and where else to decide the request", async () => {
    await withHarness(async ({ asUrl }) => {
      const device = await startOwnerDeviceFlow(asUrl);
      for (const wrong of ["FFFFF1", "FFFFF2", "FFFFF3", "FFFFF4", "FFFFF5"]) {
        assert.equal((await approveVia(asUrl, { user_code: wrong })).status, 400);
      }
      const refused = await fetch(`${asUrl}/device/lookup`, {
        body: new URLSearchParams({ user_code: device.user_code }).toString(),
        headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(refused.status, 429);
      const wait = Number(refused.headers.get("retry-after"));
      assert.ok(wait > 0 && wait <= 600, `Retry-After ${wait} is the rest of the ten-minute window`);
      const html = await refused.text();
      assert.match(html, /try again in about \d+ minutes?/i, "says when to try again");
      assert.match(html, /list of waiting requests/, "says where else the request can be decided");
    });
  });

  await t.test("without an owner session nothing is approved and no attempt is counted against the request", async () => {
    const server = await startServer({
      asPort: 0,
      dbPath: ":memory:",
      ownerAuthPassword: "correct horse battery staple",
      preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
      quiet: true,
      rsPort: 0,
    });
    const asUrl = `http://localhost:${server.asPort}`;
    try {
      const device = await startOwnerDeviceFlow(asUrl);
      // The approvals list is owner-only too, so the request is found through the store.
      const row = getDb().prepare("SELECT approval_id, status FROM owner_device_auth WHERE device_code = ?").get(device.device_code) as {
        approval_id: string;
        status: string;
      };
      for (const user_code of ["CCCCC1", "CCCCC2", "CCCCC3", "CCCCC4", "CCCCC5", "CCCCC6", device.user_code]) {
        const resp = await approveVia(asUrl, { approval_id: row.approval_id, user_code });
        assert.notEqual(resp.status, 200, "an unauthenticated approve is refused");
        assert.notEqual(resp.status, 400, "it is refused at the owner gate, before any code is compared");
      }
      const after = getDb().prepare("SELECT status FROM owner_device_auth WHERE device_code = ?").get(device.device_code) as { status: string };
      assert.equal(after.status, "pending", "the request is still pending, not closed by unauthenticated guesses");
    } finally {
      await closeServer(server);
    }
  });
});
