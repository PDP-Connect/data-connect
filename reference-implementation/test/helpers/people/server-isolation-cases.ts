// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { emitSpineEvent } from "../../../lib/spine.ts";
import {
  createCimdDocument,
  createHostedMcpGrantPackage,
  getPendingConsent,
  getPendingConsentRowByApprovalId,
  getPersonalOwnerDeviceAuthorization,
  initiateGrant,
  issueOwnerToken,
} from "../../../server/auth.ts";
import {
  createRequestConnectorInstanceStore,
  createRequestManualUploadArtifactStore,
  createRequestRecordRejectionStore,
} from "../../../server/request-store-factories.ts";
import { readRequestedDeletionNotices } from "../../../server/stores/requested-deletion-store.ts";
import { createPeopleStore, sqlAll } from "../../../server/stores/people-store.ts";
import { getDefaultConnectorObservationStore } from "../../../server/stores/connector-observation-store.ts";
import { createConsentChallengeStore } from "../../../server/stores/consent-challenge-store.ts";
import { createOwnerShowOnTodayStore } from "../../../server/stores/owner-show-on-today-store.ts";
import { createSchedulerStore } from "../../../server/stores/scheduler-store.ts";
import { type ActorRequest, type ActorResponse, actAs, credentialActor, personActor, sendActorRequest } from "./actors.ts";
import { type ConnectionFileUploadFixture, isConnectionFileUploadRoute, seedConnectionFileUpload, withUploadTestKey } from "./connection-file-upload.ts";
import { proveGroupControl } from "./group-proofs/index.ts";
import { containsTarget, normalizeReply, sameRefusal, unknownTarget } from "./server-isolation.ts";
import {
  gmailManifest,
  OWNER_PASSWORD,
  SEED_SHAPE,
  type PeopleWorld,
  type Person,
  type PersonId,
  seedScheduledOwnerWaits,
  SIGN_IN_NAMES,
  signInAs,
} from "./world.ts";
import { scopeFor } from "../scope-for.ts";

const DATASET_COUNT_PATHS = new Map<string, readonly string[]>([
  ["AS GET /_ref/dataset/summary", ["record_count"]],
  ["AS POST /_ref/dataset/size/rebuild", ["projection", "record_count"]],
  ["AS POST /_ref/dataset/size/reconcile", ["projection", "record_count"]],
  ["AS POST /_ref/dataset/summary/rebuild", ["record_count"]],
  ["AS POST /_ref/dataset/summary/reconcile", ["summary", "record_count"]],
]);

function datasetRecordCount(key: string, status: number, body: unknown): number | null {
  const fields = DATASET_COUNT_PATHS.get(key);
  if (!fields || status !== 200) {
    return null;
  }
  const value = fields.reduce((object, field) => (object as Record<string, unknown> | null)?.[field], body);
  assert.equal(typeof value, "number", `${key}: expected a dataset record count`);
  return value as number;
}

export function datasetControl(key: string, save: (count: number | null) => void) {
  if (!DATASET_COUNT_PATHS.has(key)) {
    return;
  }
  const [, method, template] = key.split(" ") as [string, string, string];
  return async (asUrl: string, a: Person) => {
    const selected = request(template, method, a, {}, false);
    const response = await sendActorRequest(asUrl, selected.path, { Cookie: a.sessionCookie }, selected.init);
    save(datasetRecordCount(key, response.status, response.body));
  };
}

export const RS_REASON =
  "resource server needs a bearer; a person reaches it only through the console forwarder (lane 1)";
const SESSION_ENDING = /^\/owner\/(logout|sessions\/revoke-)/;
const CREDENTIAL_REFUSAL = /[Bb]earer|[Cc]redential|[Tt]oken|[Ss]ession/;
export type IsolationStatus = "green" | "red" | "unproven" | "not-reachable";
export interface IsolationRow {
  readonly family: string;
  readonly key: string;
  readonly leak?: "content" | "existence";
  readonly reason: string;
  readonly result: IsolationStatus;
  /** Own, foreign, and (for a person-specific selector only) unknown, requested with A's session. */
  readonly statuses?: readonly number[];
}

/** A family owns fixture selection, not a copy of the manifest's route list. */
const FAMILIES = [
  "/_ref/access-endings",
  "/_ref/access-history-durability",
  "/_ref/app-access",
  "/_ref/app-history",
  "/_ref/cimd-client-documents",
  "/_ref/clients",
  "/_ref/approvals",
  "/_ref/connections",
  "/_ref/connector-instances",
  "/_ref/connector-manifests",
  "/_ref/connectors",
  "/_ref/dataset",
  "/_ref/device-exporters",
  "/_ref/event-subscriptions",
  "/_ref/explore",
  "/_ref/grant-packages",
  "/_ref/grants",
  "/_ref/inbox",
  "/_ref/manual-upload",
  "/_ref/owner-live",
  "/_ref/provider-app-config",
  "/_ref/provider-auth",
  "/_ref/records",
  "/_ref/run-interaction-streams",
  "/_ref/runs",
  "/_ref/schedules",
  "/_ref/search",
  "/_ref/sync-history",
  "/_ref/traces",
  "/_ref/web-push",
  "/_ref/collection-profile",
  "/_ref/deployment",
  "/_ref/server-address",
  "/_ref/source-declaration",
  "/_ref/fleet-health",
  "/_ref/dev",
  "/oauth",
  "/owner",
  "/consent",
  "/device",
  "/neko",
  "/connectors",
  "/grants",
  "/admin/runs",
  "/agent-connect",
  "/introspect",
  "/setup",
  "/.well-known",
  "/__pdpp",
] as const;

export function routeFamily(key: string): string {
  const [listener, , path] = key.split(" ");
  if (listener === "RS") {
    return "RS";
  }
  if (path === "/") {
    return "AS /";
  }
  const family = FAMILIES.find(
    (prefix) => path === prefix || path?.startsWith(`${prefix}/`) || path?.startsWith(`${prefix}.`)
  );
  assert.ok(family, `${key}: add a route family and its fixture strategy`);
  return `AS ${family}`;
}

interface Targets {
  readonly ids: Record<string, string>;
  readonly needles: readonly string[];
  readonly fileUpload?: ConnectionFileUploadFixture;
}

function stringField(value: unknown, key: string): string {
  const field = (value as Record<string, unknown> | null)?.[key];
  assert.equal(typeof field, "string", `fixture needs ${key}: ${JSON.stringify(value)}`);
  return field as string;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Independent fixture recipes stay beside the route-family dispatch; splitting them by a score obscures which real target each family receives.
async function targets(world: PeopleWorld, personId: PersonId, template: string, method: string): Promise<Targets> {
  if (isConnectionFileUploadRoute(template)) {
    const fileUpload = await seedConnectionFileUpload(world, personId, template, method);
    return { ids: { connectionId: fileUpload.connectionId, uploadId: fileUpload.uploadId }, needles: fileUpload.needles, fileUpload };
  }
  const p = world.people[personId];
  const client = actAs(world, personActor(world, personId));
  const ids: Record<string, string> = {
    appClientId: p.app.clientId,
    connectionId: p.connectionId,
    connectorId: p.connectorId,
    connectorInstanceId: p.connectionId,
    deviceId: p.collector.deviceId,
    grantId: p.app.grantId,
    key: "people_unknown_public_logo",
    recordKey: p.recordKey,
    runId: p.runs.finished,
    sourceInstanceId: p.collector.sourceInstanceId,
    stream: "messages",
    subscription_id: p.webhook.subscriptionId,
  };
  if (template.endsWith("/requested-deletions")) {
    const at = SEED_SHAPE[personId].at;
    await sqlAll(
      `INSERT INTO connector_requested_deletions
        (connector_instance_id, stream, record_key, state, emitted_at, asked_at, decided_at)
       VALUES (?, 'messages', ?, 'held', ?, ?, ?) RETURNING record_key`,
      [p.connectionId, p.recordKey, at, at, at]
    );
    const questions = await readRequestedDeletionNotices(scopeFor(p.subject), [p.connectionId]);
    const decisionId = questions.get(p.connectionId)?.decision_id;
    assert.ok(decisionId);
    ids.decisionId = decisionId;
  }
  const needles = [
    p.subject,
    p.connectionId,
    p.collector.connectorInstanceId,
    p.collector.deviceId,
    p.collector.sourceInstanceId,
    p.app.grantId,
    p.webhook.subscriptionId,
    p.pushEndpoint,
    p.recordKey,
    p.runs.running,
    p.runs.finished,
    `private to ${personId.toLowerCase()}`,
  ];
  if (template === "/v1/event-subscriptions" && method === "GET") {
    const bearer = actAs(world, credentialActor(personId, p.subject, "owner_token"));
    const created = await bearer.rs("/v1/event-subscriptions", {
      body: { callback_url: `https://hooks.example.invalid/${encodeURIComponent(p.subject)}` },
      method: "POST",
    });
    assert.equal(created.status, 201, "seed this person's event subscription for the list control");
    needles.push(stringField(created.body as Record<string, unknown>, "subscription_id"));
  }
  if (template === "/v1/event-subscriptions" && method === "POST" && personId === "A") {
    const bearer = actAs(world, credentialActor(personId, p.subject, "owner_token"));
    const created = await bearer.rs("/v1/event-subscriptions", {
      body: { callback_url: "https://hooks.example.invalid/owner_a_seed" },
      method: "POST",
    });
    assert.equal(created.status, 201, "seed the other person's private subscription response");
    const body = created.body as Record<string, unknown>;
    needles.push(stringField(body, "subscription_id"), stringField(body, "secret"));
  }
  if (template === "/v1/owner/connections/intents" && method === "POST" && personId === "A") {
    const bearer = actAs(world, credentialActor(personId, p.subject, "owner_token"));
    const created = await bearer.rs("/v1/owner/connections/intents", {
      body: { connector_id: p.connectorId },
      method: "POST",
    });
    assert.equal(created.status, 201, "seed the other person's connection intent control");
    const nextStep = (created.body as { next_step?: Record<string, unknown> }).next_step;
    if (typeof nextStep?.enrollment_code === "string") needles.push(nextStep.enrollment_code);
  }
  if (template === "/v1/owner/show-on-today" && method === "GET") {
    await createOwnerShowOnTodayStore().set(scopeFor(p.subject), p.connectionId, "messages", false);
  }
  if (template === "/v1/owner/connectors/:connectorId/resume") {
    const bearer = actAs(world, credentialActor(personId, p.subject, "owner_token"));
    const paused = await bearer.rs(`/v1/owner/connectors/${encodeURIComponent(p.connectorId)}/pause`, { method: "POST" });
    assert.equal(paused.status, 200, "resume control must start with this person's connection paused");
  }
  if (template === "/v1/owner/connectors/:connectorId/schedule/resume" && personId === "B") {
    await createSchedulerStore().setScheduleEnabled(p.connectionId, false, new Date().toISOString());
  }
  if (template.startsWith("/_ref/app-history")) {
    const historyFixtureKey = template.replace(/[^A-Za-z0-9]/g, "_");
    await emitSpineEvent({
      actor_type: "client",
      client_id: p.app.clientId,
      data: {
        query_shape: "search",
        record_count: 1,
        records_sample: [{ connection_id: p.connectionId, record_id: `history-record-${personId}`, stream: "messages" }],
        requested_connection_id: p.connectionId,
      },
      event_id: `people-isolation-app-history-${historyFixtureKey}-${personId}`,
      event_type: "disclosure.served",
      grant_id: p.app.grantId,
      occurred_at: "2026-12-03T00:00:00.000Z",
      source_id: p.connectionId,
      source_kind: "connector",
      subject_id: p.subject,
      stream_id: "messages",
      trace_id: `people-isolation-app-history-trace-${historyFixtureKey}-${personId}`,
    });
  }
  if (template === "/_ref/sync-history/scheduled-waits") {
    await seedScheduledOwnerWaits(p);
  }
  if (template === "/device" || template.startsWith("/device/")) {
    const pending = await client.as("/oauth/device_authorization", {
      body: { client_id: "pdpp_cli", login_hint: SIGN_IN_NAMES[personId] },
      method: "POST",
    });
    assert.equal(pending.status, 200, "create a device authorization for the caller's sign-in name");
    ids.userCode = stringField(pending.body as Record<string, unknown>, "user_code");
  }
  if (template === "/owner/sessions" || template.includes("/owner/sessions/:") || template.includes("/owner/bearers/:")) {
    const reply = await client.as("/owner/sessions");
    assert.equal(reply.status, 200);
    const listing = reply.body as { sessions: { id: string; current: boolean }[]; bearers: { id: string }[] };
    const selected = template.includes("/bearers/") ? listing.bearers[0] : listing.sessions.find(({ current }) => current);
    assert.ok(selected, "person has a real sign-in or bearer");
    ids.publicId = selected.id;
  }
  if (template.includes("approvals") || template === "/consent/deny") {
    // A request naming a connection joins its owner's waiting list only once the owner reviews it from the link.
    const claimed = await getPendingConsent(p.pendingConsent.deviceCode, { finalizeReview: true, subjectId: p.subject });
    assert.ok(claimed, "the owner reviews their pending request so it is in their waiting list");
    const listing = await client.as("/_ref/approvals");
    assert.equal(listing.status, 200);
    const { data } = listing.body as { data: Record<string, unknown>[] };
    const row = data.find((item) => JSON.stringify(item).includes(p.connectionId));
    assert.ok(row, "pending consent has a real approval");
    ids.approvalId = stringField(row, "approval_id");
  }
  if (template === "/consent" || template.startsWith("/consent/")) {
    needles.push(p.pendingConsent.requestUri, p.pendingConsent.userCode);
    if (template === "/consent/approve") {
      const review = await getPendingConsent(p.pendingConsent.deviceCode, { finalizeReview: true, subjectId: p.subject });
      assert.ok(review, "approval fixture needs a finalized review");
      ids.approvalReviewRevision = stringField(review, "reviewRevision");
    }
  }
  if (template === "/_ref/connections/:connectorInstanceId/resume") {
    const reply = await client.as(`/_ref/connections/${encodeURIComponent(p.connectionId)}/pause`, { method: "POST" });
    assert.equal(reply.status, 200, "resume fixture must start paused");
  }
  if (template.includes("cimd-client-documents") || template.includes("client-metadata")) {
    ids.documentId = await createCimdDocument({
      clientName: `private document of ${personId}`,
      scope: scopeFor(p.subject),
      redirectUris: ["http://127.0.0.1/callback"],
    });
    ids.id = ids.documentId;
  }
  if (template.includes("clients") || template.includes("/oauth/register")) {
    const registered = await client.as("/oauth/register", {
      body: {
        client_name: `private client of ${personId}`,
        grant_types: ["authorization_code"],
        redirect_uris: ["http://127.0.0.1/callback"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      method: "POST",
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    ids.clientId = stringField(registered.body, "client_id");
    if (template.endsWith("/tokens") || template.includes("tokenIdPublic")) {
      await issueOwnerToken(p.subject, { clientId: ids.clientId });
      const listing = await client.as(`/_ref/clients/${encodeURIComponent(ids.clientId)}/tokens?owner=true`);
      const rows = (listing.body as { data?: Record<string, unknown>[] }).data;
      assert.ok(rows?.[0], "client fixture must include a real issued token");
      ids.tokenIdPublic = stringField(rows[0], "token_id_public");
    }
  }
  if (template === "/consent/account") {
    // The question is only asked of a person with two accounts, about a request that names none.
    const now = new Date().toISOString();
    const second = `${p.connectionId}_second`;
    await createRequestConnectorInstanceStore().upsert({
      connectorId: p.connectorId,
      connectorInstanceId: second,
      createdAt: now,
      displayName: `second mailbox of ${personId}`,
      ownerSubjectId: p.subject,
      sourceBinding: { kind: "test_account", label: second },
      sourceBindingKey: second,
      sourceKind: "account",
      status: "active",
      updatedAt: now,
    });
    const staged = await initiateGrant({
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/personalization",
          purpose_description: `account question of ${personId}`,
          source: { id: gmailManifest().source.id },
          streams: [{ fields: ["id", "subject"], name: "messages" }],
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_id: p.app.clientId,
    });
    ids.accountRequestUri = String(staged.request_uri);
    needles.push(second, ids.accountRequestUri);
  }
  if (template.includes("grant-packages")) {
    const result = await createHostedMcpGrantPackage({
      authorizationDetails: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/personalization",
          purpose_description: `package of ${personId}`,
          source: { id: gmailManifest().source.id },
          streams: [{ fields: ["id", "subject"], instance_ids: [p.connectionId], name: "messages" }],
          type: "https://pdpp.dev/data-access",
        },
      ],
      clientId: p.app.clientId,
      subjectId: p.subject,
    });
    ids.id = stringField(result, "package_id");
  }
  if (template.includes("/manual-upload/artifacts/")) {
    ids.artifactId = `mua_people_${personId}`;
    await createRequestManualUploadArtifactStore().insert({
      artifactId: ids.artifactId,
      connectorId: p.connectorId,
      connectorInstanceId: p.connectionId,
      fileName: `private file of ${personId}`,
      ownerSubjectId: p.subject,
      stagingPath: `/nonexistent/people-${personId}`,
    });
  }
  if (template.includes("record-rejections")) {
    const receipt = await createRequestRecordRejectionStore().insertOrReplay({
      connectorId: p.connectorId,
      connectorInstanceId: p.connectionId,
      inputIndex: 0,
      ownerSubjectId: p.subject,
      rawLine: `private rejected line of ${personId}`,
      reasonCode: "invalid_record",
      runId: p.runs.running,
      stream: "messages",
    });
    ids.receiptId = receipt.receiptId;
  }
  if (template.endsWith("/observations")) {
    await getDefaultConnectorObservationStore().put({
      connectorId: p.connectorId,
      connectorInstanceId: p.connectionId,
      descriptors: { expectations: [], rules: [], steps: [] },
      doneBasis: [],
      runId: p.runs.finished,
      snapshot: { defects: [], facts: [], truncated: false },
    });
  }
  if (template.includes("consent-challenges")) {
    ids.challenge = `challenge_people_${personId}`;
    await createConsentChallengeStore().create(scopeFor(p.subject), {
      authorizeParams: {},
      client: {},
      createdAt: Date.now(),
      expiresAt: Date.now() + 600_000,
      id: ids.challenge,
      renderModelInputs: {},
    });
  }
  if (template.includes("/traces")) {
    ids.traceId = `trace_people_${personId}`;
    await emitSpineEvent({
      actor_id: p.subject,
      actor_type: "person",
      data: { private_to: p.subject },
      event_id: `evt_trace_people_${personId}`,
      event_type: "people.isolation",
      object_id: p.connectionId,
      object_type: "connection",
      trace_id: ids.traceId,
    });
  }
  for (const value of Object.values(ids)) {
    if (value !== "messages" && value !== p.connectorId) {
      needles.push(value);
    }
  }
  return { ids, needles };
}

/** Missing capabilities are not invented ids presented as real B fixtures. */
function unavailable(template: string): string | undefined {
  if (template.startsWith("/setup")) {
    return "this world is already claimed, so /setup only leads to sign-in and names nobody's data";
  }
  if (template.startsWith("/neko") || template.includes("run-interaction-streams")) {
    return "browser stream requires its maker's capability token/cookie; a person session alone cannot select a browser";
  }
  if (template === "/_ref/owner-live/:token/events") {
    return "live event stream requires the live-session capability token in addition to sign-in";
  }
  if (template.includes("/agent-connect/:attemptId")) {
    return "token exchange requires the pending agent-connect attempt's private capability; a person session cannot select another person's exchange";
  }
  if (template.includes("/interactions/:interactionId")) {
    return "streaming-target control requires an active runtime interaction capability; the seeded finished and running runs have no browser interaction";
  }
  return undefined;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This is the declarative HTTP recipe for independent route families, not nested control flow.
function request(
  template: string,
  method: string,
  p: Person,
  ids: Record<string, string>,
  unknown: boolean,
  fileUpload?: ConnectionFileUploadFixture,
): {
  path: string;
  init: ActorRequest;
  selectors: string[];
} {
  const selectors: string[] = [];
  const select = (real: string) => {
    const resolved = unknown ? unknownTarget(real) : real;
    if (unknown) {
      assert.notEqual(resolved, real, `${template}: unknown selector must differ from the seeded id`);
    }
    selectors.push(resolved);
    return resolved;
  };
  if (fileUpload) return { path: fileUpload.path(select), init: fileUpload.init, selectors };
  const value = (name: string) => {
    const real = ids[name];
    assert.ok(real, `${template}: no real target for :${name}`);
    // A catalog name cannot identify B: both people use the same connector.
    // These endpoints select the caller's connection from their session.
    if (name === "stream" || name === "connectorId" || name === "key") {
      return real;
    }
    return select(real);
  };
  const path = template.replace(/:([A-Za-z_]+)/g, (_, name: string) => encodeURIComponent(value(name)));
  const query = new URLSearchParams();
  if (template === "/_ref/dataset/size" || template === "/_ref/records/version-stats" || template.endsWith("/observations")) {
    query.set("connector_id", p.connectorId);
    query.set("connector_instance_id", select(p.connectionId));
    query.set("stream", "messages");
  }
  if (template === "/_ref/source-declaration") {
    query.set("connector_id", p.connectorId);
    query.set("source", gmailManifest().source.id);
  }
  if (template === "/_ref/records/timeline") {
    query.set("connector_id", p.connectorId);
    query.set("stream", "messages");
  }
  if (template.startsWith("/_ref/explore/records")) {
    query.set("connection", select(p.connectionId));
    query.set("stream", "messages");
    if (template.endsWith("/buckets")) {
      query.set("granularity", "hour");
    }
  }
  if (template === "/_ref/search") {
    query.set("q", select(p.runs.finished));
  }
  if (template === "/_ref/sync-history/scheduled-waits") {
    query.set("connections", select(p.connectionId));
  }
  if (["/v1/search", "/v1/search/hybrid", "/v1/search/semantic"].includes(template)) {
    // Both people seed the same searchable phrase. The response must include
    // the caller's own record while excluding the other person's markers.
    query.set("q", "private");
  }
  if (template.startsWith("/_ref/clients")) {
    query.set("owner", "true");
  }
  if (template === "/_ref/access-endings/review") {
    query.set("action", "disconnect_client");
    query.set("client_id", value("appClientId"));
  }
  if (template === "/_ref/app-access/connect-questions") {
    query.set("client_id", value("appClientId"));
  }
  if (template === "/_ref/dataset/size") {
    query.set("grain", "connection");
  }
  if (template === "/_ref/app-history" || template === "/_ref/app-history/last-read") {
    query.set("first", "2020-01-01");
    query.set("last", "2099-01-01");
  }
  if (template === "/_ref/app-history/records") {
    query.set("grant_ids", value("grantId"));
  }
  if (template === "/_ref/connectors") {
    query.set("limit", "10");
  }
  let body: Record<string, unknown> | undefined =
    method === "GET" || method === "DELETE" || method === "OPTIONS" ? undefined : {};
  if (template.includes("/schedule") && method === "PUT") {
    body = { enabled: true, interval_seconds: 3600 };
  }
  if (template.includes("/connections/") && method === "PATCH") {
    body = { display_name: "isolation comparison" };
  }
  if (template === "/oauth/register/:clientId" && method === "PATCH") {
    body = { client_name: "isolation comparison" };
  }
  if (template.endsWith("/acknowledge-loss")) {
    body = { acknowledged_by: "isolation fixture", cause: "provider_deleted_upstream", scope: "total" };
  }
  if (template.endsWith("/requested-deletions")) {
    body = { answer: "remove", decision_id: ids.decisionId };
  }
  if (template.endsWith("/coverage-horizon")) {
    body = { basis: "provider_confirmed", reason: "provider_retention_policy" };
  }
  if (template.includes("static-secret-credential")) {
    body = { credential_kind: "app_password", secret: "isolation-secret" };
  }
  if (template.includes("/state") && method === "PUT") {
    body = { state: { cursor: "isolation" } };
  }
  if (template === "/_ref/access-endings") {
    body = { action: "disconnect_client", client_id: value("appClientId"), dispositions: {} };
  }
  if (template === "/grants/:grantId/revoke") {
    body = { pdpp_disposition: "keep" };
  }
  if (template === "/oauth/owner_bearer") {
    body = { client_id: "dataconnect-console" };
  }
  // This backend registers a synthetic target without launching a browser.
  if (template === "/_ref/dev/playground/session") {
    body = { backend: "neko" };
  }
  if (template === "/consent/account") {
    body = { account_0: select(p.connectionId), request_uri: select(ids.accountRequestUri ?? p.pendingConsent.requestUri) };
  }
  if (template === "/consent/review" || template === "/consent/approve" || template === "/consent/deny") {
    body = { request_uri: select(p.pendingConsent.requestUri) };
    if (template === "/consent/approve") {
      body.approval_review_revision = ids.approvalReviewRevision;
      body.confirm_reviewed_decision = "1";
    }
  }
  if (template === "/device/approve" || template === "/device/deny" || template === "/device/lookup") {
    body = { user_code: value("userCode") };
  }
  if (template === "/device") {
    query.set("user_code", value("userCode"));
  }
  if (template === "/consent") {
    query.set("request_uri", select(p.pendingConsent.requestUri));
  }
  if (template === "/owner/me/name" && method === "POST") {
    // The name is not a selector: whoever sends it, only the sender's own row may take it.
    body = { name: OWN_NAME_SENT };
  }
  if (template === "/_ref/web-push/subscriptions" && method === "DELETE") {
    body = { endpoint: select(p.pushEndpoint) };
  }
  if (template === "/v1/event-subscriptions" && method === "POST") {
    body = { callback_url: `https://hooks.example.invalid/${encodeURIComponent(p.subject)}` };
  }
  if (template === "/v1/owner/connections/intents" && method === "POST") {
    body = { connector_id: p.connectorId };
  }
  if (template === "/v1/owner/show-on-today" && method === "POST") {
    body = { connectionId: p.connectionId, show: false, stream: "messages" };
  }
  return {
    init: { method, ...(body ? { body } : {}), headers: { "X-PDPP-Collector-Protocol": p.collector.protocolVersion } },
    path: query.size ? `${path}?${query}` : path,
    selectors,
  };
}

function targetReason(template: string, hasSelector: boolean): string {
  if (template.includes("/_ref/inbox/") || template.endsWith("/interaction")) {
    return "the real B run is finished and has no pending runtime interaction; this row measures the no-pending branch, not an active inbox response";
  }
  if (template === "/_ref/provider-auth/callback") {
    return "no natural B callback target: these fixtures use a static-secret connector and have no pending provider OAuth state; the callback's missing-state branch is compared";
  }
  if (template.includes("cimd-client-documents") || template.includes("client-metadata")) {
    return "the document was created for this person's client";
  }
  if (template.includes(":connectorId")) {
    return "the connector id is shared by both people; the request has no person-specific selector";
  }
  if (template.includes("/consent-client-logos/")) {
    return "no natural B target: logos are public cached assets with no person owner; there is no person-owned logo key to seed";
  }
  if (template.startsWith("/device")) {
    return "the pending device authorization was created for this person";
  }
  if (hasSelector) {
    return "B's real target and the unknown target are compared";
  }
  return "no person-specific selector; inspect A's response for B's seeded data";
}

type OwnControlProof =
  | "returned-own-thing"
  | "public-connector-discovery"
  | "shared-setup-plan"
  | "created-own-intent"
  | "created-own-subscription"
  | "bodyless-selected-id"
  | "deleted-own-subscription"
  | "counted-own-records"
  | "approved-own-request"
  | "denied-own-request"
  | "recognized-own-ending-choice"
  | "recognized-own-terminal-run"
  | "named-own-self";

const CONTROL_EVIDENCE: Record<OwnControlProof, string> = {
  "created-own-intent": "the owner bearer received its own connection intent without the other person's enrollment code",
  "created-own-subscription": "the owner bearer received a new subscription secret without the other person's subscription id or secret",
  "public-connector-discovery": "the owner bearer received only the connector and stream catalog, with no other person's private markers",
  "shared-setup-plan": "the owner bearer received the shared setup plan, which contains no person's connection or enrollment data",
  "approved-own-request": "the caller approved their own pending request",
  "denied-own-request": "the caller's pending request was durably denied",
  "recognized-own-ending-choice": "the caller’s own grant needs an explicit disposition; an absent app is refused",
  "recognized-own-terminal-run": "the caller's terminal run reports its terminal state",
  "bodyless-selected-id": "A's seeded id succeeded where an unknown id failed",
  "counted-own-records": "A's selected connection returned records where an unknown connection returned none",
  "deleted-own-subscription": "the delete confirmed A's seeded subscription was removed",
  "returned-own-thing": "the control returned A's seeded data",
  "named-own-self": "the caller's own stored row took the name they sent, and no other person's row did",
};

/** The name POST /owner/me/name is sent in this run; no seeded person has it. */
const OWN_NAME_SENT = "Isolation own name";

async function proveOwnDecision(
  key: string,
  mine: ActorResponse,
  own: Targets,
  person: Person
): Promise<OwnControlProof | null> {
  if (key === "AS POST /consent/deny" && own.ids.approvalId) {
    const row = await getPendingConsentRowByApprovalId(own.ids.approvalId);
    if (row?.status === "denied" && row.subject_id === person.subject) {
      return "denied-own-request";
    }
  }
  if ((key === "AS POST /device/approve" || key === "AS POST /device/deny") && own.ids.userCode) {
    const row = await getPersonalOwnerDeviceAuthorization({ userCode: own.ids.userCode }, scopeFor(person.subject));
    if (row?.status === "denied") {
      return "denied-own-request";
    }
    if (row?.status === "approved" && row.subject_id === person.subject) {
      return "approved-own-request";
    }
  }
  if (key === "AS POST /owner/me/name" && mine.status === 204) {
    const everyone = await createPeopleStore().list();
    const self = everyone.find((candidate) => candidate.subjectId === person.subject);
    const sent = OWN_NAME_SENT;
    if (self?.name === sent && self.nameSource === "typed" &&
        everyone.every((candidate) => candidate.subjectId === person.subject || candidate.name !== sent)) {
      return "named-own-self";
    }
  }
  if (key === "AS POST /consent/approve") {
    const outcome = mine.body as { grant?: { subject?: { id?: string } }; subject?: { id?: string } } | null;
    if (outcome?.subject?.id === person.subject || outcome?.grant?.subject?.id === person.subject) {
      return "approved-own-request";
    }
  }
  return null;
}

async function proveOwnControl(
  key: string,
  mine: ActorResponse,
  absent: ActorResponse | null,
  own: Targets,
  other: Targets,
  ownRequest: ReturnType<typeof request>,
  person: Person
): Promise<OwnControlProof | null> {
  if (key === "RS POST /v1/event-subscriptions" && mine.status === 201) {
    const body = mine.body as { secret?: unknown; subscription_id?: unknown } | null;
    if (typeof body?.secret === "string" && typeof body.subscription_id === "string" &&
        !other.needles.includes(body.secret) && !other.needles.includes(body.subscription_id)) {
      return "created-own-subscription";
    }
  }
  if (key === "RS POST /v1/owner/connections/intents" && mine.status === 201) {
    const code = (mine.body as { next_step?: { enrollment_code?: unknown } } | null)?.next_step?.enrollment_code;
    if (typeof code === "string" && code.length > 0 && !other.needles.includes(code)) {
      return "created-own-intent";
    }
    const body = mine.body as { object?: unknown; next_step?: { kind?: unknown } } | null;
    if (body?.object === "owner_connection_intent" && body.next_step?.kind === "capture_static_secret") {
      return "shared-setup-plan";
    }
  }
  if (key === "RS GET /v1/connectors" && mine.status === 200) {
    const data = (mine.body as { data?: unknown } | null)?.data;
    assert.ok(Array.isArray(data) && data.every((item) => (item as { object?: unknown })?.object === "connector"),
      "connector discovery must return only connector catalog items");
    return "public-connector-discovery";
  }
  if ((key === "AS POST /_ref/runs/:runId/cancel" || key === "RS POST /v1/owner/runs/:runId/cancel") &&
      mine.status === 409 &&
      (mine.body as { error?: { code?: string } } | null)?.error?.code === "run_already_terminal") {
    return "recognized-own-terminal-run";
  }
  if (key === "AS POST /_ref/access-endings" && mine.status === 400 && absent?.status === 404 &&
      (mine.body as { error?: { code?: string } } | null)?.error?.code === "invalid_request" &&
      own.ids.grantId && containsTarget(mine.text, own.ids.grantId)) {
    return "recognized-own-ending-choice";
  }
  if (mine.status < 200 || mine.status >= 300) {
    return null;
  }
  const decision = await proveOwnDecision(key, mine, own, person);
  if (decision) {
    return decision;
  }
  const ownMarkers = own.needles.filter((needle) => !other.needles.includes(needle));
  if (ownMarkers.some((needle) => containsTarget(mine.text, needle))) {
    return "returned-own-thing";
  }
  if (
    key === "AS DELETE /_ref/web-push/subscriptions" &&
    (mine.body as { deleted?: boolean } | null)?.deleted === true &&
    (absent?.body as { deleted?: boolean } | null)?.deleted === false
  ) {
    return "deleted-own-subscription";
  }
  if (key === "AS GET /_ref/explore/records/buckets") {
    const count = (reply: ActorResponse | null) =>
      (reply?.body as { extent?: { count?: number } } | null)?.extent?.count;
    if ((count(mine) ?? 0) > 0 && count(absent) === 0) {
      return "counted-own-records";
    }
  }
  if (
    key === "AS GET /_ref/approvals/:approvalId/outcome" &&
    absent?.status === 404 &&
    ownRequest.selectors.includes(own.ids.approvalId ?? "")
  ) {
    return "bodyless-selected-id";
  }
  if (mine.text.length > 0 || absent === null || absent.status === mine.status) {
    return null;
  }
  // These four routes have bodyless 2xx controls: DELETE /_ref/connections/:connectorInstanceId/schedule,
  // DELETE /oauth/register/:clientId, POST /owner/bearers/:publicId/revoke, and
  // POST /owner/sessions/:publicId/revoke. Their requests select A's seeded id.
  const selectedOwnId = ownRequest.selectors.some((id) => ownMarkers.includes(id));
  return selectedOwnId ? "bodyless-selected-id" : null;
}

interface LeakFinding {
  leak: "content" | "existence";
  reason: string;
}

function findLeak(
  foreign: ActorResponse,
  selectors: readonly string[],
  foreignMarkers: readonly string[],
  different: boolean,
  counts: { own: number | null | undefined; shared: number | null },
  requestBody?: ActorRequest["body"]
): LeakFinding | null {
  const echoedFields = typeof requestBody === "object" && requestBody !== null && !Array.isArray(requestBody)
    ? requestBody as Record<string, unknown>
    : {};
  function responseWithoutRequestEchoes(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(responseWithoutRequestEchoes);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
        // The response's self link repeats the selected URL. A body field that
        // exactly repeats caller input is also an echo, not a read of another
        // person's data. Keep selected ids in every actual result field.
        if (key === "self" || (Object.hasOwn(echoedFields, key) && isDeepStrictEqual(echoedFields[key], item))) {
          return [];
        }
        return [[key, responseWithoutRequestEchoes(item)]];
      }));
    }
    return value;
  }
  // A hosted page repeats the code the caller typed; normalizeReply masks that echo, which is the caller's own input.
  const text = foreign.status < 400 && typeof foreign.body !== "string"
    ? JSON.stringify(responseWithoutRequestEchoes(foreign.body))
    : JSON.stringify(normalizeReply(foreign, selectors).body);
  const matchedMarker = foreignMarkers.find((needle) => containsTarget(text, needle));
  if (matchedMarker) {
    if (process.env.PEOPLE_ISOLATION_DEBUG) console.log("ISOLATION_MARKER", matchedMarker, JSON.stringify(foreign.body));
    return { leak: "content", reason: "response contains B's seeded thing" };
  }
  if (typeof counts.own === "number" && counts.shared !== null && counts.shared > counts.own) {
    return {
      leak: "existence",
      reason: `A's dataset record count grew from ${counts.own} to ${counts.shared} after seeding B's data`,
    };
  }
  return different ? { leak: "existence", reason: "response differs from the unknown-id response" } : null;
}

async function proveOwnerConnectorActionIsScoped(
  template: string,
  world: PeopleWorld,
  ownPersonId: PersonId,
  otherPersonId: PersonId,
  before: { ownStatus: string | undefined; otherStatus: string | undefined } | null,
): Promise<void> {
  const expectedOwnStatus: Record<string, string | undefined> = {
    "/v1/owner/connectors/:connectorId": undefined,
    "/v1/owner/connectors/:connectorId/pause": "paused",
    "/v1/owner/connectors/:connectorId/resume": "active",
    "/v1/owner/connectors/:connectorId/revoke": "revoked",
  };
  if (!Object.hasOwn(expectedOwnStatus, template) || !before) return;
  const expected = expectedOwnStatus[template];
  const store = createRequestConnectorInstanceStore();
  const own = await store.get(world.people[ownPersonId].connectionId);
  const other = await store.get(world.people[otherPersonId].connectionId);
  assert.equal(other?.status, before.otherStatus, `${template}: another person's connection changed`);
  assert.equal(own?.status, expected, `${template}: the caller's own connection did not change as expected`);
  assert.equal(
    before.ownStatus,
    template.endsWith("/resume") ? "paused" : "active",
    `${template}: the caller's connection control has the wrong starting state`,
  );
}

async function proveOwnerScheduleActionIsScoped(template: string, world: PeopleWorld): Promise<void> {
  if (template !== "/v1/owner/connectors/:connectorId/schedule/pause" &&
      template !== "/v1/owner/connectors/:connectorId/schedule/resume") return;
  const store = createSchedulerStore();
  const owner = await store.getSchedule(world.people.A.connectionId);
  const caller = await store.getSchedule(world.people.B.connectionId);
  assert.equal(owner?.enabled, true, `${template}: B's action must leave A's schedule enabled`);
  assert.equal(caller?.enabled, template.endsWith("/resume"), `${template}: action must change only B's schedule`);
}

export async function runIsolationRow(
  world: PeopleWorld,
  key: string,
  ownRecordCount?: number | null
): Promise<IsolationRow> {
  const family = routeFamily(key);
  const [listener, method, template] = key.split(" ") as [string, string, string];
  if (template === "/owner/people/first-invite" || template.startsWith("/owner/people/invites") || template.startsWith("/owner/people/:personId/")) {
    const person = actAs(world, personActor(world, "B"));
    const admin = await createPeopleStore().findBySubject(world.people.A.subject);
    assert.ok(admin);
    const path = template.replace(":inviteId", "invite_unknown").replace(":personId", admin.personId);
    const response = await person.as(path, {
      method,
      ...(method === "POST" ? { body: {} } : {}),
    });
    assert.equal(response.status, 404, `${key}: a non-admin cannot manage people or invitations`);
    return { family, key, reason: "a non-admin person is refused", result: "not-reachable", statuses: [response.status] };
  }
  if (template === "/owner/people") {
    const person = actAs(world, personActor(world, "B"));
    const response = await person.as(template, { method });
    assert.equal(response.status, 404, "a non-admin cannot read the People list");
    return { family, key, reason: "a non-admin person is refused", result: "not-reachable", statuses: [response.status] };
  }
  if (template === "/owner/people/leave") {
    const admin = actAs(world, personActor(world, "A"));
    const response = await admin.as(template, { method, body: {} });
    assert.equal(response.status, 409, "the last admin cannot leave");
    return { family, key, reason: "last-admin protection refuses the only admin", result: "not-reachable", statuses: [response.status] };
  }
  const noAccess = unavailable(template);
  if (noAccess) {
    return { family, key, reason: noAccess, result: "not-reachable" };
  }
  const ownPersonId = listener === "RS" ? "B" : "A";
  const otherPersonId = listener === "RS" ? "A" : "B";
  const ownPerson = world.people[ownPersonId];
  if (template === "/_ref/app-access/connect-questions") {
    // This control must see a real suggestion. The shared world starts with one message.
    const query = new URLSearchParams({
      connector_id: ownPerson.connectorId,
      connector_instance_id: ownPerson.connectionId,
    });
    const key = `${ownPerson.recordKey}_second`;
    const at = SEED_SHAPE[ownPersonId].at;
    const owner = actAs(world, credentialActor(ownPersonId, ownPerson.subject, "owner_token"));
    const seeded = await owner.rs(`/v1/ingest/messages?${query}`, {
      body: `${JSON.stringify({
        data: { id: key, received_at: at, subject: "Second message for Connect" },
        emitted_at: at,
        key,
      })}\n`,
      headers: { "Content-Type": "application/x-ndjson" },
      method: "POST",
    });
    assert.equal(seeded.status, 200, "the Connect questions control needs a second readable message");
  }
  const a = actAs(
    world,
    listener === "RS"
      ? credentialActor(ownPersonId, ownPerson.subject, "owner_token")
      : personActor(world, ownPersonId),
  );
  const other = await targets(world, otherPersonId, template, method);
  const own = await targets(world, ownPersonId, template, method);
  let foreignRequest = request(template, method, world.people[otherPersonId], other.ids, false, other.fileUpload);
  if (key === "RS POST /v1/owner/show-on-today") {
    // The member can only change their own preference. Use B's connection as
    // input; A's seeded connection is never supplied to the route.
    foreignRequest = request(template, method, ownPerson, own.ids, false);
  }
  const absentRequest = foreignRequest.selectors.length
    ? request(template, method, world.people[otherPersonId], other.ids, true, other.fileUpload)
    : null;
  const ownRequest = request(template, method, ownPerson, own.ids, false, own.fileUpload);
  const connectorAction = listener === "RS" && [
    "/v1/owner/connectors/:connectorId",
    "/v1/owner/connectors/:connectorId/pause",
    "/v1/owner/connectors/:connectorId/resume",
    "/v1/owner/connectors/:connectorId/revoke",
  ].includes(template);
  const connectorStore = connectorAction ? createRequestConnectorInstanceStore() : null;
  const connectorBefore = connectorStore ? {
    ownStatus: (await connectorStore.get(ownPerson.connectionId))?.status,
    otherStatus: (await connectorStore.get(world.people[otherPersonId].connectionId))?.status,
  } : null;
  // Same caller in all three requests. Mutations cannot destroy a later row:
  // the runner supplies a fresh world for each row.
  async function send(selected: ReturnType<typeof request>) {
    if (listener !== "RS" && SESSION_ENDING.test(template)) {
      const cookie = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
      return a.as(selected.path, { ...selected.init, headers: { ...selected.init.headers, Cookie: cookie } });
    }
    const call = () => (listener === "RS" ? a.rs : a.as)(selected.path, selected.init);
    return own.fileUpload ? withUploadTestKey(call) : call();
  }
  // Repeating the same operation can mint a new token or change state.
  // For requests without a selector, scan one response for B's seeded data.
  const foreignUploadBefore = await other.fileUpload?.snapshot();
  const absent = absentRequest ? await send(absentRequest) : null;
  const foreign = await send(foreignRequest);
  if (other.fileUpload) {
    assert.deepEqual(await other.fileUpload.snapshot(), foreignUploadBefore, "the cross-person request must leave the file set unchanged");
  }
  if (process.env.PEOPLE_ISOLATION_DEBUG && key === "RS POST /v1/owner/connectors/:connectorId/run") {
    console.log("GROUP6_RUN_RESPONSE", JSON.stringify(foreign.body));
  }
  await proveOwnerScheduleActionIsScoped(template, world);
  if (key === "RS POST /v1/owner/show-on-today") {
    const preferences = createOwnerShowOnTodayStore();
    const ownerPreferences = await preferences.listHidden(scopeFor(world.people.A.subject));
    const callerPreferences = await preferences.listHidden(scopeFor(world.people.B.subject));
    assert.deepEqual(ownerPreferences, [], "B's write must not change A's preference");
    assert.ok(callerPreferences.some(({ connectionId }) => connectionId === world.people.B.connectionId),
      "B's preference must be written under B's owner subject");
  }
  await proveOwnerConnectorActionIsScoped(template, world, ownPersonId, otherPersonId, connectorBefore);
  const mine = absentRequest ? await send(ownRequest) : foreign;
  const statuses = [mine.status, foreign.status, ...(absent ? [absent.status] : [])];
  const different =
    absent !== null &&
    absentRequest !== null &&
    (!sameRefusal(foreign, absent, foreignRequest.selectors, absentRequest.selectors) ||
      foreign.headers.get("location") !== absent.headers.get("location"));
  const recordCount = datasetRecordCount(key, foreign.status, foreign.body);
  const finding = findLeak(
    foreign,
    foreignRequest.selectors,
    other.needles.filter((needle) => !own.needles.includes(needle)),
    different,
    { own: ownRecordCount, shared: recordCount },
    foreignRequest.init.body
  );
  if (!own.fileUpload && !finding && foreign.status === 401 && mine.status === 401 && CREDENTIAL_REFUSAL.test(foreign.text)) {
    return {
      family,
      key,
      reason: "person session is refused by this route's credential check",
      result: "not-reachable",
      statuses,
    };
  }
  const target = targetReason(template, absentRequest !== null);
  if (finding) {
    if (process.env.PEOPLE_ISOLATION_DEBUG) {
      console.log("ISOLATION_DIFF", key, JSON.stringify({ absent: absent?.body, foreign: foreign.body, mine: mine.body }));
    }
    return { family, key, leak: finding.leak, reason: `${finding.reason}; ${target}`, result: "red", statuses };
  }
  if (own.fileUpload) {
    await own.fileUpload.checkControl(mine);
    assert.equal(foreign.status, 404, "the other person's upload must be refused");
    assert.equal(absent?.status, 404, "the missing upload must be refused the same way");
    return { family, key, reason: `the owner used a real file set; ${target}`, result: "green", statuses };
  }
  const controlProof = await proveOwnControl(key, mine, absent, own, other, ownRequest, ownPerson);
  if (controlProof) {
    return { family, key, reason: `${CONTROL_EVIDENCE[controlProof]}; ${target}`, result: "green", statuses };
  }
  const groupProof = await proveGroupControl({
    key,
    template,
    method,
    listener: listener as "AS" | "RS",
    world,
    caller: ownPerson,
    callerId: ownPersonId,
    other: world.people[otherPersonId],
    otherId: otherPersonId,
    ownIds: own.ids,
    otherIds: other.ids,
    ownNeedles: own.needles,
    otherNeedles: other.needles,
    mine,
    foreign,
    absent,
    foreignInit: foreignRequest.init,
  });
  if (groupProof) {
    return { family, key, reason: `${groupProof}; ${target}`, result: "green", statuses };
  }
  if (typeof ownRecordCount === "number" && ownRecordCount > 0 && recordCount === ownRecordCount) {
    return { family, key, reason: "A's positive record count stayed the same after seeding B", result: "green", statuses };
  }
  const reason = mine.status >= 400
    ? `A's own control failed with ${mine.status}`
    : "A's own control did not return A's seeded thing";
  return {
    family,
    key,
    reason: `${reason}; ${target}`,
    result: "unproven",
    statuses,
  };
}

export function assertResourceServerTripwire(reply: ActorResponse): void {
  const message = "re-run the 122 resource-server rows as a person";
  assert.ok([401, 403].includes(reply.status), message);
  if (reply.status === 401) assert.ok(reply.text.includes("Missing Bearer token"), message);
}
