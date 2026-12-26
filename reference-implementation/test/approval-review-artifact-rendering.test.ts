// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { parseHTML } from "linkedom";
import { fileURLToPath } from "node:url";

import { parsePendingConsentRequestUri, registerConnector as registerManifest, seedPreRegisteredClients } from "../server/auth.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { createConnectorInstallService } from "../server/connector-install/index.ts";
import { installedConnectorManifestRegistration } from "../server/connector-install/manifest-registration.ts";
import { closeDb, getDb } from "../server/db.ts";
import { escapeHtml } from "../server/hosted-ui.ts";
import { startServer } from "../server/index.ts";
import { buildHostedMcpHeldDataDisclosure, renderReviewedScopeFacts } from "../server/routes/as-consent-ui-helpers.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { withContentDeclarationVersion } from "./helpers/fixture-source-declaration.ts";

const registerConnector = (manifest: Record<string, unknown>) => registerManifest(withContentDeclarationVersion(manifest));

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLIENT_ID = "approval_artifact_rendering_client";
const INSTANCE_ID = "cin_approval_artifact_spotify";
const SOURCE_ID = "https://sources.example.test/approval-artifact/spotify";
const BATCH_DRIFT_RE = /REJECTED SOURCE PURPOSE|MUTABLE BATCH|MUTABLE CATALOG DRIFT/;
const BATCH_FINAL_FIELDS_RE = /name="approved_source_indexes"|name="narrow_streams_/;
const MUTABLE_BATCH_CLAIM_RE = /MUTABLE BATCH CLAIM/;
const CONFIRM_REVIEWED_DECISION_RE = /name="confirm_reviewed_decision"/;
const CLIENT_CLAIM_DISCLAIMER_RE = /not enforced by your server/i;
const CONCERT_RECOMMENDATIONS_RE = /Only use this for concert recommendations/;
const MUTABLE_CLAIM_DRIFT_RE = /MUTABLE CLAIM DRIFT/;
const REGEXP_SPECIAL_CHARACTERS_RE = /[.*+?^${}()|[\]\\]/g;
const SINGLE_DRIFT_RE = /MUTABLE REQUEST|drift\.example\.test/;
const SINGLE_FROZEN_FIELDS_RE = /name="subject_id"|name="ai_training_consented"/;

interface TestHttpServer {
  close: (callback: () => void) => void;
  closeAllConnections?: () => void;
}

interface TestServerHandle {
  abortStartupBackfill: (reason: string) => void;
  asPort: number;
  asServer: TestHttpServer;
  rsServer: TestHttpServer;
  schedulerManager?: { stop: () => void };
  startupBackfillDone: Promise<unknown>;
  startupRunHistoryBackfillDone: Promise<unknown>;
  startupSummaryEvidenceSweepDone: Promise<unknown>;
  stopBrowserSurfaceLeaseSweep: () => void;
  stopClientEventDeliveryWorker: () => Promise<void>;
  stopConnectorMaintenanceSweep: () => void;
}

interface ReviewStream {
  fields: string[];
  instance_ids: string[];
  name: string;
  required_fields?: string[];
  resources?: string[];
  time_constraint?: { field: string; since?: string; until?: string };
}

interface ReviewSource {
  access_mode: string;
  client_claims?: { commitments?: string[] } | null;
  index: number;
  purpose_description: string | null;
  resolved_streams: ReviewStream[];
  source: { id: string; kind: string };
  source_declaration: { digest: string; version: string };
}

interface ReviewArtifact {
  access_mode: string | null;
  approved_source_indexes?: number[];
  client: { client_id: string };
  client_claims?: { commitments?: string[] } | null;
  purpose_description?: string | null;
  resolved_streams?: ReviewStream[];
  source?: { id: string; kind: string };
  source_declaration?: { digest: string; version: string };
  source_narrowing?: Record<string, unknown>;
  sources?: ReviewSource[];
  subject: { id: string };
}

async function closeServer(server: TestServerHandle): Promise<void> {
  server.abortStartupBackfill("approval artifact rendering test shutdown");
  server.schedulerManager?.stop();
  server.stopBrowserSurfaceLeaseSweep();
  server.stopConnectorMaintenanceSweep();
  server.asServer.closeAllConnections?.();
  server.rsServer.closeAllConnections?.();
  const closeOne = (target: TestHttpServer) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      target.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  await Promise.allSettled([
    closeOne(server.asServer),
    closeOne(server.rsServer),
    server.startupBackfillDone,
    server.startupRunHistoryBackfillDone,
    server.startupSummaryEvidenceSweepDone,
    server.stopClientEventDeliveryWorker(),
  ]);
}

function loadSpotifyManifest(): Record<string, unknown> & { connector_id: string } {
  return JSON.parse(readFileSync(join(__dirname, "../fixtures/seed-manifests/spotify.json"), "utf8"));
}

function sourceManifest() {
  const manifest = loadSpotifyManifest();
  const topArtists = (manifest.streams as Array<Record<string, unknown> & { name: string; description?: string; schema: { properties: Record<string, unknown>; required: string[] }; selection: { fields: boolean } }>).find((stream) => stream.name === "top_artists");
  assert.ok(topArtists);
  const {
    coverage_strategy: _coverageStrategy,
    freshness_strategy: _freshnessStrategy,
    incremental: _incremental,
    ...declarationStream
  } = topArtists;
  return {
    ...manifest,
    source_declaration: {
      declaration_version: "approval-artifact-declaration-v1",
      display: { name: "Approval artifact Spotify" },
      protocol_version: "0.1.0",
      publisher: { id: "https://publishers.example.test/approval-artifact" },
      source: { id: SOURCE_ID, kind: "connector" },
      streams: [{ ...declarationStream, display: { label: "Reviewed artists" } }],
    },
  };
}

async function startFixtureServer(dbPath: string): Promise<TestServerHandle> {
  // The consent page names a source that is not registered under its declared ID by
  // asking the signed registry catalog. An empty offline catalog keeps the test off the
  // network: the real client retries for about a minute per page when it is unreachable.
  const connectorInstallService = createConnectorInstallService({
    ...installedConnectorManifestRegistration,
    catalogLoader: async () => [],
  });
  return (await startServer({ asPort: 0, connectorInstallService, dbPath, quiet: true, rsPort: 0 })) as TestServerHandle;
}

async function setup(dbPath = ":memory:"): Promise<{ asUrl: string; server: TestServerHandle }> {
  const server = await startFixtureServer(dbPath);
  const asUrl = `http://localhost:${server.asPort}`;
  const manifest = { ...loadSpotifyManifest(), source_declaration: sourceManifest().source_declaration };
  const registered = await fetch(`${asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(registered.status, 201, await registered.text());
  await registerConnector(sourceManifest());
  await seedPreRegisteredClients([
    {
      client_id: CLIENT_ID,
      client_name: "Frozen approval client",
      client_uri: "https://client.example.test/frozen",
      registration_mode: "pre_registered_public",
    },
  ]);
  const connectorId = canonicalConnectorKey(manifest.connector_id) ?? manifest.connector_id;
  const now = new Date().toISOString();
  await createSqliteConnectorInstanceStore().upsert({
    connectorId,
    connectorInstanceId: INSTANCE_ID,
    createdAt: now,
    displayName: "Frozen approval account",
    ownerSubjectId: "owner_local",
    sourceBinding: { fixture: INSTANCE_ID },
    sourceBindingKey: INSTANCE_ID,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
  return { asUrl, server };
}

async function stage(asUrl: string, details: Record<string, unknown>[]): Promise<string> {
  const response = await fetch(`${asUrl}/oauth/par`, {
    body: JSON.stringify({ authorization_details: details, client_id: CLIENT_ID }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  const body = JSON.parse(text) as { request_uri?: string };
  assert.ok(body.request_uri);
  return body.request_uri;
}

function selection(purposeDescription: string, claims?: { commitments: string[] }): Record<string, unknown> {
  return {
    access_mode: "continuous",
    ...(claims ? { client_claims: claims } : {}),
    purpose_code: "https://pdpp.dev/purpose/personalization",
    purpose_description: purposeDescription,
    retention: { max_duration: "P30D", on_expiry: "delete" },
    source: { id: SOURCE_ID, kind: "connector" },
    streams: [
      {
        fields: ["id", "name", "genres"],
        instance_ids: [INSTANCE_ID],
        name: "top_artists",
        resources: ["artist-frozen-42"],
        time_range: { since: "2026-01-01T00:00:00Z", until: "2026-07-01T00:00:00Z" },
      },
    ],
    type: "https://pdpp.dev/data-access",
  };
}

/** A request this server can't meet is staged like any other; only the owner's review says why (Core 1212). */
async function unmetReason(asUrl: string, detail: Record<string, unknown>): Promise<{ code?: string; message?: string }> {
  const requestUri = await stage(asUrl, [detail]);
  const response = await fetch(`${asUrl}/consent/review`, {
    body: JSON.stringify({ request_uri: requestUri, subject_id: "owner_local" }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(response.ok, false);
  return ((await response.json()) as { error: { code?: string; message?: string } }).error;
}

async function finalizeJsonReview(
  asUrl: string,
  requestUri: string,
  body: Record<string, unknown> = {}
): Promise<{ artifact: ReviewArtifact; revision: string }> {
  const response = await fetch(`${asUrl}/consent/review`, {
    body: JSON.stringify({ ...body, request_uri: requestUri, subject_id: "owner_local" }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const parsed = JSON.parse(text) as { approval_review: ReviewArtifact; approval_review_revision: string };
  assert.equal(typeof parsed.approval_review_revision, "string");
  return { artifact: parsed.approval_review, revision: parsed.approval_review_revision };
}

async function approveJson(asUrl: string, requestUri: string, revision: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const response = await fetch(`${asUrl}/consent/approve`, {
    body: JSON.stringify({ ...body, approval_review_revision: revision, confirm_reviewed_decision: "1", request_uri: requestUri }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text) as Record<string, unknown>;
}

function grantRights(grant: Record<string, unknown>): Record<string, unknown> {
  return {
    access_mode: grant.access_mode,
    client: grant.client,
    purpose_code: grant.purpose_code,
    purpose_description: grant.purpose_description,
    retention: grant.retention,
    source: grant.source,
    source_declaration: grant.source_declaration,
    streams: grant.streams,
    subject: grant.subject,
    version: grant.version,
  };
}

function mutateStagedRequest(deviceCode: string, mutate: (request: Record<string, unknown>) => void): void {
  const row = getDb()
    .prepare("SELECT params_json FROM pending_consents WHERE device_code = ?")
    .get<{ params_json: string }>(deviceCode);
  assert.ok(row);
  const request = JSON.parse(row.params_json) as Record<string, unknown>;
  mutate(request);
  getDb()
    .prepare("UPDATE pending_consents SET params_json = ? WHERE device_code = ?")
    .run(JSON.stringify(request), deviceCode);
  getDb().prepare("UPDATE connectors SET manifest = replace(manifest, 'Spotify', 'MUTABLE CATALOG DRIFT')").run();
}

test.afterEach(() => {
  closeDb();
});

test("resumed single HTML renders the same validated artifact as JSON despite request and catalog drift", async () => {
  const { asUrl, server } = await setup();
  try {
    const requestUri = await stage(asUrl, [selection("FROZEN SINGLE PURPOSE")]);
    const { artifact } = await finalizeJsonReview(asUrl, requestUri);
    const deviceCode = parsePendingConsentRequestUri(requestUri);
    assert.ok(deviceCode);
    const [stream] = artifact.resolved_streams ?? [];
    assert.ok(stream);
    assert.ok(artifact.source);
    assert.ok(artifact.source_declaration);

    const beforeDrift = (await (await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`)).text()).replace(/<\/?bdi>/gu, "");
    mutateStagedRequest(deviceCode, (request) => {
      request.client = { client_id: "MUTABLE REQUEST CLIENT", registration_mode: "pre_registered_public" };
      const requestSelection = request.selection as Record<string, unknown>;
      requestSelection.purpose_description = "MUTABLE REQUEST PURPOSE";
      request.source_binding = { id: "https://drift.example.test/source", kind: "provider_native" };
    });

    const resumed = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`);
    const html = (await resumed.text()).replace(/<\/?bdi>/gu, "");
    assert.equal(resumed.status, 200, html);
    assert.equal(withoutLiveSourceDisplay(html), withoutLiveSourceDisplay(beforeDrift), "only server display text and count-driven caption visibility may change; grant facts stay frozen");
    assert.match(html, /FROZEN SINGLE PURPOSE/);
    const technical = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}&technical=1`);
    const technicalHtml = (await technical.text()).replace(/<\/?bdi>/gu, "");
    assert.equal(technical.status, 200, technicalHtml);
    for (const fact of [
      artifact.client.client_id,
      artifact.subject.id,
      artifact.source.id,
      artifact.source.kind,
      artifact.source_declaration.version,
      artifact.source_declaration.digest,
      artifact.purpose_description,
      stream.name,
      ...stream.instance_ids,
      ...stream.fields,
      ...(stream.resources ?? []),
      stream.time_constraint?.field,
      stream.time_constraint?.since,
      stream.time_constraint?.until,
    ]) {
      assert.match(technicalHtml, new RegExp(String(fact).replace(REGEXP_SPECIAL_CHARACTERS_RE, "\\$&")));
    }
    assert.doesNotMatch(html, SINGLE_DRIFT_RE);
    assert.doesNotMatch(technicalHtml, SINGLE_DRIFT_RE);
    assert.doesNotMatch(html, SINGLE_FROZEN_FIELDS_RE);
  } finally {
    await closeServer(server);
  }
});

test("resumed batch HTML renders only approved frozen sources, order, and narrowing", async () => {
  const { asUrl, server } = await setup();
  try {
    const batchClaims = { commitments: ["Only use this approved source for batch recommendations"] };
    const requestUri = await stage(asUrl, [
      selection("REJECTED SOURCE PURPOSE"),
      selection("FROZEN BATCH PURPOSE", batchClaims),
    ]);
    const { artifact } = await finalizeJsonReview(asUrl, requestUri, {
      approved_source_indexes: [1],
      source_narrowing: {
        1: {
          fields: { top_artists: ["id", "name"] },
          since: { top_artists: "2026-02-01T00:00:00Z" },
          streams: ["top_artists"],
        },
      },
    });
    assert.deepEqual(artifact.approved_source_indexes, [1]);
    assert.equal(artifact.sources?.length, 1);
    const source = artifact.sources?.[0];
    assert.ok(source);
    assert.deepEqual(source.client_claims, batchClaims);
    const [stream] = source.resolved_streams;
    assert.ok(stream);
    const deviceCode = parsePendingConsentRequestUri(requestUri);
    assert.ok(deviceCode);

    mutateStagedRequest(deviceCode, (request) => {
      request.client = { client_id: "MUTABLE BATCH CLIENT", registration_mode: "pre_registered_public" };
      const entries = request.entries as Record<string, unknown>[];
      (entries[1]?.selection as Record<string, unknown>).purpose_description = "MUTABLE BATCH PURPOSE";
      (entries[1]?.selection as Record<string, unknown>).client_claims = { commitments: ["MUTABLE BATCH CLAIM"] };
    });

    const resumed = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`);
    const page = await resumed.text();
    const html = page.replace(/<\/?bdi>/gu, "");
    assert.equal(resumed.status, 200, html);
    for (const fact of [
      artifact.client.client_id,
      artifact.subject.id,
      source.purpose_description,
      source.source.id,
      source.source_declaration.version,
      source.source_declaration.digest,
      stream.name,
      ...stream.instance_ids,
      ...stream.fields,
      ...(stream.resources ?? []),
      "2026-02-01T00:00:00Z",
      "Staged source index",
      "Approval order",
      batchClaims.commitments[0],
    ]) {
      assert.match(html, new RegExp(String(fact).replace(REGEXP_SPECIAL_CHARACTERS_RE, "\\$&")));
    }
    const { document } = parseHTML(page);
    const sourceGroups = document.querySelectorAll(".hosted-ui-consent-kinds [data-approval-source]");
    assert.equal(sourceGroups.length, 1, "only the approved source appears");
    assert.equal(sourceGroups[0]?.getAttribute("data-approval-source"), "1");
    assert.equal(document.querySelectorAll("[data-approval-summary]").length, 1);
    assert.match(document.querySelector("[data-approval-bar] [data-approval-summary]")?.textContent ?? "", /^1 data source\b/);
    assert.doesNotMatch(html, BATCH_DRIFT_RE);
    assert.doesNotMatch(html, MUTABLE_BATCH_CLAIM_RE);
    assert.doesNotMatch(html, BATCH_FINAL_FIELDS_RE);
    assert.match(html, CONFIRM_REVIEWED_DECISION_RE);
    assert.match(html, CLIENT_CLAIM_DISCLAIMER_RE);
  } finally {
    await closeServer(server);
  }
});

test("resumed GET fails closed when the persisted artifact or digest is corrupt", async () => {
  const { asUrl, server } = await setup();
  try {
    const requestUri = await stage(asUrl, [selection("FROZEN CORRUPTION PURPOSE")]);
    await finalizeJsonReview(asUrl, requestUri);
    const deviceCode = parsePendingConsentRequestUri(requestUri);
    assert.ok(deviceCode);
    getDb()
      .prepare("UPDATE pending_consents SET approval_review_digest = ? WHERE device_code = ?")
      .run("sha256:corrupt", deviceCode);
    const digestMismatch = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`, {
      headers: { Accept: "application/json" },
    });
    assert.equal(digestMismatch.status, 400, await digestMismatch.text());

    getDb()
      .prepare("UPDATE pending_consents SET approval_review_json = ?, subject_id = ? WHERE device_code = ?")
      .run("{not-json", "owner_local", deviceCode);
    const malformed = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`, {
      headers: { Accept: "application/json" },
    });
    assert.equal(malformed.status, 400, await malformed.text());
  } finally {
    await closeServer(server);
  }
});

test("client claims are frozen in final review evidence without becoming grant rights", async () => {
  const { asUrl, server } = await setup();
  try {
    const firstClaims = { commitments: ["Only use this for concert recommendations"] };
    const secondClaims = { commitments: ["Only use this for playlist cleanup"] };
    const firstRequestUri = await stage(asUrl, [selection("FROZEN CLAIM PURPOSE", firstClaims)]);
    const secondRequestUri = await stage(asUrl, [selection("FROZEN CLAIM PURPOSE", secondClaims)]);

    const firstReview = await finalizeJsonReview(asUrl, firstRequestUri);
    const secondReview = await finalizeJsonReview(asUrl, secondRequestUri);
    assert.notEqual(firstReview.revision, secondReview.revision, "client_claims must affect the review digest");
    assert.deepEqual(firstReview.artifact.client_claims, firstClaims);
    assert.deepEqual(secondReview.artifact.client_claims, secondClaims);

    const firstDeviceCode = parsePendingConsentRequestUri(firstRequestUri);
    assert.ok(firstDeviceCode);
    mutateStagedRequest(firstDeviceCode, (request) => {
      const requestSelection = request.selection as Record<string, unknown>;
      requestSelection.client_claims = { commitments: ["MUTABLE CLAIM DRIFT"] };
    });
    const resumed = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(firstRequestUri)}`);
    const html = (await resumed.text()).replace(/<\/?bdi>/gu, "");
    assert.equal(resumed.status, 200, html);
    assert.match(html, CONCERT_RECOMMENDATIONS_RE);
    const kinds = html.match(/<section class="hosted-ui-consent-kinds[\s\S]*?<\/section>/)?.[0];
    assert.ok(kinds);
    assert.doesNotMatch(kinds, CONCERT_RECOMMENDATIONS_RE, "client commitments must not become allowed record kinds");
    assert.match(html, CLIENT_CLAIM_DISCLAIMER_RE);
    assert.doesNotMatch(html, MUTABLE_CLAIM_DRIFT_RE);

    const staleApprove = await fetch(`${asUrl}/consent/approve`, {
      body: JSON.stringify({ approval_review_revision: firstReview.revision, confirm_reviewed_decision: "1", request_uri: firstRequestUri }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(staleApprove.status, 400, await staleApprove.text());

    const thirdRequestUri = await stage(asUrl, [selection("FROZEN CLAIM PURPOSE", firstClaims)]);
    const thirdReview = await finalizeJsonReview(asUrl, thirdRequestUri);
    const firstApproved = await approveJson(asUrl, thirdRequestUri, thirdReview.revision);
    const secondApproved = await approveJson(asUrl, secondRequestUri, secondReview.revision);
    const firstGrant = firstApproved.grant as Record<string, unknown>;
    const secondGrant = secondApproved.grant as Record<string, unknown>;
    assert.ok(firstGrant);
    assert.ok(secondGrant);
    assert.equal(firstGrant.client_claims, undefined);
    assert.equal(secondGrant.client_claims, undefined);
    assert.deepEqual(grantRights(firstGrant), grantRights(secondGrant));
  } finally {
    await closeServer(server);
  }
});

function withoutLiveSourceDisplay(html: string): string {
  const { document } = parseHTML(html);
  const row = document.querySelector("[data-source-id][data-account-ids]");
  assert.ok(row, "server-authored display is present beside frozen identity evidence");
  const accountIds = row.getAttribute("data-account-ids")!;
  const caption = row.querySelector("p.pdpp-caption");
  if (caption) assert.equal(caption.textContent, `Account ${accountIds.length > 20 ? accountIds.slice(-8) : accountIds}`, "a count-driven caption must show the short frozen account ID");
  row.innerHTML = "<span>SERVER DISPLAY NAME</span>";
  return document.toString()
    .replace(/(<h1\b[^>]*>[^<]* wants to read )[^<]*(<\/h1>)/, "$1SERVER DISPLAY NAME$2");
}

async function defaultPage(asUrl: string, requestUri: string): Promise<string> {
  const response = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`);
  const html = (await response.text()).replace(/<\/?bdi>/gu, "");
  assert.equal(response.status, 200, html);
  return html;
}

test("final default approval distinguishes two accounts of the same provider and states scope limits", async () => {
  const { asUrl, server } = await setup();
  try {
    const store = createSqliteConnectorInstanceStore();
    const original = await store.get(INSTANCE_ID);
    assert.ok(original);
    const secondId = "cin_approval_artifact_second";
    await store.upsert({ ...original, connectorInstanceId: secondId, displayName: "Work listening", sourceBindingKey: secondId });
    const accounts: Array<[string, string, string]> = [[INSTANCE_ID, "Frozen approval account", "Work listening"], [secondId, "Work listening", "Frozen approval account"]];
    for (const [id, label, other] of accounts) {
      const detail = selection("Recommendations");
      const streams = detail.streams as Array<Record<string, unknown>>;
      const stream = streams[0];
      assert.ok(stream);
      stream.instance_ids = [id];
      const requestUri = await stage(asUrl, [detail]);
      await finalizeJsonReview(asUrl, requestUri);
      const html = (await defaultPage(asUrl, requestUri)).replace(/<\/?bdi>/gu, "");
      assert.ok(html.includes(label));
      assert.ok(!html.includes(other));
      assert.match(html, /Fields:.*Name.*Genres/);
      assert.match(html, /From Jan\u00a01,\u00a02026 at 00:00 UTC \(included\) up to Jul\u00a01,\u00a02026 at 00:00 UTC \(not included\)/);
      assert.match(html, /Reviewed artists[\s\S]*Only 1 specific record/);
      const [facts = ""] = html.match(/<details class="hosted-ui-details" data-approval-final-facts>[\s\S]*?<\/details>/u) ?? [];
      assert.match(facts, /Only these records: (?:<bdi>)?artist-frozen-42/u);
      assert.doesNotMatch(html.replace(facts, ""), /artist-frozen-42/);
      const technical = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}&technical=1`);
      assert.match(await technical.text(), /artist-frozen-42/);
      const deviceCode = parsePendingConsentRequestUri(requestUri);
      if (!deviceCode) throw new Error("staged request URI did not contain a device code");
      mutateStagedRequest(deviceCode, () => {});
      const account = await store.get(id);
      assert.ok(account);
      const renamedLabel = `Renamed ${label}`;
      await store.upsert({ ...account, displayName: renamedLabel });
      const renamed = await defaultPage(asUrl, requestUri);
      assert.ok(renamed.includes(renamedLabel));
      assert.equal(withoutLiveSourceDisplay(renamed), withoutLiveSourceDisplay(html));
      await store.upsert(account);
    }
  } finally { await closeServer(server); }
});


test("default initial and final approval show duration and the app’s promise and place the request code in Technical details", async () => {
  const { asUrl, server } = await setup();
  try {
    const requestUri = await stage(asUrl, [selection("Recommendations")]);
    for (const final of [false, true]) {
      if (final) await finalizeJsonReview(asUrl, requestUri);
      const html = await defaultPage(asUrl, requestUri);
      const { document } = parseHTML(html);
      const narrow = document.querySelector("details.hosted-ui-narrow");
      assert.equal(Boolean(narrow), !final, "only the page drawn before the review offers choices");
      assert.equal(html.match(/Each record also shows its ID/gu)?.length, 1, "said once: beside the choice of fields, else under what the app can read");
      const stated = document.querySelector(final ? "[data-approval-read] [data-approval-record-identifiers]" : "details.hosted-ui-narrow");
      assert.match(stated?.textContent ?? "", /Each record also shows its ID, its type and which data source it came from, even when you hide fields\./);
      const facts = [
        ">Who is asking</h2>",
        ">For how long</h2>",
        "Until you remove it.",
        ">After you allow</h2>",
        // A pre-registered client proved no address, so the sentences about it say "This app", as the headline says "An app".
        "Removing access stops new reads. This app may keep what it has already read.",
        "This app promises to delete its copy after 30 days.",
        ">What it can read</h2>",
        ">Allow</button>",
      ];
      let previous = -1;
      for (const fact of facts) {
        const position = html.indexOf(fact, previous + 1);
        assert.ok(position > previous, `${final ? "final" : "initial"} approval: missing or out of order: ${fact}`);
        previous = position;
      }
      const deviceCode = parsePendingConsentRequestUri(requestUri);
      const row = getDb().prepare("SELECT user_code FROM pending_consents WHERE device_code = ?").get<{ user_code: string }>(deviceCode);
      assert.ok(row?.user_code);
      assert.ok(!html.includes(row.user_code));
      const technical = document.querySelector('a[href$="technical=1"]');
      assert.equal(technical?.textContent, "Technical details");
      const href = technical?.getAttribute("href");
      assert.ok(href);
      const detail = await fetch(new URL(href, asUrl));
      assert.equal(detail.status, 200);
      assert.ok((await detail.text()).includes(row.user_code));
    }
  } finally { await closeServer(server); }
});


test("a changed live catalog cannot name a different source on the frozen final approval", async () => {
  const { asUrl, server } = await setup();
  try {
    const requestUri = await stage(asUrl, [selection("Recommendations")]);
    const reviewed = await finalizeJsonReview(asUrl, requestUri);
    const before = await defaultPage(asUrl, requestUri);
    for (const row of getDb().prepare("SELECT manifest FROM connectors").all<{ manifest: string }>()) {
      const manifest = JSON.parse(row.manifest);
      manifest.name = "DIFFERENT SOURCE";
      manifest.display_name = "DIFFERENT SOURCE";
      manifest.source_declaration.source.id = "https://different.example.test/source";
      getDb().prepare("UPDATE connectors SET manifest = ? WHERE manifest = ?").run(JSON.stringify(manifest), row.manifest);
    }
    const after = await defaultPage(asUrl, requestUri);
    assert.doesNotMatch(after, /DIFFERENT SOURCE|different\.example\.test/);
    assert.ok(after.includes(`data-source-id="${SOURCE_ID}"`));
    assert.ok(after.includes(`data-account-ids="${INSTANCE_ID}"`));
    assert.equal(withoutLiveSourceDisplay(after), withoutLiveSourceDisplay(before));
    assert.deepEqual((await finalizeJsonReview(asUrl, requestUri)).artifact, reviewed.artifact);
  } finally { await closeServer(server); }
});

test("consent uses retained source and stream display text on first and final single and batch pages", async () => {
  const { asUrl, server } = await setup();
  try {
    for (const details of [[selection("One")], [selection("One"), selection("Two")]]) {
      await registerConnector(sourceManifest());
      const requestUri = await stage(asUrl, details);
      for (const row of getDb().prepare("SELECT manifest FROM connectors").all<{ manifest: string }>()) {
        const manifest = JSON.parse(row.manifest);
        manifest.display_name = "LIVE CATALOG NAME";
        manifest.source_declaration.display.name = "LIVE DECLARATION NAME";
        manifest.source_declaration.streams[0].display = { label: "LIVE STREAM LABEL" };
        getDb().prepare("UPDATE connectors SET manifest = ? WHERE manifest = ?").run(JSON.stringify(manifest), row.manifest);
      }
      const first = await defaultPage(asUrl, requestUri);
      assert.match(first, /Approval artifact Spotify/);
      assert.match(first, /Reviewed artists/);
      assert.doesNotMatch(first, /LIVE CATALOG NAME|LIVE DECLARATION NAME|LIVE STREAM LABEL/);
      assert.match(first, /All 1 types of data this source offers today. Types it adds later are not included./);
      await finalizeJsonReview(asUrl, requestUri, details.length > 1 ? { approved_source_indexes: [0, 1] } : {});
      const final = await defaultPage(asUrl, requestUri);
      assert.match(final, /Approval artifact Spotify/);
      assert.match(final, /Reviewed artists/);
      assert.doesNotMatch(final, /LIVE CATALOG NAME|LIVE DECLARATION NAME|LIVE STREAM LABEL/);
      assert.match(final, /Types it adds later are not included/);
    }
  } finally { await closeServer(server); }
});

test("missing, malformed and changed retained snapshots reject resumed pages and approval", async () => {
  const { asUrl, server } = await setup();
  try {
    for (const batch of [false, true]) {
      for (const fault of ["missing", "malformed", "digest"]) {
        const requestUri = await stage(asUrl, batch ? [selection("One"), selection("Two")] : [selection("One")]);
        const reviewed = await finalizeJsonReview(asUrl, requestUri, batch ? { approved_source_indexes: [0, 1] } : {});
        const deviceCode = parsePendingConsentRequestUri(requestUri);
        const row = getDb().prepare("SELECT params_json FROM pending_consents WHERE device_code = ?").get<{ params_json: string }>(deviceCode);
        assert.ok(row);
        const params = JSON.parse(row.params_json);
        const target = batch ? params.entries[0] : params;
        if (fault === "missing") delete target.source_declaration_snapshot;
        else if (fault === "malformed") target.source_declaration_snapshot = {};
        else target.source_declaration_snapshot.declaration.display.name = "Changed retained name";
        getDb().prepare("UPDATE pending_consents SET params_json = ? WHERE device_code = ?").run(JSON.stringify(params), deviceCode);
        const page = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`);
        const html = (await page.text()).replace(/<\/?bdi>/gu, "");
        assert.equal(page.status, 400, html);
        assert.doesNotMatch(html, /action="\/consent\/approve"/);
        const approval = await fetch(`${asUrl}/consent/approve`, {
          body: JSON.stringify({ confirm_reviewed_decision: "1", request_uri: requestUri, approval_review_revision: reviewed.revision }),
          headers: { Accept: "application/json", "Content-Type": "application/json" }, method: "POST",
        });
        assert.equal(approval.status, 400, await approval.text());
      }
    }
  } finally { await closeServer(server); }
});

test("a stream description never names the type: the humanised identifier does", async () => {
  const { asUrl, server } = await setup();
  try {
    for (const description of ["Saved favorites", "x".repeat(60), "x".repeat(61), "Two\nlines"]) {
      const manifest = sourceManifest();
      const declared = manifest.source_declaration.streams[0];
      assert.ok(declared);
      Reflect.deleteProperty(declared, "display");
      declared.description = description;
      await registerConnector(manifest);
      const requestUri = await stage(asUrl, [selection("Fallbacks")]);
      const expected = "Top artists";
      for (const final of [false, true]) {
        if (final) await finalizeJsonReview(asUrl, requestUri);
        const html = (await defaultPage(asUrl, requestUri)).replace(/<\/?bdi>/gu, "");
        assert.ok(html.includes(expected));
        assert.ok(!html.includes("Saved favorites"), "the engineers' description is not shown");
        assert.match(html, /Approval artifact Spotify/);
      }
    }
  } finally { await closeServer(server); }
});

test("wildcard breadth is frozen and disappears after narrowing the reviewed stream list", async () => {
  const { asUrl, server } = await setup();
  try {
    const manifest = sourceManifest();
    const artist = manifest.source_declaration.streams[0];
    assert.ok(artist);
    manifest.source_declaration.streams.push({ ...artist, name: "saved_tracks", display: { label: "Saved favorites" } });
    await registerConnector(manifest);
    for (const batch of [false, true]) {
      await registerConnector(manifest);
      const detail = { ...selection("All today"), streams: [{ name: "*", fields: ["*"], instance_ids: [INSTANCE_ID] }] };
      const requestUri = await stage(asUrl, batch ? [detail, detail] : [detail]);
      await registerConnector({
        ...manifest,
        source_declaration: { ...manifest.source_declaration, streams: [
          ...manifest.source_declaration.streams,
          { ...artist, name: "future_records", display: { label: "Future records" } },
        ] },
      });
      const first = await defaultPage(asUrl, requestUri);
      assert.match(first, /All 2 types of data this source offers today/);
      assert.doesNotMatch(first, /Future records/);
      assert.match(first, /Reviewed artists/);
      assert.match(first, /Saved favorites/);
      const reviewed = await finalizeJsonReview(asUrl, requestUri, {
        ...(batch ? { approved_source_indexes: [0] } : {}),
        source_narrowing: { "0": { streams: ["top_artists"] } },
      });
      const final = await defaultPage(asUrl, requestUri);
      assert.doesNotMatch(final, /Types it adds later are not included|Saved favorites/);
      assert.match(final, /Reviewed artists/);
      const facts = parseHTML(final).document.querySelector("details[data-approval-final-facts]");
      assert.ok(facts);
      assert.deepEqual(Array.from(facts.querySelectorAll("[data-approval-stream-facts]")).map((row) => (row as { getAttribute(name: string): string | null }).getAttribute("data-approval-stream-facts")), ["top_artists"]);
      const stream = (batch ? reviewed.artifact.sources?.[0]?.resolved_streams : reviewed.artifact.resolved_streams)?.[0];
      assert.ok(stream);
      assert.equal(facts.querySelector("[data-approval-exact-fields]")?.textContent, `Fields: ${stream.fields.join(", ")}`);
      assert.equal(facts.querySelector("[data-approval-exact-instances]")?.textContent, `Instance IDs: ${stream.instance_ids.join(", ")}`);
      assert.equal(facts.querySelector("[data-approval-client-id]")?.textContent, reviewed.artifact.client.client_id);
    }
  } finally { await closeServer(server); }
});


test("review omits optional streams but refuses dropping required streams after expansion", async (t) => {
  for (const batch of [false, true]) {
    for (const kind of ["required", "optional", "default", "wildcard-required", "wildcard-optional", "wildcard-default", "preset"] as const) {
      await t.test(`${batch ? "batch" : "single"}: ${kind}`, async () => {
        const { asUrl, server } = await setup();
        try {
          const manifest = sourceManifest();
          manifest.source_declaration.streams.push({ ...manifest.source_declaration.streams[0]!, name: "more_artists" });
          const declaration = manifest.source_declaration as Record<string, unknown>;
          declaration.selection_presets = [{ id: "both", label: "Both artist types", streams: [{ name: "top_artists", fields: ["id", "name", "genres"] }, { name: "more_artists", fields: ["id", "name", "genres"] }] }];
          await registerConnector(manifest);
          const detail = selection("Recommendations");
          const first = (detail.streams as Array<Record<string, unknown>>)[0]!;
          if (kind === "preset") {
            delete detail.streams;
            detail.selection_preset = "both";
          } else if (kind.startsWith("wildcard")) {
            detail.streams = [{ name: "*", fields: ["id", "name", "genres"], instance_ids: [INSTANCE_ID], ...(kind === "wildcard-default" ? {} : { necessity: kind === "wildcard-required" ? "required" : "optional" }) }];
          } else {
            detail.streams = [{ ...first, ...(kind === "default" ? {} : { necessity: kind }) }, { ...first, name: "more_artists", necessity: "optional" }];
          }
          const uri = await stage(asUrl, batch ? [detail, { ...detail, purpose_description: "Other recommendations" }] : [detail]);
          if (!batch && kind === "required") {
            const { document } = parseHTML(await defaultPage(asUrl, uri));
            assert.equal(document.querySelector("[data-narrow-stream='top_artists'] [data-approval-necessity]")?.textContent, "Required by the app");
            assert.equal(document.querySelector("[data-narrow-stream='more_artists'] [data-approval-necessity]")?.textContent, "Optional");
          }
          const response = await fetch(`${asUrl}/consent/review`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ request_uri: uri, subject_id: "owner_local", ...(batch ? { approved_source_indexes: [0] } : {}), source_narrowing: { 0: { streams: ["more_artists"] } } }),
          });
          const text = await response.text();
          const optional = kind !== "required" && kind !== "wildcard-required";
          assert.equal(response.status, optional ? 200 : 400, text);
          if (!optional) assert.match(text, /required streams|requires the kinds of records you left out/);
        } finally { await closeServer(server); }
      });
    }
  }
});

test("owner review omits an unavailable optional account and refuses required or mixed accounts", async () => {
  const { asUrl, server } = await setup();
  try {
    const manifest = sourceManifest();
    manifest.source_declaration.streams.push({ ...manifest.source_declaration.streams[0]!, name: "more_artists" });
    await registerConnector(manifest);
    const store = createSqliteConnectorInstanceStore();
    const original = await store.get(INSTANCE_ID);
    assert.ok(original);
    const pausedId = "cin_approval_artifact_paused";
    await store.upsert({
      ...original, connectorInstanceId: pausedId, sourceBindingKey: pausedId, status: "paused",
    });

    const detail = selection("Recommendations");
    const first = (detail.streams as Array<Record<string, unknown>>)[0];
    assert.ok(first);
    const retained = { ...first, necessity: "required" };
    const extra = (ids: string[], necessity?: "required") => ({
      ...first, name: "more_artists", resources: undefined, instance_ids: ids,
      ...(necessity ? { necessity } : {}),
    });
    const reviewRequest = (requestUri: string) => fetch(`${asUrl}/consent/review`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ request_uri: requestUri, subject_id: "owner_local" }),
    });

    for (const id of ["cin_approval_artifact_unavailable", pausedId]) {
      const uri = await stage(asUrl, [{ ...detail, streams: [retained, extra([id])] }]);
      const page = parseHTML(await defaultPage(asUrl, uri)).document;
      assert.match(page.querySelector("[data-approval-omitted-unavailable]")?.textContent ?? "", /accounts could not be used/);
      const { artifact, revision } = await finalizeJsonReview(asUrl, uri);
      assert.deepEqual(artifact.resolved_streams?.map(({ name }) => name), ["top_artists"]);
      const reopened = parseHTML(await defaultPage(asUrl, uri)).document;
      const note = reopened.querySelector("[data-approval-omitted-unavailable]")?.textContent ?? "";
      assert.match(note, /accounts could not be used/);
      assert.ok(!note.includes(id), "the reopened note does not identify an unavailable account");
      assert.equal(Object.hasOwn(artifact, "approval_review_omissions_revision"), false);
      const { grant } = await approveJson(asUrl, uri, revision) as { grant: { streams: ReviewStream[] } };
      assert.deepEqual(grant.streams.map(({ name }) => name), ["top_artists"]);

      const requiredUri = await stage(asUrl, [{ ...detail, streams: [retained, extra([id], "required")] }]);
      const refused = await reviewRequest(requiredUri);
      const refusedBody = await refused.text();
      assert.ok(!refusedBody.includes(id));
      if (id === pausedId) {
        assert.equal(refused.status, 403, "the person's own account, which cannot be used now");
        assert.equal((JSON.parse(refusedBody) as { error: { code: string } }).error.code, "access_denied");
      } else {
        // Nobody's account answers as somebody else's does: the link is not this person's to open.
        assert.equal(refused.status, 404);
      }
    }

    const partial = await stage(asUrl, [{ ...detail, streams: [retained, extra([INSTANCE_ID, pausedId])] }]);
    const partialReview = await reviewRequest(partial);
    assert.equal(partialReview.ok, false);
    assert.match(await partialReview.text(), /ineligible instance handle/);

    const none = await stage(asUrl, [{ ...detail, streams: [extra([pausedId])] }]);
    const noneReview = await reviewRequest(none);
    assert.equal(noneReview.status, 403);
    assert.match(await noneReview.text(), /access_denied/);

    const batchUri = await stage(asUrl, [
      { ...detail, streams: [retained, extra([pausedId])] },
      { ...detail, purpose_description: "Other recommendations", streams: [retained] },
    ]);
    const batch = await finalizeJsonReview(asUrl, batchUri, { approved_source_indexes: [0, 1] });
    assert.deepEqual(batch.artifact.sources?.map(({ resolved_streams }) => resolved_streams.map(({ name }) => name)), [
      ["top_artists"], ["top_artists"],
    ]);
    const reopenedBatch = parseHTML(await defaultPage(asUrl, batchUri)).document;
    assert.match(reopenedBatch.querySelector("[data-approval-omitted-unavailable]")?.textContent ?? "", /accounts could not be used/);
    const batchResult = await approveJson(asUrl, batchUri, batch.revision);
    assert.equal((batchResult.grant as { child_grants: unknown[] }).child_grants.length, 2);

    await store.updateStatus(pausedId, { status: "active", updatedAt: new Date().toISOString() });
    const staleUri = await stage(asUrl, [{ ...detail, streams: [retained, extra([pausedId])] }]);
    const stale = await finalizeJsonReview(asUrl, staleUri);
    assert.equal(stale.artifact.resolved_streams?.length, 2);
    const noOmission = parseHTML(await defaultPage(asUrl, staleUri)).document;
    assert.ok(!noOmission.querySelector("[data-approval-omitted-unavailable]"));
    await store.updateStatus(pausedId, { status: "paused", updatedAt: new Date().toISOString() });
    const grantCount = () => getDb().prepare("SELECT COUNT(*) AS count FROM grants").get<{ count: number }>()?.count;
    const before = grantCount();
    const staleApproval = await fetch(`${asUrl}/consent/approve`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        request_uri: staleUri, approval_review_revision: stale.revision, confirm_reviewed_decision: "1",
      }),
    });
    assert.equal(staleApproval.ok, false);
    assert.equal(grantCount(), before, "a newly ineligible reviewed account must not silently change or issue the grant");
  } finally {
    await closeServer(server);
  }
});

test("all-fields requests resolve before review even without field projection support", async () => {
  const { asUrl, server } = await setup();
  try {
    for (const supportsProjection of [true, false]) {
      const manifest = sourceManifest();
      const stream = manifest.source_declaration.streams[0]!;
      if (!supportsProjection) {
        (manifest as Record<string, unknown>).version = "1.0.1";
        manifest.source_declaration.declaration_version = "full-fields-v2";
        (stream.selection as { fields: boolean }).fields = false;
        const registration = await fetch(`${asUrl}/connectors`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(manifest) });
        assert.equal(registration.status, 201, await registration.text());
      }
      const detail = selection("Recommendations");
      (detail.streams as Array<Record<string, unknown>>)[0]!.fields = ["*"];
      const uri = await stage(asUrl, [detail]);
      const { artifact } = await finalizeJsonReview(asUrl, uri);
      assert.ok(artifact.resolved_streams);
      assert.deepEqual([...artifact.resolved_streams[0]!.fields].sort(), Object.keys((stream.schema as { properties: Record<string, unknown> }).properties).sort());
      assert.equal(artifact.resolved_streams[0]!.fields.includes("*"), false);
    }
    const subset = selection("Recommendations");
    (subset.streams as Array<Record<string, unknown>>)[0]!.fields = ["name"];
    assert.match((await unmetReason(asUrl, subset)).message ?? "", /does not support the requested field selection/);
  } finally { await closeServer(server); }
});

test("request fields must be declared own properties rather than inherited names", async () => {
  const { asUrl, server } = await setup();
  try {
    for (const fields of [["toString"], ["constructor"], ["__proto__"]]) {
      const detail = selection("Recommendations");
      (detail.streams as Array<Record<string, unknown>>)[0]!.fields = fields;
      assert.equal((await unmetReason(asUrl, detail)).code, "source.authorization_details_invalid", JSON.stringify(fields));
    }
    const mixed = selection("Recommendations");
    (mixed.streams as Array<Record<string, unknown>>)[0]!.fields = ["*", "id"];
    const refused = await fetch(`${asUrl}/oauth/par`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_id: CLIENT_ID, authorization_details: [mixed] }) });
    assert.equal(refused.status, 400);
    assert.equal(((await refused.json()) as { error: { code: string } }).error.code, "invalid_authorization_details");
    const manifest = sourceManifest();
    (manifest as Record<string, unknown>).version = "1.0.1";
    manifest.source_declaration.declaration_version = "declared-constructor-v2";
    const schema = manifest.source_declaration.streams[0]!.schema as { properties: Record<string, unknown>; required: string[] };
    schema.properties = { ...schema.properties, ["constructor"]: { type: "string" } };
    schema.required = [...schema.required, "constructor"];
    const registration = await fetch(`${asUrl}/connectors`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(manifest) });
    assert.equal(registration.status, 201, await registration.text());
    const detail = selection("Recommendations");
    (detail.streams as Array<Record<string, unknown>>)[0]!.fields = ["constructor"];
    const uri = await stage(asUrl, [detail]);
    const { artifact } = await finalizeJsonReview(asUrl, uri);
    assert.ok(artifact.resolved_streams);
    assert.ok(artifact.resolved_streams[0]!.fields.includes("constructor"));
  } finally { await closeServer(server); }
});

test("declarations reject required fields absent from their root properties", async () => {
  const { asUrl, server } = await setup();
  try {
    const manifest = sourceManifest();
    (manifest as Record<string, unknown>).version = "1.0.1";
    manifest.source_declaration.declaration_version = "invalid-required-field-v2";
    const schema = manifest.source_declaration.streams[0]!.schema as { required: string[] };
    schema.required = [...schema.required, "not_declared"];
    const response = await fetch(`${asUrl}/connectors`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(manifest) });
    const text = await response.text();
    assert.equal(response.status, 400, text);
    assert.match(text, /This source requires fields it does not define: not_declared/);
  } finally { await closeServer(server); }
});

for (const batch of [false, true]) {
  test(`${batch ? "batch" : "single"} approval freezes filter fields for grant version 0.2.0`, async () => {
    const { asUrl, server } = await setup();
    try {
      const detail = { ...selection("Recommendations"), grant_version: "0.2.0" };
      const uri = await stage(asUrl, batch ? [detail, detail] : [detail]);
      const { revision } = await finalizeJsonReview(asUrl, uri, batch ? { approved_source_indexes: [0, 1] } : {});
      await approveJson(asUrl, uri, revision, { confirm_reviewed_decision: true });
      const rows = getDb().prepare("SELECT grant_json FROM grants").all<{ grant_json: string }>();
      assert.equal(rows.length, batch ? 2 : 1);
      for (const row of rows) {
        const grant = JSON.parse(row.grant_json);
        assert.equal(grant.version, "0.2.0");
        assert.deepEqual(grant.streams[0].filter_fields, {
          id: { range: [], type: "string" },
          name: { range: [], type: "string" },
        });
      }
    } finally { await closeServer(server); }
  });

  test(`${batch ? "batch" : "single"} accept refuses dropping a type the app requires`, async () => {
    const { asUrl, server } = await setup();
    try {
      const manifest = sourceManifest();
      manifest.source_declaration.streams.push({ ...manifest.source_declaration.streams[0]!, name: "more_artists" });
      await registerConnector(manifest);
      const detail = selection("Recommendations");
      const first = (detail.streams as Array<Record<string, unknown>>)[0]!;
      detail.streams = [{ ...first, necessity: "required" }, { ...first, name: "more_artists", necessity: "optional" }];
      const uri = await stage(asUrl, batch ? [detail, { ...detail, purpose_description: "Other recommendations" }] : [detail]);
      const before = getDb().prepare("SELECT COUNT(*) AS count FROM grants").get<{ count: number }>()!.count;
      const response = await fetch(`${asUrl}/consent/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ request_uri: uri, subject_id: "owner_local", ...(batch ? { approved_source_indexes: [0] } : {}), source_narrowing: { 0: { streams: ["more_artists"] } } }),
      });
      const text = await response.text();
      const review = JSON.parse(text) as { approval_review_revision?: string };
      const accepted = await fetch(`${asUrl}/consent/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ request_uri: uri, approval_review_revision: review.approval_review_revision || "no-approved-review", confirm_reviewed_decision: true }),
      });
      assert.equal(accepted.status, 400, await accepted.text());
      assert.equal(response.status, 400, text);
      assert.match(text, /This app requires the kinds of records you left out/);
      assert.equal(getDb().prepare("SELECT COUNT(*) AS count FROM grants").get<{ count: number }>()!.count, before);
      const pending = getDb().prepare("SELECT status FROM pending_consents WHERE device_code = ?").get<{ status: string }>(parsePendingConsentRequestUri(uri));
      assert.equal(pending?.status, "pending");
    } finally { await closeServer(server); }
  });
}

for (const batch of [false, true]) {
  test(`final ${batch ? "batch" : "single"} approval discloses what happens to data the app has read`, async () => {
    const { asUrl, server } = await setup();
    try {
      const requestUri = await stage(asUrl, batch ? [selection("One"), selection("Two")] : [selection("One")]);
      await finalizeJsonReview(asUrl, requestUri, batch ? { approved_source_indexes: [0, 1] } : {});
      const html = await defaultPage(asUrl, requestUri);
      const disclosure = buildHostedMcpHeldDataDisclosure("This app", "");
      assert.ok(!html.includes("This app did not say how long"));
      const disclosureControl = parseHTML(html).document.querySelector("[data-approval-held] details");
      assert.equal(disclosureControl?.querySelector("summary")?.textContent, "What happens to data it has read");
      assert.equal(disclosureControl?.hasAttribute("open"), false);
      for (const text of [...disclosure.summary, ...disclosure.details]) {
        assert.ok(html.includes(text), `Missing held-data disclosure: ${text}`);
      }
    } finally { await closeServer(server); }
  });
}

test("PAR rejects a missing fields or view selector and validates explicit minima", async () => {
  const { asUrl, server } = await setup();
  const forms = (stream: Record<string, unknown>) => {
    const request = selection("Recommendations inside the requested period");
    return { ...request, streams: [{ name: "top_artists", ...stream }] };
  };
  const start = "2026-01-01T00:00:00Z";
  const until = "2026-01-02T00:00:00Z";
  const minimum = { fields: ["source_updated_at"], time_range: { since: "2026-01-01T00:00:00.000Z", until: "2026-01-01T01:00:00.000Z" } };
  const requested = { fields: ["*"], necessity: "required", time_range: { since: start, until } };
  const send = (stream: Record<string, unknown>) => fetch(`${asUrl}/oauth/par`, {
    body: JSON.stringify({ authorization_details: [forms(stream)], client_id: CLIENT_ID }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  try {
    for (const stream of [
      {},
      { ...requested, minimum: {} },
      { ...requested, minimum: { resources: ["x"] } },
      { ...requested, minimum: { fields: ["source_updated_at", "source_updated_at"] } },
      { ...requested, minimum: { time_range: { since: start, until: "2026-01-03T00:00:00Z" } } },
    ]) {
      const refused = await send(stream);
      assert.equal(refused.status, 400);
      const refusal = (await refused.json()) as { error?: string | { code?: string } };
      assert.equal(typeof refusal.error === "object" ? refusal.error.code : refusal.error, "invalid_authorization_details");
    }
    const undeclared = forms({ ...requested, minimum: { fields: ["unmapped_projection_field"] } });
    assert.equal((await unmetReason(asUrl, undeclared)).code, "source.authorization_details_invalid");
    const uri = await stage(asUrl, [forms({ ...requested, minimum })]);
    const reviewed = await finalizeJsonReview(asUrl, uri);
    assert.equal(Object.hasOwn(reviewed.artifact, "requested_minimums"), false);
  } finally { await closeServer(server); }
});

const RETAINED_MINIMUM = {
  fields: ["genres"],
  time_range: { since: "2026-01-01T00:30:00.000Z", until: "2026-01-01T01:00:00.000Z" },
};

function selectionWithRetainedMinimum(): Record<string, unknown> {
  const detail = selection("Recommendations with a retained minimum");
  const [stream] = detail.streams as Record<string, unknown>[];
  return { ...detail, streams: [{ ...stream, necessity: "required", minimum: RETAINED_MINIMUM }] };
}

test("the owner sees the requested minimum and issuance keeps the fields and bounds", async () => {
  const { asUrl, server } = await setup();
  try {
    const requestUri = await stage(asUrl, [selectionWithRetainedMinimum()]);
    const chosenSince = "2026-01-01T01:30:00+01:00";
    const { artifact, revision } = await finalizeJsonReview(asUrl, requestUri, {
      source_narrowing: { 0: { since: { top_artists: chosenSince } } },
    });
    assert.equal(Object.hasOwn(artifact, "requested_minimums"), false);
    assert.deepEqual([...(artifact.resolved_streams?.[0]?.required_fields ?? [])].sort(), ["id", "name"]);
    const technical = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}&technical=1`);
    const { document } = parseHTML(await technical.text());
    assert.equal(technical.status, 200);
    const text = document.body.textContent ?? "";
    assert.ok(text.includes("Minimum fields (top_artists)") && text.includes("Minimum from (top_artists)") && text.includes("Minimum before (top_artists)"));
    assert.ok(text.includes(RETAINED_MINIMUM.time_range.since) && text.includes(RETAINED_MINIMUM.time_range.until));
    const approved = await approveJson(asUrl, requestUri, revision);
    const grant = approved.grant as { streams?: (ReviewStream & { required_fields?: string[] })[] };
    const stream = grant.streams?.find(({ name }) => name === "top_artists");
    assert.ok(stream);
    assert.deepEqual([...stream.fields].sort(), ["genres", "id", "name"]); // Core 1260.
    assert.deepEqual([...(stream.required_fields ?? [])].sort(), ["id", "name"]); // Core 1192.
    assert.deepEqual(stream.time_constraint, { field: "source_updated_at", type: "date-time", since: chosenSince, until: "2026-07-01T00:00:00Z" });
    assert.equal(Object.hasOwn(stream, "minimum"), false);
  } finally {
    await closeServer(server);
  }
});

test("review freezes an equal or empty schema floor, not the requested minimum", async () => {
  const { asUrl, server } = await setup();
  try {
    for (const floor of [["id", "name"], []]) {
      if (floor.length === 0) {
        const manifest = sourceManifest();
        const [stream] = manifest.source_declaration.streams;
        assert.ok(stream);
        await registerConnector({ ...manifest, source_declaration: {
          ...manifest.source_declaration,
          declaration_version: "approval-artifact-empty-floor",
          streams: [{ ...stream, schema: { ...stream.schema, required: [] } }],
        } });
      }
      const detail = selection("Compare against the schema floor");
      const [requested] = detail.streams as Record<string, unknown>[];
      const uri = await stage(asUrl, [{ ...detail, streams: [{ ...requested, minimum: { fields: ["id", "name"] } }] }]);
      const { artifact, revision } = await finalizeJsonReview(asUrl, uri);
      const seen = artifact.resolved_streams?.[0]?.required_fields;
      assert.ok(seen);
      assert.deepEqual([...seen].sort(), floor);
      const { document } = parseHTML(await defaultPage(asUrl, uri));
      const pinned = document.querySelector("details[data-approval-final-facts]");
      assert.ok(pinned);
      assert.equal(pinned.hasAttribute("open"), false);
      assert.equal(pinned.querySelector("[data-approval-exact-floor]")?.textContent, `Always included fields: ${seen.length ? seen.join(", ") : "None"}`);
      assert.equal(document.querySelector("[data-approval-retention-promise]")?.textContent, "This app promises to delete its copy after 30 days. DataConnect cannot enforce this promise.");
      assert.equal(pinned.querySelector("[data-approval-purpose-code]")?.textContent, detail.purpose_code);
      const technical = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(uri)}&technical=1`);
      assert.equal(technical.status, 200);
      const technicalDoc = parseHTML(await technical.text()).document;
      const label = (Array.from(technicalDoc.querySelectorAll("dt")) as { nextElementSibling: { textContent: string } | null; textContent: string }[]).find(row => row.textContent === "Always included fields");
      assert.equal(label?.nextElementSibling?.textContent, seen.length ? seen.join(", ") : "None");
      const { grant } = await approveJson(asUrl, uri, revision) as { grant: { streams: ReviewStream[] } };
      assert.deepEqual(grant.streams[0]?.required_fields, seen);
    }
  } finally { await closeServer(server); }
});

test("a legacy reviewed stream does not show an unstated schema floor", () => {
  const legacy = { name: "legacy_notes", fields: ["id", "title"], instance_ids: ["instance-fixture"] };
  const { document } = parseHTML(renderReviewedScopeFacts(legacy, { escapeHtml }));
  assert.equal(document.querySelector("[data-approval-exact-floor]"), null);
  assert.equal(document.querySelector("[data-approval-exact-fields] bdi")?.textContent, "id, title");
  assert.equal(document.querySelector("[data-approval-exact-resources]"), null, "no record limit, so none is stated");
  const limited = parseHTML(renderReviewedScopeFacts({ ...legacy, resources: ["rec_1", "rec_2"] }, { escapeHtml }));
  assert.equal(limited.document.querySelector("[data-approval-exact-resources]")?.textContent, "Only these records: rec_1, rec_2");
});

test("owner reads the same declaration and required fields after restarting the same database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "approval-floor-"));
  const dbPath = join(dir, "approval.db");
  let server: TestServerHandle | undefined;
  try {
    const fixture = await setup(dbPath);
    server = fixture.server;
    const uri = await stage(fixture.asUrl, [selectionWithRetainedMinimum()]);
    const { artifact, revision } = await finalizeJsonReview(fixture.asUrl, uri);
    const { grant } = await approveJson(fixture.asUrl, uri, revision) as { grant: { grant_id: string } };
    const read = async (asUrl: string) => {
      const response = await fetch(`${asUrl}/_ref/grants/${grant.grant_id}/consent`);
      const body = await response.text();
      assert.equal(response.status, 200, body);
      return JSON.parse(body).evidence;
    };
    const before = await read(fixture.asUrl);
    assert.equal(before.review_digest, revision);
    assert.deepEqual(before.streams[0].required_fields, artifact.resolved_streams?.[0]?.required_fields);
    assert.deepEqual(before.declaration, { source_id: SOURCE_ID, ...artifact.source_declaration });
    await closeServer(server);
    server = undefined;
    closeDb();
    server = await startFixtureServer(dbPath);
    assert.deepEqual(await read(`http://localhost:${server.asPort}`), before);
  } finally {
    if (server) await closeServer(server);
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a proposed approval below a required minimum is access_denied and issues no grant", async () => {
  const { asUrl, server } = await setup();
  try {
    const grantCount = () => getDb().prepare("SELECT COUNT(*) AS count FROM grants WHERE client_id = ?")
      .get<{ count: number }>(CLIENT_ID)?.count;
    const before = grantCount();
    assert.equal(typeof before, "number");
    for (const proposed of [
      { fields: { top_artists: ["id", "name"] } },
      { since: { top_artists: "2026-01-01T00:30:00.000000001Z" } },
    ]) {
      const requestUri = await stage(asUrl, [selectionWithRetainedMinimum()]);
      const response = await fetch(`${asUrl}/consent/review`, {
        body: JSON.stringify({ request_uri: requestUri, subject_id: "owner_local", source_narrowing: { 0: proposed } }),
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "POST",
      });
      const denied = await response.json() as { error?: { code?: string }; approval_review_revision?: string };
      assert.equal(response.status, 403);
      assert.equal(denied.error?.code, "access_denied"); // Core 1266.
      assert.equal(denied.approval_review_revision, undefined);
    }
    assert.equal(grantCount(), before);
  } finally {
    await closeServer(server);
  }
});

test("PAR, owner review and issuance preserve an exact one-nanosecond range", async () => {
  const { asUrl, server } = await setup();
  const since = "2026-01-01T01:00:00.123456789+01:00";
  const until = "2026-01-01T00:00:00.123456790Z";
  const equivalentSince = "2026-01-01T00:00:00.1234567890Z";
  const detail = (time_range: { since: string; until: string }) => {
    const request = selection("Recommendations within the exact window");
    const [stream] = request.streams as Record<string, unknown>[];
    return { ...request, streams: [{ ...stream, time_range }] };
  };
  try {
    const requestUri = await stage(asUrl, [detail({ since, until })]);
    const { artifact, revision } = await finalizeJsonReview(asUrl, requestUri);
    const expected = { field: "source_updated_at", since, type: "date-time", until };
    assert.deepEqual(artifact.resolved_streams?.[0]?.time_constraint, expected);
    const technical = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}&technical=1`);
    const html = (await technical.text()).replace(/<\/?bdi>/gu, "");
    assert.equal(technical.status, 200, html);
    assert.ok(html.includes(since) && html.includes(until));
    const approved = await approveJson(asUrl, requestUri, revision);
    const grant = approved.grant as { streams?: ReviewStream[] };
    assert.deepEqual(grant.streams?.[0]?.time_constraint, expected);

    const ownerRequest = await stage(asUrl, [detail({ since, until })]);
    const ownerReview = await finalizeJsonReview(asUrl, ownerRequest, {
      source_narrowing: { 0: { since: { top_artists: equivalentSince } } },
    });
    assert.deepEqual(ownerReview.artifact.resolved_streams?.[0]?.time_constraint, { ...expected, since: equivalentSince });
    for (const reversed of [{ since: until, until: since }, { since, until: equivalentSince }]) {
      const refused = await fetch(`${asUrl}/oauth/par`, {
        body: JSON.stringify({ authorization_details: [detail(reversed)], client_id: CLIENT_ID }),
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(refused.status, 400, await refused.text());
    }
    for (const invalid of [until, "2026-01-01T00:00:00.123456788Z"]) {
      const invalidRequest = await stage(asUrl, [detail({ since, until })]);
      const refused = await fetch(`${asUrl}/consent/review`, {
        body: JSON.stringify({
          request_uri: invalidRequest, subject_id: "owner_local",
          source_narrowing: { 0: { since: { top_artists: invalid } } },
        }),
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(refused.status, 400, await refused.text());
    }
  } finally {
    await closeServer(server);
  }
});

for (const { ui_locales, name, label, language } of [
  { label: "Artistas", language: "es", name: "Música", ui_locales: "es-MX" },
  { label: "Artists", language: "en", name: "Music", ui_locales: "fr" },
]) {
  test(`the review shows and retains the declared text for ui_locales=${ui_locales}`, async () => {
    const { asUrl, server } = await setup();
    try {
      const manifest = sourceManifest();
      const [stream] = manifest.source_declaration.streams;
      await registerConnector({
        ...manifest,
        source_declaration: {
          ...manifest.source_declaration,
          declaration_version: "approval-artifact-declaration-v2",
          display: { default_language: "en", name: { en: "Music", es: "Música" } },
          streams: [{
            ...stream,
            consent_time_content_may_exceed: true,
            display: {
              fields: { source_updated_at: { meaning: { en: "When it changed", es: "Cuando cambió" } } },
              label: { en: "Artists", es: "Artistas" },
            },
          }],
        },
      });
      const pushed = await fetch(`${asUrl}/oauth/par`, {
        body: JSON.stringify({ authorization_details: [selection("Two languages")], client_id: CLIENT_ID, ui_locales }),
        headers: { "Accept": "application/json", "Accept-Language": "de", "Content-Type": "application/json" },
        method: "POST",
      });
      const { request_uri: requestUri } = (await pushed.json()) as { request_uri: string };
      const { artifact, revision } = await finalizeJsonReview(asUrl, requestUri);
      const meaning = language === "es" ? "Cuando cambió" : "When it changed";
      const shown = [
        { id: "display.name", language, value: name },
        { id: "streams[top_artists].display.label", language, value: label },
        { id: "streams[top_artists].display.fields[source_updated_at].meaning", language, value: meaning },
      ];
      assert.deepEqual((artifact as ReviewArtifact & { display_values?: unknown }).display_values, shown);
      const page = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`, { headers: { "Accept-Language": "de" } });
      const document = parseHTML(await page.text()).document;
      const sourceLabel = document.querySelector("[data-approval-declaration-label]");
      const streamLabel = document.querySelector('[data-approval-type="top_artists"] [data-approval-reviewed-type-name] bdi');
      assert.equal(sourceLabel?.textContent, name);
      assert.equal(sourceLabel?.getAttribute("lang"), language);
      assert.equal(streamLabel?.textContent, label);
      assert.equal(streamLabel?.getAttribute("lang"), language);
      const text = document.body.textContent ?? "";
      for (const sentence of [
        name,
        label,
        meaning,
        "Some of these records can contain data from outside these dates.",
        "The app can see when a record leaves these dates because its own date changed.",
      ]) {
        assert.ok(text.includes(sentence), `Missing on the page: ${sentence}`);
      }
      const grant = (await approveJson(asUrl, requestUri, revision)).grant as { grant_id: string };
      const retained = await fetch(`${asUrl}/_ref/grants/${grant.grant_id}/consent`);
      const evidence = await retained.text();
      assert.equal(retained.status, 200, evidence);
      assert.deepEqual(findMember(JSON.parse(evidence), "display_values"), shown);
      assert.equal(findMember(JSON.parse(evidence), "review_digest"), revision);
    } finally {
      await closeServer(server);
    }
  });
}

function findMember(value: unknown, member: string): unknown {
  if (value === null || typeof value !== "object") {
    return undefined;
  }
  if (Object.hasOwn(value, member)) {
    return (value as Record<string, unknown>)[member];
  }
  return Object.values(value).map((entry) => findMember(entry, member)).find((entry) => entry !== undefined);
}

test("retained batch consent follows the indexed child and legacy account identity", async () => {
  const { asUrl, server } = await setup();
  try {
    const store = createSqliteConnectorInstanceStore();
    const original = await store.get(INSTANCE_ID);
    assert.ok(original);
    const secondId = "cin_approval_evidence_second";
    await store.upsert({ ...original, connectorInstanceId: secondId, displayName: "Second account", sourceBindingKey: secondId });
    const second = selection("Second account approval");
    const secondStream = (second.streams as Array<Record<string, unknown>>)[0];
    assert.ok(secondStream);
    secondStream.instance_ids = [secondId];

    const uri = await stage(asUrl, [selection("First account approval"), second]);
    const { artifact, revision } = await finalizeJsonReview(asUrl, uri, { approved_source_indexes: [1, 0] });
    const approved = await approveJson(asUrl, uri, revision);
    assert.equal(findMember(artifact, "review_member_index"), undefined);
    assert.equal(findMember(approved, "review_member_index"), undefined);
    assert.equal(artifact.sources?.length, 2);
    for (const source of artifact.sources ?? []) {
      assert.deepEqual([...(source.resolved_streams[0]?.required_fields ?? [])].sort(), ["id", "name"]);
    }

    const packageGrant = approved.grant as { child_grants: Array<{ grant_id: string }> };
    const children = packageGrant.child_grants;
    assert.equal(children.length, 2);
    const members = getDb().prepare("SELECT source_json FROM grant_package_members WHERE grant_id = ?");
    const writeMember = getDb().prepare("UPDATE grant_package_members SET source_json = ? WHERE grant_id = ?");
    const readEvidence = async (id: string, accountId: string, purpose: string) => {
      const response = await fetch(`${asUrl}/_ref/grants/${id}/consent`);
      const text = await response.text();
      assert.equal(response.status, 200, text);
      const evidence = JSON.parse(text).evidence;
      assert.equal(evidence.review_digest, revision);
      assert.equal(evidence.recipient_terms.purpose_description, purpose);
      assert.deepEqual(evidence.streams[0].instance_ids, [accountId]);
      assert.equal(findMember(evidence, "review_member_index"), undefined);
    };

    for (const [position, child] of children.entries()) {
      const row = members.get<{ source_json: string }>(child.grant_id);
      assert.ok(row);
      const member = JSON.parse(row.source_json) as Record<string, unknown>;
      assert.equal(member.review_member_index, position);
      assert.equal(member.id, SOURCE_ID);
      const expected = member.connection_id === INSTANCE_ID
        ? [INSTANCE_ID, "First account approval"] as const
        : [secondId, "Second account approval"] as const;
      assert.equal(member.connection_id, expected[0]);
      await readEvidence(child.grant_id, expected[0], expected[1]);

      // A pre-index member is still attributable by its retained connection.
      const legacy = { ...member };
      delete legacy.review_member_index;
      writeMember.run(JSON.stringify(legacy), child.grant_id);
      await readEvidence(child.grant_id, expected[0], expected[1]);

      // The other member has the same source id but a different account.
      writeMember.run(JSON.stringify({ ...member, review_member_index: 1 - position }), child.grant_id);
      const invalid = await fetch(`${asUrl}/_ref/grants/${child.grant_id}/consent`);
      assert.equal(invalid.status, 404);
      assert.match(await invalid.text(), /consent_review_not_found/);
      writeMember.run(row.source_json, child.grant_id);
    }
  } finally {
    await closeServer(server);
  }
});

test("the technical details of a final approval keep the app's own words apart from what the server enforces", async () => {
  const { asUrl, server } = await setup();
  try {
    const requestUri = await stage(asUrl, [selection("Recommendations")]);
    await finalizeJsonReview(asUrl, requestUri);
    const response = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}&technical=1`);
    const { document } = parseHTML(await response.text());
    const author = (label: string) =>
      [...document.querySelectorAll("[data-authorship]")]
        .filter((block) => [...block.querySelectorAll("dt")].some((term) => term.textContent?.trim() === label))
        .map((block) => block.getAttribute("data-authorship"));
    for (const label of ["Display name", "Client URI"]) assert.deepEqual(author(label), ["client"], label);
    // Structured declarations are neither a server fact nor a free claim (Core "Semantic classes").
    for (const label of ["Purpose code", "Retention duration"]) assert.deepEqual(author(label), ["policy"], label);
    for (const label of ["Client ID", "Subject ID", "Access mode"]) assert.deepEqual(author(label), ["protocol"], label);
  } finally { await closeServer(server); }
});
