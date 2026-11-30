// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { emitSpineEvent } from "../../../lib/spine.ts";
import {
  createCimdDocument,
  createHostedMcpGrantPackage,
  initiateOwnerDeviceAuthorization,
  issueOwnerToken,
} from "../../../server/auth.ts";
import {
  createRequestManualUploadArtifactStore,
  createRequestRecordRejectionStore,
} from "../../../server/request-store-factories.ts";
import { getDefaultConnectorObservationStore } from "../../../server/stores/connector-observation-store.ts";
import { createConsentChallengeStore } from "../../../server/stores/consent-challenge-store.ts";
import { type ActorRequest, type ActorResponse, actAs, personActor } from "./actors.ts";
import { containsTarget, sameRefusal, unknownTarget } from "./server-isolation.ts";
import {
  gmailManifest,
  OWNER_PASSWORD,
  type PeopleWorld,
  type Person,
  type PersonId,
  SIGN_IN_NAMES,
  signInAs,
} from "./world.ts";

export const RS_REASON =
  "resource server needs a bearer; a person reaches it only through the console forwarder (lane 1)";
const DATA_QUERY = /\/(records|explore|dataset|search)/;
const SESSION_ENDING = /^\/owner\/(logout|sessions\/revoke-)/;
const CREDENTIAL_REFUSAL = /[Bb]earer|[Cc]redential|[Tt]oken|[Ss]ession/;
export type IsolationStatus = "green" | "red" | "unproven" | "not-reachable";
export interface IsolationRow {
  readonly family: string;
  readonly key: string;
  readonly leak?: "content" | "existence";
  readonly reason: string;
  readonly result: IsolationStatus;
  /** A's own target, B's target, unknown target (all requested with A's session). */
  readonly statuses?: readonly number[];
}

/** A family owns fixture selection, not a copy of the manifest's route list. */
const FAMILIES = [
  "/_ref/cimd-client-documents",
  "/_ref/clients",
  "/_ref/approvals",
  "/_ref/connections",
  "/_ref/connector-instances",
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
  "/_ref/traces",
  "/_ref/web-push",
  "/_ref/collection-profile",
  "/_ref/deployment",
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
}

function stringField(value: unknown, key: string): string {
  const field = (value as Record<string, unknown> | null)?.[key];
  assert.equal(typeof field, "string", `fixture needs ${key}: ${JSON.stringify(value)}`);
  return field as string;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Independent fixture recipes stay beside the route-family dispatch; splitting them by a score obscures which real target each family receives.
async function targets(world: PeopleWorld, personId: PersonId, template: string): Promise<Targets> {
  const p = world.people[personId];
  const client = actAs(world, personActor(world, personId));
  const ids: Record<string, string> = {
    connectionId: p.connectionId,
    connectorId: p.connectorId,
    connectorInstanceId: p.connectionId,
    deviceId: p.collector.deviceId,
    grantId: p.app.grantId,
    key: "people_unknown_public_logo",
    runId: p.runs.finished,
    sourceInstanceId: p.collector.sourceInstanceId,
    stream: "messages",
    subscription_id: p.webhook.subscriptionId,
  };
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
  if (template === "/device" || template.startsWith("/device/")) {
    // A pending device request has no owner until approval. It is the
    // request this person's device holds, not an invented owned row.
    const pending = await initiateOwnerDeviceAuthorization("pdpp_cli", { baseUrl: world.asUrl });
    ids.userCode = stringField(pending, "user_code");
  }
  if (template.includes("/owner/sessions/:") || template.includes("/owner/bearers/:")) {
    const reply = await client.as("/owner/sessions");
    assert.equal(reply.status, 200);
    const listing = reply.body as { sessions: { id: string }[]; bearers: { id: string }[] };
    const list = template.includes("/bearers/") ? listing.bearers : listing.sessions;
    assert.ok(list[0], "person has a real sign-in or bearer");
    ids.publicId = list[0].id;
  }
  if (template.includes("approvals")) {
    const listing = await client.as("/_ref/approvals");
    assert.equal(listing.status, 200);
    const { data } = listing.body as { data: Record<string, unknown>[] };
    const row = data.find((item) => JSON.stringify(item).includes(p.connectionId));
    assert.ok(row, "pending consent has a real approval");
    ids.approvalId = stringField(row, "approval_id");
  }
  if (template.includes("cimd-client-documents") || template.includes("client-metadata")) {
    // CIMD has no owner column today: this document was made for this person's client.
    ids.documentId = await createCimdDocument({
      clientName: `private document of ${personId}`,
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
    if (template.includes("tokenIdPublic")) {
      await issueOwnerToken(p.subject, { clientId: ids.clientId });
      const listing = await client.as(`/_ref/clients/${encodeURIComponent(ids.clientId)}/tokens?owner=true`);
      const rows = (listing.body as { data?: Record<string, unknown>[] }).data;
      assert.ok(rows?.[0], "client fixture must include a real issued token");
      ids.tokenIdPublic = stringField(rows[0], "token_id_public");
    }
  }
  if (template.includes("grant-packages")) {
    const result = await createHostedMcpGrantPackage({
      authorizationDetails: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/personalization",
          purpose_description: `package of ${personId}`,
          source: { id: gmailManifest().source.id, kind: "connector" },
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
    await createConsentChallengeStore().create({
      authorizeParams: {},
      client: {},
      createdAt: Date.now(),
      expiresAt: Date.now() + 600_000,
      id: ids.challenge,
      ownerSubjectId: p.subject,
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
    return "setup is mounted only before any person can sign in; this world is already claimed";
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
  unknown: boolean
): {
  path: string;
  init: ActorRequest;
  echo: string;
} {
  let echo = "";
  const value = (name: string) => {
    const real = ids[name];
    assert.ok(real, `${template}: no real target for :${name}`);
    // A catalog name cannot identify B: both people use the same connector.
    // These endpoints select the caller's connection from their session.
    if (name === "stream" || name === "connectorId" || name === "key") {
      return real;
    }
    const resolved = unknown ? unknownTarget(real) : real;
    echo = resolved;
    return resolved;
  };
  const path = template.replace(/:([A-Za-z_]+)/g, (_, name: string) => encodeURIComponent(value(name)));
  const query = new URLSearchParams();
  if (DATA_QUERY.test(template) || template.endsWith("/observations")) {
    query.set("connector_id", p.connectorId);
    query.set("connector_instance_id", unknown ? unknownTarget(p.connectionId) : p.connectionId);
    query.set("stream", "messages");
    if (template.includes("search")) {
      query.set("q", "private");
    }
  }
  if (template.startsWith("/_ref/clients")) {
    query.set("owner", "true");
  }
  if (template === "/_ref/dataset/size") {
    query.set("grain", "connection");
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
  if (template.includes("static-secret-credential")) {
    body = { secret: "isolation-secret" };
  }
  if (template.includes("/state") && method === "PUT") {
    body = { state: { cursor: "isolation" } };
  }
  // This backend registers a synthetic target without launching a browser.
  if (template === "/_ref/dev/playground/session") {
    body = { backend: "neko" };
  }
  const requestUri = unknown
    ? p.pendingConsent.requestUri.replace(p.pendingConsent.deviceCode, unknownTarget(p.pendingConsent.deviceCode))
    : p.pendingConsent.requestUri;
  if (template === "/consent/review" || template === "/consent/approve" || template === "/consent/deny") {
    body = { request_uri: requestUri };
    echo = requestUri;
  }
  if (template === "/device/approve" || template === "/device/deny") {
    body = { user_code: unknown ? unknownTarget(ids.userCode as string) : ids.userCode };
    echo = String(body.user_code);
  }
  if (template === "/device") {
    query.set("user_code", unknown ? unknownTarget(ids.userCode as string) : (ids.userCode as string));
    echo = query.get("user_code") as string;
  }
  if (template === "/consent") {
    query.set("request_uri", requestUri);
    echo = requestUri;
  }
  if (template === "/_ref/web-push/subscriptions" && method === "DELETE") {
    body = { endpoint: unknown ? unknownTarget(p.pushEndpoint) : p.pushEndpoint };
  }
  return {
    echo,
    init: { method, ...(body ? { body } : {}), headers: { "X-PDPP-Collector-Protocol": p.collector.protocolVersion } },
    path: query.size ? `${path}?${query}` : path,
  };
}

function targetReason(template: string): string {
  if (template.includes("/_ref/inbox/") || template.endsWith("/interaction")) {
    return "the real B run is finished and has no pending runtime interaction; this row measures the no-pending branch, not an active inbox response";
  }
  if (template === "/_ref/provider-auth/callback") {
    return "no natural B callback target: these fixtures use a static-secret connector and have no pending provider OAuth state; the callback's missing-state branch is compared";
  }
  if (template.includes("cimd-client-documents") || template.includes("client-metadata")) {
    return "no natural person-owned target: client identity documents have no owner column; seed a separate document made for each person's client";
  }
  if (template.includes(":connectorId")) {
    return "no natural B target: connector names are shared catalog ids; the route resolves the caller's own connection, so all three requests use the same catalog id";
  }
  if (template.includes("/consent-client-logos/")) {
    return "no natural B target: logos are public cached assets with no person owner; there is no person-owned logo key to seed";
  }
  if (template.startsWith("/device")) {
    return "no natural owned B target: a pending device authorization has no owner until approval; use the real pending request made for B's device";
  }
  if (template.includes(":")) {
    return "B's real target and the unknown target are compared";
  }
  return "no natural target id: this endpoint has no existing-object selector; compare the caller's same operation and scan the result for B's seeded objects";
}

type OwnControlProof = "returned-own-thing" | "bodyless-selected-id";

function proveOwnControl(
  mine: ActorResponse,
  own: Targets,
  other: Targets,
  ownRequest: ReturnType<typeof request>
): OwnControlProof | null {
  if (mine.status < 200 || mine.status >= 300) {
    return null;
  }
  const ownMarkers = own.needles.filter((needle) => !other.needles.includes(needle));
  if (ownMarkers.some((needle) => containsTarget(mine.text, needle))) {
    return "returned-own-thing";
  }
  if (mine.text.length > 0) {
    return null;
  }
  // These four routes have bodyless 2xx controls: DELETE /_ref/connections/:connectorInstanceId/schedule,
  // DELETE /oauth/register/:clientId, POST /owner/bearers/:publicId/revoke, and
  // POST /owner/sessions/:publicId/revoke. Their requests select A's seeded id.
  const selectedOwnId = ownMarkers.some(
    (needle) =>
      ownRequest.path.includes(encodeURIComponent(needle)) ||
      JSON.stringify(ownRequest.init.body ?? "").includes(needle)
  );
  return selectedOwnId ? "bodyless-selected-id" : null;
}

export async function runIsolationRow(world: PeopleWorld, key: string): Promise<IsolationRow> {
  const family = routeFamily(key);
  const [listener, method, template] = key.split(" ") as [string, string, string];
  if (listener === "RS") {
    return { family, key, reason: RS_REASON, result: "not-reachable" };
  }
  const noAccess = unavailable(template);
  if (noAccess) {
    return { family, key, reason: noAccess, result: "not-reachable" };
  }
  const a = actAs(world, personActor(world, "A"));
  const other = await targets(world, "B", template);
  const own = await targets(world, "A", template);
  const foreignRequest = request(template, method, world.people.B, other.ids, false);
  const absentRequest = request(template, method, world.people.B, other.ids, true);
  const ownRequest = request(template, method, world.people.A, own.ids, false);
  // Same caller in all three requests. Mutations cannot destroy a later row:
  // the runner supplies a fresh world for each row.
  async function send(selected: ReturnType<typeof request>) {
    if (SESSION_ENDING.test(template)) {
      const cookie = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
      return a.as(selected.path, { ...selected.init, headers: { ...selected.init.headers, Cookie: cookie } });
    }
    return a.as(selected.path, selected.init);
  }
  const absent = await send(absentRequest);
  const foreign = await send(foreignRequest);
  const mine = await send(ownRequest);
  const statuses = [mine.status, foreign.status, absent.status];
  if (
    foreign.status === 401 &&
    absent.status === 401 &&
    mine.status === 401 &&
    CREDENTIAL_REFUSAL.test(foreign.text) &&
    sameRefusal(foreign, absent, foreignRequest.echo, absentRequest.echo)
  ) {
    return {
      family,
      key,
      reason: "person session is refused by this route's credential check (three requests returned 401)",
      result: "not-reachable",
      statuses,
    };
  }
  const leaked =
    foreign.status < 400 &&
    other.needles.some((needle) => !own.needles.includes(needle) && containsTarget(foreign.text, needle));
  const equal = sameRefusal(foreign, absent, foreignRequest.echo, absentRequest.echo);
  const red = leaked || !equal;
  const controlProof = proveOwnControl(mine, own, other, ownRequest);
  const controlProven = controlProof !== null;
  let result: IsolationStatus = "unproven";
  if (controlProven) {
    result = red ? "red" : "green";
  }
  if (process.env.PEOPLE_ISOLATION_DEBUG && red) {
    console.log("ISOLATION_DIFF", key, JSON.stringify({ absent: absent.body, foreign: foreign.body, mine: mine.body }));
  }
  let reason = "identical normalized replies";
  if (leaked) {
    reason = "response contains B's seeded thing";
  } else if (!equal) {
    reason = "response differs from the unknown-id response";
  }
  if (!controlProven) {
    reason = mine.status >= 400
      ? `A's own control failed with ${mine.status}`
      : "A's own control did not return A's seeded thing";
  }
  return {
    family,
    key,
    reason: `${reason}; ${targetReason(template)}${controlProof === "bodyless-selected-id" ? "; A's bodyless 2xx control selected A's seeded id" : ""}`,
    result,
    statuses,
    ...(red ? { leak: leaked ? ("content" as const) : ("existence" as const) } : {}),
  };
}

export function assertResourceServerTripwire(reply: ActorResponse): void {
  const message = "re-run the 122 resource-server rows as a person";
  assert.equal(reply.status, 401, message);
  assert.ok(reply.text.includes("Missing Bearer token"), message);
}
