// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import "./helpers/configured-console-origin.ts";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalConnectorKeyFromManifest } from "../server/connector-key.ts";
import { encodeHostedMcpSelection, encodeHostedMcpStreamSelection, hostedMcpSourceKey } from "../server/hosted-mcp-selection.ts";
import { computeHostedMcpDecisionDigest } from "../server/routes/as-consent-ui-helpers.ts";
import { startServer } from "../server/index.ts";
import { basicIntrospectionAuthorization } from "../server/introspection-http.ts";
import { closePostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { bindHostedMcpConsentChallenge } from "./helpers/hosted-mcp-consent-challenge.ts";
import { TEST_INTROSPECTION_SERVER_OPTS, TEST_RS_INTROSPECTION_CREDENTIALS } from "./helpers/introspection-test-credentials.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

const REFERENCE_IMPL_DIR = join(__dirname, "..");

export const INTROSPECTION_AUTHORIZATION = basicIntrospectionAuthorization(TEST_RS_INTROSPECTION_CREDENTIALS);

export interface CloseableTestServer {
  readonly asPort: number;
  readonly asServer: { closeAllConnections?: () => void; close: (callback: () => void) => void };
  readonly rsPort: number;
  readonly rsServer: { closeAllConnections?: () => void; close: (callback: () => void) => void };
  readonly schedulerManager?: { stop?: () => void } | null;
}

export async function closeServer(server: CloseableTestServer): Promise<void> {
  server.schedulerManager?.stop?.();
  server.asServer.closeAllConnections?.();
  server.rsServer.closeAllConnections?.();
  await Promise.allSettled([
    new Promise<void>((resolve) => server.asServer.close(() => resolve())),
    new Promise<void>((resolve) => server.rsServer.close(() => resolve())),
  ]);
}

export interface JsonResponse {
  readonly body: Record<string, unknown>;
  readonly resp: Response;
  readonly status: number;
}

export async function fetchJson(url: string | URL, opts: RequestInit = {}): Promise<JsonResponse> {
  const resp = await fetch(url, opts);
  const body = (await resp.json()) as Record<string, unknown>;
  return { body, resp, status: resp.status };
}

export async function introspectAccessToken(asUrl: string, token: string): Promise<Record<string, unknown>> {
  const response = await fetchJson(`${asUrl}/introspect`, {
    body: new URLSearchParams({ token }).toString(),
    headers: {
      Authorization: INTROSPECTION_AUTHORIZATION,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    method: "POST",
  });
  assert.equal(response.status, 200);
  return response.body;
}

export async function reviewConsent(
  asUrl: string,
  requestUri: string,
  subjectId = "owner_local",
  authorization?: string,
  cookie?: string
): Promise<string> {
  const response = await fetch(`${asUrl}/consent/review`, {
    body: JSON.stringify({ request_uri: requestUri, subject_id: subjectId }),
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(authorization ? { Authorization: authorization } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    method: "POST",
  });
  const body = (await response.json()) as { approval_review?: unknown; approval_review_revision?: unknown };
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.ok(body.approval_review && typeof body.approval_review === "object");
  assert.equal(typeof body.approval_review_revision, "string");
  return body.approval_review_revision as string;
}

export function mustExist<T>(value: T | null | undefined, description: string): T {
  assert.ok(value, description);
  return value;
}

export function stringField(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  assert.equal(typeof value, "string", `${field} must be a string`);
  return value as string;
}

export function resultOf(response: JsonResponse): Record<string, unknown> {
  const { result } = response.body;
  assert.ok(result && typeof result === "object", "response body must carry a result object");
  return result as Record<string, unknown>;
}

export function errorOf(response: JsonResponse): Record<string, unknown> {
  const { error } = response.body;
  assert.ok(error && typeof error === "object", "response body must carry an error object");
  return error as Record<string, unknown>;
}

interface SchemaStreamRow extends Record<string, unknown> {
  source: {
    connector_id: string | null;
    connector_key: string | null;
    connection_id: string | null;
    [key: string]: unknown;
  };
}

export function schemaStreamRows(schemaBody: Record<string, unknown>): SchemaStreamRow[] {
  const data = (schemaBody.data ?? schemaBody) as Record<string, unknown>;
  if (Array.isArray(data.streams)) {
    return data.streams as SchemaStreamRow[];
  }
  const connectors = (Array.isArray(data.connectors) ? data.connectors : []) as Record<string, unknown>[];
  return connectors.flatMap((connector) => {
    const streams = (Array.isArray(connector?.streams) ? connector.streams : []) as Record<string, unknown>[];
    return streams.map((stream) => {
      const streamSource = (stream?.source && typeof stream.source === "object" ? stream.source : {}) as Record<
        string,
        unknown
      >;
      const connectorSource = (
        connector?.source && typeof connector.source === "object" ? connector.source : {}
      ) as Record<string, unknown>;
      const grantedConnections =
        ((streamSource.granted_connections ?? stream?.granted_connections) as
          | Array<{ connection_id?: string }>
          | undefined) ?? [];
      const connectorGrantedConnections =
        (connector?.granted_connections as Array<{ connection_id?: string }> | undefined) ?? [];
      return {
        ...stream,
        source: {
          ...connectorSource,
          ...streamSource,
          connection_id:
            (streamSource.connection_id as string | undefined) ??
            (stream?.connection_id as string | undefined) ??
            grantedConnections[0]?.connection_id ??
            connectorGrantedConnections[0]?.connection_id ??
            null,
          connector_id:
            (streamSource.connector_id as string | undefined) ??
            (connector?.connector_id as string | undefined) ??
            (connector?.connector_key as string | undefined) ??
            null,
          connector_key:
            (streamSource.connector_key as string | undefined) ??
            (connector?.connector_key as string | undefined) ??
            (connector?.connector_id as string | undefined) ??
            null,
        },
      } as SchemaStreamRow;
    });
  });
}

export function structuredContentData(result: Record<string, unknown>): Record<string, unknown> {
  const structuredContent = result.structuredContent as Record<string, unknown>;
  return structuredContent.data as Record<string, unknown>;
}

interface GrantPackageMember extends Record<string, unknown> {
  connection_id: string | null;
  grant: {
    streams: Array<{ name: string; [key: string]: unknown }>;
    source: { id?: string; [key: string]: unknown };
    [key: string]: unknown;
  };
  grant_id: string;
  grant_storage_binding: {
    connector_id?: string;
    connector_instance_id?: string;
  } | null;
  package_id: string;
  source: Record<string, unknown> | null;
  token: string;
}

export interface GrantPackageAccess extends Record<string, unknown> {
  members: GrantPackageMember[];
  package: Record<string, unknown>;
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export interface ConnectorManifest {
  connector_id: string;
  connector_key?: string;
  streams: Array<{ name: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

export function publicSourceIdForManifest(manifest: ConnectorManifest): string {
  const declaration = manifest.source_declaration;
  if (declaration && typeof declaration === "object") {
    const { source } = declaration as Record<string, unknown>;
    if (source && typeof source === "object") {
      const sourceId = (source as Record<string, unknown>).id;
      if (typeof sourceId === "string") {
        return sourceId;
      }
    }
  }
  try {
    return new URL(manifest.connector_id).href;
  } catch {
    return `https://registry.pdpp.dev/connectors/${encodeURIComponent(manifest.connector_id)}`;
  }
}

// Register a first-party connector fixture with the AS using its canonical
// short connector key (e.g. `spotify`, `github`). The fixture manifests on
// disk still ship URL-shaped `connector_id` values for catalog purposes, but
// the AS storage and the hosted MCP picker key everything by canonical
// connector key now that `canonicalize-connector-keys` has landed. Returning
// the manifest with `connector_id` rewritten to canonical form lets test
// callers reference `manifest.connector_id` and naturally see the same
// identifier the picker renders, the spine event records, and the AS
// validator accepts — without each test re-deriving the canonical key.
function canonicalizeManifestForRegistration(manifest: ConnectorManifest): ConnectorManifest {
  const canonical = canonicalConnectorKeyFromManifest(manifest);
  if (!canonical || canonical === manifest.connector_id) {
    return manifest;
  }
  return { ...manifest, connector_id: canonical };
}

async function registerFirstPartyConnectorFixture(asUrl: string, fixtureName: string): Promise<ConnectorManifest> {
  const raw = JSON.parse(readFileSync(join(REFERENCE_IMPL_DIR, `fixtures/seed-manifests/${fixtureName}.json`), "utf8"));
  const manifest = canonicalizeManifestForRegistration(raw);
  const { status } = await fetchJson(`${asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(status, 201);
  return manifest;
}

export async function registerSpotify(asUrl: string): Promise<ConnectorManifest> {
  return registerFirstPartyConnectorFixture(asUrl, "spotify");
}

export async function registerGithub(asUrl: string): Promise<ConnectorManifest> {
  return registerFirstPartyConnectorFixture(asUrl, "github");
}

export function defaultHostedInstanceId(connectorId: string): string {
  return `cin_hosted_${connectorId}`;
}

export async function seedDefaultHostedInstance(manifest: ConnectorManifest): Promise<string> {
  const connectorInstanceId = defaultHostedInstanceId(manifest.connector_id);
  const now = new Date().toISOString();
  await createRequestConnectorInstanceStore().upsert({
    connectorId: manifest.connector_id,
    connectorInstanceId,
    createdAt: now,
    displayName: `${manifest.connector_id} test account`,
    ownerSubjectId: "owner_local",
    sourceBinding: { fixture: connectorInstanceId },
    sourceBindingKey: connectorInstanceId,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
  return connectorInstanceId;
}

export async function registerAuthorizedSpotify(asUrl: string): Promise<ConnectorManifest> {
  const manifest = await registerSpotify(asUrl);
  await seedDefaultHostedInstance(manifest);
  return manifest;
}

export async function registerAuthorizedGithub(asUrl: string): Promise<ConnectorManifest> {
  const manifest = await registerGithub(asUrl);
  await seedDefaultHostedInstance(manifest);
  return manifest;
}

export interface RegisteredClient {
  client_id: string;
  client_secret?: string;
  [key: string]: unknown;
}

export async function registerAuthCodeClient(asUrl: string, opts: { refreshToken?: boolean } = {}): Promise<RegisteredClient> {
  const grantTypes = opts.refreshToken === false ? ["authorization_code"] : ["authorization_code", "refresh_token"];
  const { status, body } = await fetchJson(`${asUrl}/oauth/register`, {
    body: JSON.stringify({
      application_type: "web",
      client_name: "Hosted MCP test client",
      grant_types: grantTypes,
      redirect_uris: ["https://client.example/callback"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(status, 201);
  assert.equal(body.token_endpoint_auth_method, "none");
  assert.deepEqual(body.grant_types, grantTypes);
  assert.deepEqual(body.response_types, ["code"]);
  for (const field of ["client_uri", "logo_uri", "policy_uri", "tos_uri"]) {
    assert.equal(
      Object.hasOwn(body, field),
      false,
      `unset optional DCR metadata field ${field} must be omitted, not null`
    );
  }
  return body as RegisteredClient;
}

/**
 * Stamps the approval binding onto a hand-built picker form. `sources` is the
 * decision the SERVER is expected to resolve — for a submission carrying
 * orphaned or duplicate entries, that is deliberately not the same as what
 * the form contains, which is the point: the digest binds what would actually
 * be granted, not what was posted.
 */
export function appendDecisionDigest(
  params: URLSearchParams,
  {
    clientId,
    accessMode = "continuous",
    sources,
  }: {
    clientId: string;
    accessMode?: string;
    sources: Array<{ connectorId: string; connectionId?: string | null; streamNames: string[] }>;
  }
): URLSearchParams {
  params.append(
    "decision_digest",
    computeHostedMcpDecisionDigest({
      accessMode,
      clientId,
      grantExpiry: "",
      sources: sources.map(({ connectorId, connectionId = null, streamNames }) => ({
        sourceKey: hostedMcpSourceKey({ connectionId, connectorId }),
        streamNames: [...streamNames].sort(),
      })),
    })
  );
  return params;
}

export async function issueOwnerToken(asUrl: string): Promise<string> {
  const clientId = "pdpp_cli";
  const { body: device } = await fetchJson(`${asUrl}/oauth/device_authorization`, {
    body: new URLSearchParams({ client_id: clientId }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });

  const approveResp = await fetch(`${asUrl}/device/approve`, {
    body: new URLSearchParams({
      user_code: stringField(device, "user_code"),
    }).toString(),
    headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.equal(approveResp.status, 200);

  const { body: tokenBody } = await fetchJson(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: clientId,
      device_code: stringField(device, "device_code"),
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  return stringField(tokenBody, "access_token");
}

interface OauthCodeFlowResult {
  accessToken: string;
  code: string;
  expiresIn: number | null;
  grantId: string | undefined;
  refreshToken: string | null;
}

export async function prepareOauthCodeFlow({
  asUrl,
  accessMode = "continuous",
  client,
  instanceIds,
  manifest,
  mcpResource,
}: {
  asUrl: string;
  accessMode?: "continuous" | "single_use";
  client: RegisteredClient;
  /** The accounts that the app names in its request, on every stream. */
  instanceIds?: string[];
  manifest: ConnectorManifest;
  mcpResource?: string | undefined;
}): Promise<{ code: string; verifier: string }> {
  const verifier = randomBytes(32).toString("base64url");
  const clientMetadata = client.metadata as { redirect_uris?: unknown } | undefined;
  const redirectUri =
    Array.isArray(clientMetadata?.redirect_uris) && typeof clientMetadata.redirect_uris[0] === "string"
      ? clientMetadata.redirect_uris[0]
      : "https://client.example/callback";
  const authorizeUrl = new URL(`${asUrl}/oauth/authorize`);
  authorizeUrl.searchParams.set("client_id", client.client_id);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("state", "state-123");
  authorizeUrl.searchParams.set("code_challenge", pkceChallenge(verifier));
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  if (mcpResource) {
    authorizeUrl.searchParams.set("resource", mcpResource);
  }
  authorizeUrl.searchParams.set(
    "authorization_details",
    JSON.stringify(
      hostedMcpAuthorizationDetails(manifest, accessMode).map((detail) =>
        instanceIds
          ? {
              ...detail,
              streams: (detail.streams as Record<string, unknown>[]).map((stream) => ({
                ...stream,
                instance_ids: instanceIds,
              })),
            }
          : detail
      )
    )
  );

  const authorizeResp = await fetch(authorizeUrl, { redirect: "manual" });
  assert.equal(authorizeResp.status, 302);
  const consentUrl = new URL(
    mustExist(authorizeResp.headers.get("location"), "authorize redirect must carry a Location header"),
    asUrl
  );
  const requestUri = mustExist(consentUrl.searchParams.get("request_uri"), "consent redirect must carry request_uri");
  const reviewRevision = await reviewConsent(asUrl, requestUri);
  const approveResp = await fetch(`${asUrl}/consent/approve`, {
    body: new URLSearchParams({ approval_review_revision: reviewRevision, confirm_reviewed_decision: "1", request_uri: requestUri }).toString(),
    headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
    redirect: "manual",
  });
  assert.equal(approveResp.status, 302, await approveResp.clone().text());
  const callback = new URL(
    mustExist(approveResp.headers.get("location"), "approve redirect must carry a Location header")
  );
  assert.equal(callback.origin, new URL(redirectUri).origin);
  assert.equal(callback.searchParams.get("state"), "state-123");
  assert.equal(callback.searchParams.has("access_token"), false);
  assert.equal(callback.searchParams.has("grant"), false);
  return {
    code: mustExist(callback.searchParams.get("code"), "callback must carry an authorization code"),
    verifier,
  };
}

export async function completeOauthCodeFlow({
  asUrl,
  accessMode = "continuous",
  client,
  manifest,
  mcpResource,
}: {
  asUrl: string;
  accessMode?: "continuous" | "single_use";
  client: RegisteredClient;
  manifest: ConnectorManifest;
  mcpResource?: string | undefined;
}): Promise<OauthCodeFlowResult> {
  const clientMetadata = client.metadata as { redirect_uris?: unknown } | undefined;
  const redirectUri =
    Array.isArray(clientMetadata?.redirect_uris) && typeof clientMetadata.redirect_uris[0] === "string"
      ? clientMetadata.redirect_uris[0]
      : "https://client.example/callback";
  const { code, verifier } = await prepareOauthCodeFlow({ accessMode, asUrl, client, manifest, mcpResource });

  const { status, body } = await fetchJson(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.equal(status, 200);
  assert.equal(body.token_type, "Bearer");
  assert.ok(body.access_token);
  return {
    accessToken: stringField(body, "access_token"),
    code,
    expiresIn: typeof body.expires_in === "number" ? body.expires_in : null,
    grantId: body.grant_id as string | undefined,
    refreshToken: (body.refresh_token as string | undefined) || null,
  };
}

export function hostedMcpAuthorizationDetails(
  manifest: ConnectorManifest,
  accessMode: "continuous" | "single_use" = "continuous"
): Record<string, unknown>[] {
  return [
    {
      access_mode: accessMode,
      purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
      purpose_description: "Use PDPP data through hosted MCP.",
      source: { id: publicSourceIdForManifest(manifest) },
      streams: [{ fields: ["*"], name: "*" }],
      type: "https://pdpp.dev/data-access",
    },
  ];
}

// Drive the multi-source hosted-MCP consent flow end-to-end:
//   1. Register multiple connectors with the AS.
//   2. Open the picker branch (GET /oauth/authorize without
//      authorization_details) and follow its 302 to the console consent
//      challenge.
//   3. Fetch the challenge's JSON render model and approve every stream of
//      every eligible source, posting the decision to the accept route with a
//      `decision_digest` computed over exactly what was approved.
//   4. Read the client callback out of the accept response and capture the
//      package code.
//   5. Exchange the code for a `grant_package_id`-bearing access token at
//      /oauth/token, including a refresh token.
//
// Steps 2-3 used to read the picker HTML and post the picker form. The consent
// UI now lives in the console, so the same whole-source approval is expressed
// against the challenge model instead. What the helper GUARANTEES is unchanged:
// every registered source must be published as its own row keyed by an opaque
// selection value, and approving them all must mint exactly one package.
//
// Returns the access token, refresh token, package id, and PKCE artefacts so
// the caller can drive /mcp under the package bearer and exercise refresh
// against the same package.
interface MultiSourcePackageFlowResult {
  accessToken: string;
  packageId: string;
  refreshToken: string | null;
  /** The whole token reply the app received. */
  reply: Record<string, unknown>;
  state: string;
  verifier: string;
}

export async function completeMultiSourcePackageFlow({
  asUrl,
  client,
  connectorIds,
  selectedFields,
  resource,
  submittedResource,
}: {
  asUrl: string;
  client: RegisteredClient;
  connectorIds: string[];
  selectedFields?: (source: PickerConsentSource) => string[];
  resource?: string;
  submittedResource?: string;
}): Promise<MultiSourcePackageFlowResult> {
  const verifier = randomBytes(32).toString("base64url");
  const state = "pkg-state-456";
  const codeChallenge = pkceChallenge(verifier);

  // No `authorization_details` and no `connector_id` → the AS parks the
  // request under a consent challenge and hands the decision to the console.
  const challenge = await startPickerConsentChallenge({
    asUrl,
    clientId: client.client_id,
    codeChallenge,
    state,
    ...(resource ? { resource } : {}),
  });
  const model = await fetchPickerConsentModel(asUrl, challenge);

  // The model MUST NOT publish raw `connector:<url>` selection values: that
  // shape collapsed when split at the first `:`. Each row must carry the
  // structured selection encoding instead, and the URL-shaped connector id
  // MUST appear only in human-facing labels, never as the submitted value.
  for (const source of model.sources) {
    assert.ok(
      !source.selectionValue.startsWith("connector:"),
      "the model MUST NOT publish raw connector:<id> selection values"
    );
    assert.ok(
      !source.selectionValue.startsWith("connection:"),
      "the model MUST NOT publish raw connection:<id>:<id> selection values"
    );
  }
  const selectionValues = new Set(model.sources.map((source) => source.selectionValue));
  for (const id of connectorIds) {
    const encoded = encodeHostedMcpSelection({ connectionId: defaultHostedInstanceId(id), connectorId: id });
    assert.ok(selectionValues.has(encoded), `model should advertise the opaque selection for ${id}`);
  }

  // POST the multi-source approval the way the console does. Owner auth is
  // disabled for tests (`ownerAuthPassword: ''`), so `requireOwnerSession` and
  // `requireCsrf` are no-ops and the decision goes through without a session
  // cookie.
  //
  // The picker makes source selection derive from checked streams. This helper
  // mirrors an explicit whole-source approval by submitting every child stream
  // for every eligible source; tests for narrowing build their own decision
  // instead of going through this helper.
  const chosen = everyPickerConsentSource(model);
  const streamFields = selectedFields && Object.fromEntries(
    chosen.flatMap(({ source, streams }) => streams.map((stream) => [stream.id, selectedFields(source)]))
  );
  const approve = await postPickerConsentChallenge(
    asUrl,
    challenge,
    "accept",
    {
      ...pickerConsentAcceptBody({ chosen, clientId: client.client_id, model, ...(streamFields ? { streamFields } : {}) }),
      ...(submittedResource ? { resource: submittedResource } : {}),
    }
  );
  if (approve.status !== 200) {
    assert.fail(`expected approval, got ${approve.status}: ${JSON.stringify(approve.body)}`);
  }
  const callback = new URL(stringField(approve.body, "redirect_url"));
  assert.equal(callback.origin, "https://client.example");
  assert.equal(callback.searchParams.get("state"), state);
  const code = mustExist(callback.searchParams.get("code"), "callback must carry an authorization code");

  const { status, body } = await fetchJson(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: "https://client.example/callback",
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.equal(status, 200);
  assert.equal(body.token_type, "Bearer");
  assert.equal(Number.isInteger(body.expires_in), true);
  assert.ok((body.expires_in as number) > 0);
  assert.ok((body.expires_in as number) <= 600, "refresh-capable package access token is short-lived");
  assert.ok(body.access_token);
  assert.ok(body.grant_package_id, "multi-source approval issues a package-bound token");
  assert.equal(body.grant_id, undefined, "package tokens MUST NOT carry a child grant_id at the OAuth surface");

  return {
    accessToken: stringField(body, "access_token"),
    packageId: stringField(body, "grant_package_id"),
    refreshToken: (body.refresh_token as string | undefined) || null,
    reply: body,
    state,
    verifier,
  };
}

export async function postMcpJson(
  rsUrl: string,
  token: string,
  message: Record<string, unknown>,
  path = "/mcp"
): Promise<JsonResponse> {
  const resp = await fetch(`${rsUrl}${path}`, {
    body: JSON.stringify(message),
    headers: {
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  const body = (await resp.json()) as Record<string, unknown>;
  return { body, resp, status: resp.status };
}

export async function postMcpWithHostHeader({
  rsPort,
  token,
  host,
  message,
}: {
  rsPort: number;
  token: string;
  host: string;
  message: Record<string, unknown>;
}): Promise<{ status: number | undefined; body: string }> {
  return await new Promise((resolve, reject) => {
    const body = JSON.stringify(message);
    const req = http.request(
      {
        headers: {
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "Content-Length": Buffer.byteLength(body),
          "Content-Type": "application/json",
          Host: host,
        },
        hostname: "localhost",
        method: "POST",
        path: "/mcp",
        port: rsPort,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => resolve({ body: text, status: res.statusCode }));
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * The PostgreSQL runner provides one database per test file. The test-database guard requires an empty database at
 * startup, so each PostgreSQL case empties the owner tables before it lets go of the pool.
 */
export async function releasePostgresTestDatabase() {
  try {
    await postgresQuery("TRUNCATE connectors, connector_instances, grants, records, connector_state CASCADE");
  } finally {
    await closePostgresStorage();
  }
}

export function startOpenTestServer(postgresUrl?: string): Promise<CloseableTestServer> {
  return startServer({
    asPort: 0,
    dbPath: ":memory:",
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
    ...(postgresUrl ? { databaseUrl: postgresUrl, reconcilePolyfillManifests: false, storageBackend: "postgres" } : {}),
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });
}

export async function fetchProtectedResourceMetadata(url: string): Promise<Record<string, unknown>> {
  const { status, body } = await fetchJson(url);
  assert.equal(status, 200);
  return body;
}

// ─── Driving the picker branch after the console handoff ────────────────────
//
// `GET /oauth/authorize` with no `authorization_details` and no `connector_id`
// used to render the picker as HTML. It now parks the request under an opaque
// `cc_...` challenge and 302s the owner to the console, which fetches a JSON
// render model and posts the decision back. Every test below that once read
// the picker HTML reads that model instead: the same facts, resolved by the
// same server helpers, with the rendering moved out of the AS.
//
// The narrow, typed helpers live here (before their first use) because they
// serve tests across the whole file; the seven `consent challenge` tests at the
// bottom keep their own copies of the same idiom.

/** Opens the picker branch and returns the consent challenge id it parks. */
export async function startPickerConsentChallenge({
  asUrl,
  clientId,
  redirectUri = "https://client.example/callback",
  state,
  codeChallenge,
  resource,
}: {
  asUrl: string;
  clientId: string;
  redirectUri?: string;
  state: string;
  codeChallenge?: string;
  resource?: string;
}): Promise<string> {
  const authorizeUrl = new URL(`${asUrl}/oauth/authorize`);
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set(
    "code_challenge",
    codeChallenge ?? pkceChallenge(randomBytes(32).toString("base64url"))
  );
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  if (resource) {
    authorizeUrl.searchParams.set("resource", resource);
  }

  const resp = await fetch(authorizeUrl, { redirect: "manual" });
  assert.equal(resp.status, 302, "the picker branch hands the decision to the console");
  const location = new URL(mustExist(resp.headers.get("location"), "handoff must carry a Location header"));
  return mustExist(location.searchParams.get("challenge"), "the handoff must name a consent challenge");
}

interface PickerConsentStream extends Record<string, unknown> {
  fields: ConsentChallengeModelStream["fields"];
  fieldsTotal: number;
  id: string;
  label: string;
  name: string;
  selected: boolean;
  selectionValue: string;
  sentence: string;
  timePhrase?: string;
}

interface PickerConsentSource extends Record<string, unknown> {
  account: string | null;
  icon: { color: string | null; kind: string | null; svg: string | null } | null;
  id: string;
  name: string;
  selectionValue: string;
  streams: PickerConsentStream[];
}

export interface PickerConsentModel extends Record<string, unknown> {
  accessMode: { supported: string[]; value: string };
  challenge: string;
  client: {
    domain: string;
    id: string;
    logo: string | null;
    monogram: string;
    name: string;
    policyLinks: Array<{ href: string; label: string }>;
    trust: string;
  };
  grantExpiry: { defaultId: string; options: Array<{ days: number | null; id: string; label: string }> };
  purpose: { authorship?: "server"; code: string; description: string; statement?: string };
  retention: string;
  reviewDigest: string;
  sources: PickerConsentSource[];
}

export async function fetchPickerConsentModel(asUrl: string, challenge: string): Promise<PickerConsentModel> {
  const { status, body } = await fetchJson(`${asUrl}/oauth/authorize/consent-challenges/${challenge}`);
  assert.equal(status, 200, JSON.stringify(body));
  return body as unknown as PickerConsentModel;
}

/**
 * Opens the picker branch and returns the render model the console draws from.
 * The direct replacement for the old `fetchHostedMcpPickerHtml`: assertions
 * that used to read the picker HTML read this instead.
 */
export async function fetchPickerConsentModelFor({
  asUrl,
  clientId,
  redirectUri = "https://client.example/callback",
  state = "picker-model-state",
}: {
  asUrl: string;
  clientId: string;
  redirectUri?: string;
  state?: string;
}): Promise<PickerConsentModel> {
  const challenge = await startPickerConsentChallenge({ asUrl, clientId, redirectUri, state });
  return await fetchPickerConsentModel(asUrl, challenge);
}

/**
 * The console's accept body for a whole-source approval of `chosen`. The
 * `decision_digest` is the CONSOLE's commitment to what it displayed — the
 * accept route never recomputes it from the submission — so it is computed
 * here over the chosen source keys and stream names, exactly as
 * `buildHostedMcpPickerForm` does for the form path.
 */
export function pickerConsentAcceptBody({
  model,
  clientId,
  chosen,
  accessMode = "continuous",
  grantExpiry = model.grantExpiry.defaultId,
  grantExpiryZone,
  reviewDigest,
  streamFields,
}: {
  model: PickerConsentModel;
  clientId: string;
  chosen: Array<{ source: PickerConsentSource; streams: PickerConsentStream[] }>;
  accessMode?: string;
  grantExpiry?: string;
  /** The person's zone a picked day ends in, as the app's page sends it. */
  grantExpiryZone?: string;
  reviewDigest?: string;
  streamFields?: Record<string, string[]>;
}): Record<string, unknown> {
  return {
    access_mode: accessMode,
    // The console sends the person's Allow as this confirmation.
    confirm_reviewed_decision: true,
    decision_digest: computeHostedMcpDecisionDigest({
      accessMode,
      clientId,
      grantExpiry,
      grantExpiryZone: grantExpiryZone ?? null,
      sources: chosen.map(({ source, streams }) => ({
        sourceKey: source.id,
        streams: streams.map((stream) => ({
          fields: digestFieldsForSubmittedSelection(stream, streamFields?.[stream.id]),
          name: stream.name,
        })),
      })),
    }),
    grant_expiry: grantExpiry,
    ...(grantExpiryZone === undefined ? {} : { grant_expiry_zone: grantExpiryZone }),
    review_digest: reviewDigest ?? model.reviewDigest,
    source_id: chosen.map(({ source }) => source.id),
    stream: chosen.flatMap(({ streams }) => streams.map((stream) => stream.id)),
    ...(streamFields ? { stream_fields: streamFields } : {}),
  };
}

export function postPickerConsentChallenge(
  asUrl: string,
  challenge: string,
  action: "accept" | "reject",
  body: Record<string, unknown>
): Promise<JsonResponse> {
  return fetchJson(`${asUrl}/oauth/authorize/consent-challenges/${challenge}/${action}`, {
    body: JSON.stringify(body),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
}

/** Every stream of every source in the model — a whole-source approval of all. */
export function everyPickerConsentSource(
  model: PickerConsentModel
): Array<{ source: PickerConsentSource; streams: PickerConsentStream[] }> {
  return model.sources.map((source) => ({ source, streams: source.streams }));
}

// Stream-narrowing inside the hosted MCP picker.
//
// `completeMultiSourcePackageFlow` above always submits the wildcard form by
// selecting sources and explicitly submitting every stream. These tests prove
// the rest of the matrix:
//
//   - the picker renders collapsed source summaries with an owner-controllable
//     checkbox per manifest stream, and the default visual state is source
//     unchecked + child streams unchecked but enabled;
//   - the POST handler narrows a child grant when a subset of streams is
//     submitted;
//   - leaving every stream checked for a source preserves the canonical
//     wildcard so future manifest revisions extend cleanly;
//   - leaving a selected source with zero streams re-renders the picker with
//     HTML validation instead of silently dropping the source or returning JSON;

interface SourceSelection {
  connectionId?: string | null;
  connectorId: string;
  streamNames: string[];
}

export function buildHostedMcpPickerForm({
  client,
  state,
  challenge,
  sourceSelections,
  accessMode,
  grantDuration,
  grantExpiry,
}: {
  client: RegisteredClient;
  state: string;
  challenge: string;
  sourceSelections: SourceSelection[];
  accessMode?: string;
  grantDuration?: { digestTerms: { accessMode: string; grantExpiry: string; grantExpiryZone?: string }; endDate?: string; value: string; zone?: string };
  grantExpiry?: string;
}): URLSearchParams {
  const params = new URLSearchParams();
  params.append("client_id", client.client_id);
  params.append("redirect_uri", "https://client.example/callback");
  params.append("response_type", "code");
  params.append("state", state);
  params.append("code_challenge", challenge);
  params.append("code_challenge_method", "S256");
  if (typeof accessMode === "string") {
    params.append("access_mode", accessMode);
  }
  if (typeof grantExpiry === "string") {
    params.append("grant_expiry", grantExpiry);
  }
  if (grantDuration) {
    params.append("grant_duration", grantDuration.value);
    if (grantDuration.endDate !== undefined) {
      params.append("grant_end_date", grantDuration.endDate);
    }
    if (grantDuration.zone !== undefined) {
      params.append("grant_expiry_zone", grantDuration.zone);
    }
  }
  for (const { connectorId, connectionId = null, streamNames } of sourceSelections) {
    params.append("selection", encodeHostedMcpSelection({ connectionId, connectorId }));
    for (const streamName of streamNames) {
      params.append("stream", encodeHostedMcpStreamSelection({ connectionId, connectorId, streamName }));
    }
  }
  // The approval binding (spec-core.md:881-885): the picker's script writes
  // this over the exact decision the review panel displayed, and the server
  // recomputes it from the decision it independently resolves. A submission
  // without it fails closed, so every test that models a real approval must
  // carry one, exactly as a browser would.
  params.append(
    "decision_digest",
    computeHostedMcpDecisionDigest({
      accessMode: grantDuration?.digestTerms.accessMode ?? accessMode ?? "continuous",
      clientId: client.client_id,
      grantExpiry: grantDuration?.digestTerms.grantExpiry ?? grantExpiry ?? "",
      grantExpiryZone: grantDuration?.digestTerms.grantExpiryZone ?? null,
      sources: sourceSelections.map(({ connectorId, connectionId = null, streamNames }) => ({
        sourceKey: hostedMcpSourceKey({ connectionId, connectorId }),
        streamNames: [...streamNames].sort(),
      })),
    })
  );
  return params;
}

export async function exchangePackageCode({
  asUrl,
  params,
}: {
  asUrl: string;
  client: RegisteredClient;
  params: URLSearchParams;
}): Promise<Response> {
  await bindHostedMcpConsentChallenge(asUrl, params);
  params.set("confirm_reviewed_decision", "1");
  const approveResp = await fetch(`${asUrl}/oauth/authorize/mcp-package`, {
    body: params.toString(),
    headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
    redirect: "manual",
  });
  return approveResp;
}

export interface ConsentChallengeModelStream {
  fields: Array<{ description?: string; name: string; required: boolean }>;
  fieldsTotal: number;
  id: string;
  label: string;
  name: string;
  selected: boolean;
  selectionValue: string;
  sentence: string;
  timePhrase?: string;
}

export function digestFieldsForSubmittedSelection(
  stream: ConsentChallengeModelStream,
  submittedFields: string[] | undefined
): string[] | null {
  if (!submittedFields) {
    return null;
  }
  return [
    ...new Set([
      ...submittedFields,
      ...stream.fields.filter((field) => field.required).map((field) => field.name),
    ]),
  ].sort();
}
