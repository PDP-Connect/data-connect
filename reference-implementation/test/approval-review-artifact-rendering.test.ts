// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { parseHTML } from "linkedom";
import { fileURLToPath } from "node:url";

import { parsePendingConsentRequestUri, registerConnector, seedPreRegisteredClients } from "../server/auth.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { createConnectorInstallService } from "../server/connector-install/index.ts";
import { installedConnectorManifestRegistration } from "../server/connector-install/manifest-registration.ts";
import { closeDb, getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { buildHostedMcpHeldDataDisclosure } from "../server/routes/as-consent-ui-helpers.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLIENT_ID = "approval_artifact_rendering_client";
const INSTANCE_ID = "cin_approval_artifact_spotify";
const SOURCE_ID = "https://sources.example.test/approval-artifact/spotify";

interface ApprovalTuple {
  clientId: string;
  clientName: string;
  connectorId: string;
  displayName: string;
  fields: string[];
  instanceId: string;
  purpose: string;
  resource: string;
  sourceId: string;
  stream: string;
  streamLabel: string;
}

const TUPLE_A: ApprovalTuple = {
  clientId: CLIENT_ID,
  clientName: "Frozen approval client",
  connectorId: "https://registry.pdpp.dev/connectors/spotify",
  displayName: "Approval artifact Spotify",
  fields: ["id", "name", "genres"],
  instanceId: INSTANCE_ID,
  purpose: "TUPLE A PURPOSE artists",
  resource: "artist-frozen-42",
  sourceId: SOURCE_ID,
  stream: "top_artists",
  streamLabel: "Reviewed artists",
};
const TUPLE_B: ApprovalTuple = {
  clientId: "approval_artifact_rendering_b_client",
  clientName: "Second approval client B",
  connectorId: "https://registry.pdpp.dev/connectors/b-spotify",
  displayName: "Approval artifact Spotify B",
  fields: ["id", "name", "album_name"],
  instanceId: "cin_approval_artifact_b_spotify",
  purpose: "TUPLE B PURPOSE tracks",
  resource: "track-frozen-99",
  sourceId: "https://sources.example.test/approval-artifact-b/spotify",
  stream: "saved_tracks",
  streamLabel: "Reviewed tracks B",
};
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

function sourceManifest(tuple: ApprovalTuple = TUPLE_A) {
  const manifest = loadSpotifyManifest();
  const topArtists = (manifest.streams as Array<Record<string, unknown> & { name: string; description?: string; schema: { properties: Record<string, unknown>; required: string[] }; selection: { fields: boolean } }>).find((stream) => stream.name === tuple.stream);
  assert.ok(topArtists);
  const {
    coverage_strategy: _coverageStrategy,
    freshness_strategy: _freshnessStrategy,
    incremental: _incremental,
    query,
    ...declarationStream
  } = topArtists;
  delete (declarationStream as Record<string, unknown>).relationships;
  // Each synthetic declaration contains one stream; don't carry expansions into an omitted stream.
  const { ...localQuery } = (query ?? {}) as Record<string, unknown>;
  delete localQuery.expand;
  const connectorKey = canonicalConnectorKey(tuple.connectorId);
  assert.ok(connectorKey);
  return {
    ...manifest,
    connector_id: tuple.connectorId,
    connector_key: connectorKey,
    source_declaration: {
      declaration_version: "approval-artifact-declaration-v1",
      display: { name: tuple.displayName },
      protocol_version: "0.1.0",
      publisher: { id: "https://publishers.example.test/approval-artifact" },
      source: { id: tuple.sourceId, kind: "connector" },
      streams: [{
        ...declarationStream,
        ...(Object.keys(localQuery).length > 0 ? { query: localQuery } : {}),
        display: { label: tuple.streamLabel },
      }],
    },
  };
}

async function setup(tuples: ApprovalTuple[] = [TUPLE_A]): Promise<{ asUrl: string; server: TestServerHandle }> {
  // The consent page names a source that is not registered under its declared ID by
  // asking the signed registry catalog. An empty offline catalog keeps the test off the
  // network: the real client retries for about a minute per page when it is unreachable.
  const connectorInstallService = createConnectorInstallService({
    ...installedConnectorManifestRegistration,
    catalogLoader: async () => [],
  });
  const server = (await startServer({ asPort: 0, connectorInstallService, dbPath: ":memory:", quiet: true, rsPort: 0 })) as TestServerHandle;
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    for (const tuple of tuples) {
      const manifest = sourceManifest(tuple);
      const registered = await fetch(`${asUrl}/connectors`, {
        body: JSON.stringify(manifest),
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(registered.status, 201, await registered.text());
      await registerConnector(manifest);
    }
    await seedPreRegisteredClients(tuples.map((tuple) => ({
      client_id: tuple.clientId,
      client_name: tuple.clientName,
      client_uri: tuple === TUPLE_A ? "https://client.example.test/frozen" : `https://client.example.test/${tuple.clientId}`,
      registration_mode: "pre_registered_public",
    })));
    const now = new Date().toISOString();
    for (const tuple of tuples) {
      const connectorId = canonicalConnectorKey(tuple.connectorId) ?? tuple.connectorId;
      await createSqliteConnectorInstanceStore().upsert({
        connectorId,
        connectorInstanceId: tuple.instanceId,
        createdAt: now,
        displayName: tuple === TUPLE_A ? "Frozen approval account" : `Frozen approval account ${tuple.instanceId}`,
        ownerSubjectId: "owner_local",
        sourceBinding: { fixture: tuple.instanceId },
        sourceBindingKey: tuple.instanceId,
        sourceKind: "account",
        status: "active",
        updatedAt: now,
      });
    }
    return { asUrl, server };
  } catch (error) {
    await closeServer(server);
    throw error;
  }
}

async function stage(asUrl: string, details: Record<string, unknown>[], clientId: string = CLIENT_ID): Promise<string> {
  const response = await fetch(`${asUrl}/oauth/par`, {
    body: JSON.stringify({ authorization_details: details, client_id: clientId }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  const body = JSON.parse(text) as { request_uri?: string };
  assert.ok(body.request_uri);
  return body.request_uri;
}

function selection(purposeDescription: string, claims?: { commitments: string[] }, tuple: ApprovalTuple = TUPLE_A): Record<string, unknown> {
  return {
    access_mode: "continuous",
    ...(claims ? { client_claims: claims } : {}),
    purpose_code: "https://pdpp.dev/purpose/personalization",
    purpose_description: purposeDescription,
    retention: { max_duration: "P30D", on_expiry: "delete" },
    source: { id: tuple.sourceId, kind: "connector" },
    streams: [
      {
        fields: tuple.fields,
        instance_ids: [tuple.instanceId],
        name: tuple.stream,
        resources: [tuple.resource],
        time_range: { since: "2026-01-01T00:00:00Z", until: "2026-07-01T00:00:00Z" },
      },
    ],
    type: "https://pdpp.dev/data-access",
  };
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

function nativeDisclosures(html: string, stageName: string): void {
  const { document } = parseHTML(html);
  const disclosures = [...document.querySelectorAll("details")];
  assert.ok(disclosures.length > 0, `${stageName}: actual page has native disclosures`);
  for (const disclosure of disclosures) {
    const control = disclosure.firstElementChild;
    assert.equal(control?.localName, "summary", stageName);
    assert.ok(control?.textContent?.trim(), stageName);
    assert.equal(control?.hasAttribute("hidden"), false, stageName);
    assert.notEqual(control?.getAttribute("aria-hidden"), "true", stageName);
    assert.notEqual(control?.getAttribute("tabindex"), "-1", stageName);
    assert.equal(disclosure.querySelectorAll("script").length, 0, stageName);
    for (const element of [disclosure, ...disclosure.querySelectorAll("*")]) {
      for (const name of (element as unknown as { getAttributeNames(): string[] }).getAttributeNames()) {
        assert.ok(!/^on/i.test(name), `${stageName}: ${name} handler in disclosure`);
      }
    }
    assert.ok([...disclosure.children].slice(1).some((child) => child.textContent?.trim()), stageName);
  }
}

test("a staged batch keeps the reviewed request, client and sources, and refuses another request's review", async () => {
  const { asUrl, server } = await setup();
  try {
    const requestUri = await stage(asUrl, [selection("FIRST REQUEST SOURCE"), selection("SELECTED REQUEST SOURCE")]);
    const otherUri = await stage(asUrl, [selection("OTHER REQUEST FIRST"), selection("OTHER REQUEST SECOND")]);
    const first = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`);
    assert.equal(first.status, 200);
    nativeDisclosures(await first.text(), "initial hosted consent");
    const response = await fetch(`${asUrl}/consent/review`, {
      body: JSON.stringify({ approved_source_indexes: [1], request_uri: requestUri, subject_id: "owner_local" }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(response.status, 200);
    const reviewed = await response.json() as { request_uri: string; approval_review_revision: string; approval_review: ReviewArtifact };
    assert.equal(reviewed.request_uri, requestUri);
    assert.equal(reviewed.approval_review.client.client_id, CLIENT_ID);
    assert.deepEqual(reviewed.approval_review.approved_source_indexes, [1]);
    assert.deepEqual(reviewed.approval_review.sources?.map(({ source, purpose_description }) => [source.id, purpose_description]), [
      [SOURCE_ID, "SELECTED REQUEST SOURCE"],
    ]);
    assert.equal(reviewed.approval_review.subject.id, "owner_local");
    assert.deepEqual(
      reviewed.approval_review.sources?.map(({ index, resolved_streams, source }) => [
        index,
        source.id,
        source.kind,
        resolved_streams.map((stream) => [stream.name, stream.instance_ids, stream.fields]),
      ]),
      [[1, SOURCE_ID, "connector", [["top_artists", [INSTANCE_ID], ["id", "name", "genres"]]]]]
    );
    const consent = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(reviewed.request_uri)}`);
    assert.equal(consent.status, 200);
    const html = await consent.text();
    nativeDisclosures(html, "final hosted consent");
    const { document } = parseHTML(html);
    const final = document.querySelector('form[action="/consent/approve"]');
    assert.ok(final);
    assert.equal(final.querySelector('input[name="request_uri"]')?.getAttribute("value"), requestUri);
    assert.equal(final.querySelector('input[name="approval_review_revision"]')?.getAttribute("value"), reviewed.approval_review_revision);
    assert.deepEqual([...document.querySelectorAll(".hosted-ui-consent-kinds [data-approval-source]")].map((row) => row.getAttribute("data-approval-source")), ["1"]);
    assert.match(html, /SELECTED REQUEST SOURCE/);
    assert.doesNotMatch(html, /FIRST REQUEST SOURCE|OTHER REQUEST FIRST|OTHER REQUEST SECOND/);

    await finalizeJsonReview(asUrl, otherUri, { approved_source_indexes: [0] });
    const mismatch = await fetch(`${asUrl}/consent/approve`, {
      body: JSON.stringify({ approval_review_revision: reviewed.approval_review_revision, confirm_reviewed_decision: "1", request_uri: otherUri }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(mismatch.status, 400, await mismatch.text());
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
      assert.match(html, /From Jan\u00a01,\u00a02026 through Jul\u00a01,\u00a02026/);
      assert.match(html, /Reviewed artists[\s\S]*Only 1 specific record/);
      assert.doesNotMatch(html, /artist-frozen-42/);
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
      assert.doesNotMatch(html, /Each record also shows its ID/);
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
      const detail = { ...selection("All today"), streams: [{ name: "*", instance_ids: [INSTANCE_ID] }] };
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
      assert.equal((batch ? reviewed.artifact.sources?.[0]?.resolved_streams : reviewed.artifact.resolved_streams)?.length, 1);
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
          const response = await fetch(`${asUrl}/consent/review`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ request_uri: uri, subject_id: "owner_local", ...(batch ? { approved_source_indexes: [0] } : {}), source_narrowing: { 0: { streams: ["more_artists"] } } }),
          });
          const text = await response.text();
          const optional = kind !== "required" && kind !== "wildcard-required" && kind !== "default";
          assert.equal(response.status, optional ? 200 : 400, text);
          if (!optional) assert.match(text, /required streams|requires the kinds of records you left out/);
        } finally { await closeServer(server); }
      });
    }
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
    const response = await fetch(`${asUrl}/oauth/par`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_id: CLIENT_ID, authorization_details: [subset] }) });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /does not support the requested field selection/);
  } finally { await closeServer(server); }
});

test("request fields must be declared own properties rather than inherited names", async () => {
  const { asUrl, server } = await setup();
  try {
    for (const fields of [["toString"], ["constructor"], ["__proto__"], ["*", "id"]]) {
      const detail = selection("Recommendations");
      (detail.streams as Array<Record<string, unknown>>)[0]!.fields = fields;
      const response = await fetch(`${asUrl}/oauth/par`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_id: CLIENT_ID, authorization_details: [detail] }) });
      assert.equal(response.status, 400, JSON.stringify(fields));
      const body = await response.json() as { error: { code: string } };
      assert.equal(body.error.code, "invalid_authorization_details");
    }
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

  test(`${batch ? "batch" : "single"} accept refuses dropping a named type with unspecified necessity`, async () => {
    const { asUrl, server } = await setup();
    try {
      const manifest = sourceManifest();
      manifest.source_declaration.streams.push({ ...manifest.source_declaration.streams[0]!, name: "more_artists" });
      await registerConnector(manifest);
      const detail = selection("Recommendations");
      const first = (detail.streams as Array<Record<string, unknown>>)[0]!;
      detail.streams = [first, { ...first, name: "more_artists", necessity: "optional" }];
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

test("two pending requests differing in client, source and stream each name only their own tuple", async () => {
  const { asUrl, server } = await setup([TUPLE_A, TUPLE_B]);
  try {
    const cases = [
      { tuple: TUPLE_A, other: TUPLE_B, uri: await stage(asUrl, [selection(TUPLE_A.purpose, undefined, TUPLE_A)], TUPLE_A.clientId) },
      { tuple: TUPLE_B, other: TUPLE_A, uri: await stage(asUrl, [selection(TUPLE_B.purpose, undefined, TUPLE_B)], TUPLE_B.clientId) },
    ];
    for (const { tuple, other, uri } of cases) {
      const initial = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(uri)}`);
      const initialHtml = (await initial.text()).replace(/<\/?bdi>/gu, "");
      assert.equal(initial.status, 200, initialHtml);
      assert.ok(initialHtml.includes(tuple.sourceId), `initial page names its own source ${tuple.sourceId}`);
      assert.ok(!initialHtml.includes(other.sourceId), `initial page must not name other source ${other.sourceId}`);
      assert.ok(!initialHtml.includes(other.purpose), "initial page must not name other purpose");

      const { artifact } = await finalizeJsonReview(asUrl, uri);
      assert.equal(artifact.client.client_id, tuple.clientId);
      assert.equal(artifact.source?.id, tuple.sourceId);
      assert.equal(artifact.source?.kind, "connector");
      assert.equal(artifact.purpose_description, tuple.purpose);
      assert.deepEqual(artifact.resolved_streams?.map((stream) => [stream.name, stream.instance_ids, stream.fields, stream.resources]), [
        [tuple.stream, [tuple.instanceId], tuple.fields, [tuple.resource]],
      ]);

      const final = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(uri)}&technical=1`);
      const html = (await final.text()).replace(/<\/?bdi>/gu, "");
      assert.equal(final.status, 200, html);
      for (const fact of [tuple.clientId, tuple.sourceId, tuple.stream, tuple.instanceId, tuple.purpose, tuple.resource, ...tuple.fields]) {
        assert.ok(html.includes(fact), `final consent names own ${fact}`);
      }
      for (const fact of [other.clientId, other.sourceId, other.stream, other.instanceId, other.purpose, other.resource]) {
        assert.ok(!html.includes(fact), `final consent must not name other ${fact}`);
      }
      // Distinctive field only (id/name are shared by both tuples).
      const distinctive = tuple.fields.find((field) => !other.fields.includes(field));
      const otherDistinctive = other.fields.find((field) => !tuple.fields.includes(field));
      assert.ok(distinctive && html.includes(distinctive));
      assert.ok(otherDistinctive && !html.includes(otherDistinctive), `final consent must not name other field ${otherDistinctive}`);
    }
  } finally {
    await closeServer(server);
  }
});

test("submitting a superseded review revision is refused exactly, current revision approves only its request", async () => {
  const { asUrl, server } = await setup([TUPLE_A, TUPLE_B]);
  try {
    // A single-source review is frozen once finalized (re-review returns the
    // same revision, as the drift tests above pin), so a revision is only
    // superseded when the owner makes a new final choice. Stage A as a batch
    // of two A selections and supersede by approving the other index on
    // re-review; B stays a separate pending single request.
    const uriA = await stage(asUrl, [
      selection(TUPLE_A.purpose, undefined, TUPLE_A),
      selection("TUPLE A PURPOSE REVISED", undefined, TUPLE_A),
    ], TUPLE_A.clientId);
    const uriB = await stage(asUrl, [selection(TUPLE_B.purpose, undefined, TUPLE_B)], TUPLE_B.clientId);
    const first = await finalizeJsonReview(asUrl, uriA, { approved_source_indexes: [0] });
    await finalizeJsonReview(asUrl, uriB);
    // as-consent.ts -> executeAsConsentDecision -> consentStore.approveGrant
    // -> requireMatchingApprovalReview throws
    // bindingError("invalid_request", "Pending consent review is stale"),
    // surfaced by pdppError as 400 {error:{code,message,type,request_id}}.
    const current = await finalizeJsonReview(asUrl, uriA, { approved_source_indexes: [1] });
    assert.notEqual(current.revision, first.revision);

    const grantsBefore = getDb().prepare("SELECT COUNT(*) AS count FROM grants").get<{ count: number }>()!.count;
    const stale = await fetch(`${asUrl}/consent/approve`, {
      body: JSON.stringify({ approval_review_revision: first.revision, confirm_reviewed_decision: "1", request_uri: uriA }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    });
    const staleText = await stale.text();
    assert.equal(stale.status, 400, staleText);
    const staleBody = JSON.parse(staleText) as { error: Record<string, unknown> };
    assert.deepEqual(Object.keys(staleBody), ["error"]);
    assert.deepEqual(Object.keys(staleBody.error).sort(), ["code", "message", "request_id", "type"]);
    assert.equal(staleBody.error.code, "invalid_request");
    assert.equal(staleBody.error.message, "Pending consent review is stale");
    assert.equal(staleBody.error.type, "invalid_request_error");
    assert.equal(typeof staleBody.error.request_id, "string");
    assert.equal(getDb().prepare("SELECT COUNT(*) AS count FROM grants").get<{ count: number }>()!.count, grantsBefore, "stale revision creates no grant");

    const approved = await approveJson(asUrl, uriA, current.revision);
    const grant = approved.grant as Record<string, unknown>;
    assert.ok(grant);
    // Batch approval returns a package; its one child grant is checked
    // against the persisted rows below (client/source, no B grant).
    assert.equal((grant.child_grants as unknown[]).length, 1);
    const rows = getDb().prepare("SELECT grant_json FROM grants").all<{ grant_json: string }>();
    assert.equal(rows.length, grantsBefore + 1, "exactly one grant, for request A");
    // Positively pin the persisted grant to tuple A's revised selection:
    // granting the superseded index-0 selection would still be one row and
    // still "not B", so only this assertion catches it.
    const revised = rows
      .map((row) => JSON.parse(row.grant_json) as Record<string, unknown>)
      .filter((persisted) => persisted.purpose_description === "TUPLE A PURPOSE REVISED");
    assert.equal(revised.length, 1, "exactly one persisted grant for the revised selection");
    assert.equal((revised[0]!.client as Record<string, unknown>).client_id, TUPLE_A.clientId);
    assert.equal((revised[0]!.source as Record<string, unknown>).id, TUPLE_A.sourceId);
    for (const row of rows) {
      const persisted = JSON.parse(row.grant_json) as Record<string, unknown>;
      assert.notEqual((persisted.client as Record<string, unknown>).client_id, TUPLE_B.clientId, "no grant for the other request");
      assert.notEqual((persisted.source as Record<string, unknown>).id, TUPLE_B.sourceId, "no grant for the other source");
    }
    const pendingB = getDb().prepare("SELECT status FROM pending_consents WHERE device_code = ?").get<{ status: string }>(parsePendingConsentRequestUri(uriB));
    assert.equal(pendingB?.status, "pending", "other request remains pending, unapproved");
  } finally {
    await closeServer(server);
  }
});
