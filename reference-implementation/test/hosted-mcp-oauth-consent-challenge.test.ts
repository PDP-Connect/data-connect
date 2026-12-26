// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import "./helpers/configured-console-origin.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { approvalNotConfirmed } from "../server/approval-confirmation.ts";
import { countGrantPackagesForOwner, getGrantPackageAccess } from "../server/auth.ts";
import { closeDb, getDb } from "../server/db.ts";
import { closePostgresStorage, getPostgresPool, postgresQuery } from "../server/postgres-storage.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { hostedMcpSourceKey } from "../server/hosted-mcp-selection.ts";
import { scopeFieldsInputName, scopeSinceInputName, scopeUntilInputName } from "../server/hosted-mcp-stream-scope.ts";
import { computeHostedMcpDecisionDigest } from "../server/routes/as-consent-ui-helpers.ts";
import { startServer } from "../server/index.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { bindHostedMcpConsentChallenge } from "./helpers/hosted-mcp-consent-challenge.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import {
  buildHostedMcpPickerForm,
  closeServer,
  completeMultiSourcePackageFlow,
  completeOauthCodeFlow,
  digestFieldsForSubmittedSelection,
  fetchJson,
  fetchProtectedResourceMetadata,
  mustExist,
  pkceChallenge,
  postMcpJson,
  prepareOauthCodeFlow,
  registerAuthCodeClient,
  registerAuthorizedGithub,
  registerAuthorizedSpotify,
  seedDefaultHostedInstance,
  startOpenTestServer,
  stringField,
  type CloseableTestServer,
  type ConnectorManifest,
  type ConsentChallengeModelStream,
  type JsonResponse,
  type RegisteredClient,
} from "./hosted-mcp-oauth.fixture.ts";
import { scopeFor } from "./helpers/scope-for.ts";

// ─── Consent challenge API (console-rendered consent screen) ────────────────
//
// `GET /oauth/authorize` no longer renders the picker HTML for the hosted-MCP
// branch. It parks the authorize params under an opaque `cc_...` challenge id
// and redirects the owner to the console, which fetches a JSON render model
// and posts the decision back. The tests below drive that handoff end to end.

/** A ChatGPT-shaped authorize request for the hosted-MCP picker branch: no
 * `authorization_details` and no `connector_id`, so the owner picks. */
/**
 * The registered redirect for these clients, and one FIXED PKCE verifier for
 * the whole challenge-flow group.
 *
 * Fixed rather than per-call because a test that completes the flow has to
 * present the matching verifier at the token endpoint, and a helper that
 * generated one internally left no way to. PKCE's security property is that
 * the verifier never leaves the client; a constant in a test file is a client
 * that keeps its secret perfectly well.
 */
const HOSTED_MCP_REDIRECT_URI = "https://client.example/callback";

const consentChallengeVerifier = "vk9Xr2Lt7QpZ3mNb8sYd1FhJ4cWa6TgE0uKiOvRxSzB";

function hostedMcpAuthorizeUrl(asUrl: string, client: RegisteredClient, state: string): URL {
  const url = new URL(`${asUrl}/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", client.client_id);
  url.searchParams.set("redirect_uri", HOSTED_MCP_REDIRECT_URI);
  url.searchParams.set("code_challenge", pkceChallenge(consentChallengeVerifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", `${asUrl}/mcp`);
  url.searchParams.set("state", state);
  url.searchParams.set("ui_locales", "en-US");
  return url;
}

interface ConsentChallengeModelSource {
  account: string | null;
  icon: unknown;
  id: string;
  name: string;
  selectionValue: string;
  streams: ConsentChallengeModelStream[];
}

interface ConsentChallengeModel {
  accessMode: { supported: string[]; value: string };
  challenge: string;
  client: { domain: string; logo: string | null; monogram: string; name: string; policyLinks: unknown[]; trust: string };
  grantExpiry: { defaultId: string; options: Array<{ days: number; id: string; label: string }> };
  purpose: { authorship?: "server"; code: string; description: string; statement?: string };
  retention: string;
  reviewDigest: string;
  sources: ConsentChallengeModelSource[];
}

/** Follows the picker branch's 302 and returns the minted challenge id. */
async function startConsentChallenge(asUrl: string, client: RegisteredClient, state: string): Promise<string> {
  const resp = await fetch(hostedMcpAuthorizeUrl(asUrl, client, state), { redirect: "manual" });
  assert.equal(resp.status, 302, "the picker branch hands off to the console");
  const location = new URL(mustExist(resp.headers.get("location"), "must carry a Location header"));
  return mustExist(location.searchParams.get("challenge"), "the redirect must name a challenge");
}

async function fetchConsentChallengeModel(asUrl: string, challenge: string): Promise<ConsentChallengeModel> {
  const { status, body } = await fetchJson(`${asUrl}/oauth/authorize/consent-challenges/${challenge}`);
  assert.equal(status, 200, JSON.stringify(body));
  return body as unknown as ConsentChallengeModel;
}

/**
 * Posts a decision the way the console does. `decision_digest` is the
 * CONSOLE's commitment to what it displayed — the accept route never
 * recomputes it — so it is computed here from the chosen sources exactly as
 * `buildHostedMcpPickerForm` does for the form path.
 */
function consentChallengeAcceptBody({
  model,
  client,
  chosen,
  accessMode = "continuous",
  reviewDigest,
  streamFields,
  streamRanges,
}: {
  model: ConsentChallengeModel;
  client: RegisteredClient;
  chosen: Array<{ source: ConsentChallengeModelSource; streams: ConsentChallengeModelStream[] }>;
  accessMode?: string;
  reviewDigest?: string;
  /** Per-stream field allowlists, keyed by the model's stable stream id. */
  streamFields?: Record<string, string[]>;
  /**
   * Per-stream data time range, keyed by the model's own `stream.id`. This is
   * the DATA range (`StreamGrant.time_constraint`), not grant validity — the
   * two are orthogonal (spec-core.md:889) and `grant_expiry` above carries the
   * other one.
   */
  streamRanges?: Record<string, { since?: string; until?: string }>;
}): Record<string, unknown> {
  return {
    access_mode: accessMode,
    // The console sends the person's Allow as this confirmation.
    confirm_reviewed_decision: true,
    decision_digest: computeHostedMcpDecisionDigest({
      accessMode,
      clientId: client.client_id,
      grantExpiry: model.grantExpiry.defaultId,
      sources: chosen.map(({ source, streams }) => ({
        sourceKey: source.id,
        streams: streams.map((stream) => ({
          fields: digestFieldsForSubmittedSelection(stream, streamFields?.[stream.id]),
          name: stream.name,
          timeRange: streamRanges?.[stream.id] ?? null,
        })),
      })),
    }),
    grant_expiry: model.grantExpiry.defaultId,
    review_digest: reviewDigest ?? model.reviewDigest,
    source_id: chosen.map(({ source }) => source.id),
    stream: chosen.flatMap(({ streams }) => streams.map((stream) => stream.id)),
    ...(streamFields ? { stream_fields: streamFields } : {}),
    ...(streamRanges ? { stream_range: streamRanges } : {}),
  };
}

/**
 * The `time_constraint` the issued child grant recorded for one stream.
 *
 * Reads the PERSISTED GRANT via `getGrantPackageAccess` — the same record the
 * `/mcp` read path consults — rather than an owner-facing summary endpoint.
 * `time_constraint` is a property of the child grant's resolved stream
 * selection, stamped with the manifest's own `consent_time_field`, and this
 * asserts on what enforcement will actually honor.
 *
 * Returns null when the stream carries no bound, so "the owner chose no range"
 * and "the range was dropped on the way" stay distinguishable by the caller
 * instead of being collapsed here.
 */
async function issuedStreamTimeConstraint(
  grantPackageId: string,
  streamName: string
): Promise<{ field?: string; since?: string; until?: string } | null> {
  const access = await getGrantPackageAccess(grantPackageId);
  assert.ok(access, `package ${grantPackageId} must be readable`);
  const members = (access.members ?? []) as Record<string, unknown>[];
  assert.equal(members.length, 1, `expected exactly one child grant: ${JSON.stringify(members)}`);
  const grant = mustExist(members[0], "package must carry one member").grant as Record<string, unknown>;
  const streams = (grant.streams ?? []) as Record<string, unknown>[];
  const stream = streams.find((entry) => entry.name === streamName);
  assert.ok(stream, `the issued grant must carry stream ${streamName}: ${JSON.stringify(streams)}`);
  return (stream.time_constraint as { field?: string; since?: string; type?: string; until?: string } | null) ?? null;
}

/** The persisted field allowlist for one child-grant stream, or null for all fields. */
async function issuedStreamFields(grantPackageId: string, streamName: string): Promise<string[] | null> {
  const access = await getGrantPackageAccess(grantPackageId);
  assert.ok(access, `package ${grantPackageId} must be readable`);
  const members = (access.members ?? []) as Record<string, unknown>[];
  assert.equal(members.length, 1, `expected exactly one child grant: ${JSON.stringify(members)}`);
  const grant = mustExist(members[0], "package must carry one member").grant as Record<string, unknown>;
  const streams = (grant.streams ?? []) as Record<string, unknown>[];
  const stream = streams.find((entry) => entry.name === streamName);
  assert.ok(stream, `the issued grant must carry stream ${streamName}: ${JSON.stringify(streams)}`);
  return (stream.fields as string[] | null) ?? null;
}

function postConsentChallenge(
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

const malformedConsentRestrictions: Array<{
  name: string;
  restriction: (streamId: string) => Record<string, unknown>;
}> = [
  { name: "field map string", restriction: () => ({ stream_fields: "id" }) },
  { name: "field map array", restriction: () => ({ stream_fields: [] }) },
  { name: "field map null", restriction: () => ({ stream_fields: null }) },
  { name: "field list string", restriction: (id) => ({ stream_fields: { [id]: "id" } }) },
  { name: "field list null", restriction: (id) => ({ stream_fields: { [id]: null } }) },
  { name: "field list mixed types", restriction: (id) => ({ stream_fields: { [id]: ["id", 1] } }) },
  { name: "field list blank entry", restriction: (id) => ({ stream_fields: { [id]: [""] } }) },
  { name: "range map array", restriction: () => ({ stream_range: [] }) },
  { name: "range map null", restriction: () => ({ stream_range: null }) },
  { name: "range entry string", restriction: (id) => ({ stream_range: { [id]: "2025-01-01" } }) },
  { name: "range entry array", restriction: (id) => ({ stream_range: { [id]: [] } }) },
  { name: "numeric since", restriction: (id) => ({ stream_range: { [id]: { since: 20_250_101 } } }) },
  { name: "numeric until", restriction: (id) => ({ stream_range: { [id]: { until: 20_251_231 } } }) },
  { name: "null since", restriction: (id) => ({ stream_range: { [id]: { since: null } } }) },
  { name: "unknown field", restriction: (id) => ({ stream_fields: { [id]: ["undeclared-secret"] } }) },
  { name: "invalid date", restriction: (id) => ({ stream_range: { [id]: { since: "garbage" } } }) },
  { name: "unknown date key", restriction: (id) => ({ stream_range: { [id]: { before: "2025-01-01" } } }) },
  { name: "impossible date", restriction: (id) => ({ stream_range: { [id]: { until: "2026-02-31" } } }) },
];

// Locks the handoff itself: the picker branch must stop rendering HTML and
// instead park the request under a `cc_` challenge the console can fetch.
test("GET /oauth/authorize redirects the picker branch to the console consent challenge", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    const resp = await fetch(hostedMcpAuthorizeUrl(asUrl, client, "handoff-state"), { redirect: "manual" });

    assert.equal(resp.status, 302, "the picker branch redirects instead of rendering HTML");
    const location = new URL(mustExist(resp.headers.get("location"), "must carry a Location header"));
    assert.equal(location.host, "localhost:3000", "the owner is sent to the console");
    assert.equal(location.pathname, "/consent", "the console renders the consent screen");
    const challenge = mustExist(location.searchParams.get("challenge"), "the redirect must name a challenge");
    assert.ok(challenge.startsWith("cc_"), `challenge id must be opaque and prefixed: ${challenge}`);
  } finally {
    await closeServer(server);
  }
});

// Locks the render model contract the console draws from: client identity,
// purpose, retention, every eligible source, stable stream ids, and the
// picker's "nothing pre-selected" default.
test("the consent challenge model carries the client, purpose, retention, and every eligible source", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "model-state");

    const model = await fetchConsentChallengeModel(asUrl, challenge);

    assert.equal(model.challenge, challenge, "the model names the challenge it answers for");
    assert.equal(model.client.name, "Hosted MCP test client", "the registered client_name is displayed");
    assert.equal(model.purpose.code, "https://pdpp.dev/purpose/agent_context");
    assert.equal(model.purpose.authorship, "server");
    assert.match(String(model.purpose.statement), /^This app did not say what it wants your data for\. DataConnect recorded this purpose: /);
    assert.equal(typeof model.retention, "string");
    assert.ok(model.retention.length > 0, "retention must be a rendered sentence, not empty");
    // A dynamically registered client's name is its own claim, so the sentence says "This app" and never repeats it.
    assert.ok(
      model.retention.includes("This app") && !model.retention.includes(model.client.name),
      `retention must say "This app" for an unverified client: ${model.retention}`
    );
    assert.ok(model.sources.length >= 2, `both registered sources are eligible: ${model.sources.length}`);

    const streams = model.sources.flatMap((source) => source.streams);
    assert.ok(streams.length >= 2, `vacuity guard: the model must publish streams to check (${streams.length})`);
    for (const source of model.sources) {
      for (const stream of source.streams) {
        assert.equal(stream.selected, false, `the picker pre-selects nothing: ${stream.id}`);
        assert.equal(stream.id, `${source.id}:${stream.name}`, "stream ids are scoped to their source key");
      }
    }
  } finally {
    await closeServer(server);
  }
});

test("a consent challenge survives an AS restart over the same database", async () => {
  const dbDir = mkdtempSync(join(tmpdir(), "pdpp-consent-challenge-restart-"));
  const dbPath = join(dbDir, "reference.sqlite");
  let first: CloseableTestServer | null = null;
  let restarted: CloseableTestServer | null = null;
  try {
    first = await startServer({
      asPort: 0,
      dbPath,
      ownerAuthPassword: "",
      quiet: true,
      rsPort: 0,
      ...TEST_INTROSPECTION_SERVER_OPTS,
    });
    const firstUrl = `http://localhost:${first.asPort}`;
    await registerAuthorizedSpotify(firstUrl);
    const client = await registerAuthCodeClient(firstUrl);
    const challenge = await startConsentChallenge(firstUrl, client, "restart-state");

    await closeServer(first);
    first = null;
    closeDb();

    restarted = await startServer({
      asPort: 0,
      dbPath,
      ownerAuthPassword: "",
      quiet: true,
      rsPort: 0,
      ...TEST_INTROSPECTION_SERVER_OPTS,
    });
    const { status, body } = await fetchJson(
      `http://localhost:${restarted.asPort}/oauth/authorize/consent-challenges/${challenge}`
    );
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.challenge, challenge);
  } finally {
    if (first) await closeServer(first);
    if (restarted) await closeServer(restarted);
    closeDb();
    rmSync(dbDir, { force: true, recursive: true });
  }
});

test("an expired consent challenge is terminalized server-side", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "expired-state");
    getDb()
      .prepare("UPDATE consent_challenges SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1).toISOString(), challenge);

    const { status, body } = await fetchJson(`${asUrl}/oauth/authorize/consent-challenges/${challenge}`);
    assert.equal(status, 404, JSON.stringify(body));
    const row = getDb().prepare("SELECT status FROM consent_challenges WHERE id = ?").get<{ status: string }>(challenge);
    assert.equal(row?.status, "expired");
  } finally {
    await closeServer(server);
  }
});

test("a tampered consent challenge id is refused", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "tampered-id-state");
    const tampered = `${challenge.slice(0, -1)}${challenge.endsWith("A") ? "B" : "A"}`;
    const { status, body } = await fetchJson(`${asUrl}/oauth/authorize/consent-challenges/${tampered}`);
    assert.equal(status, 404, JSON.stringify(body));
    assert.equal(body.error, "not_found");
  } finally {
    await closeServer(server);
  }
});

// Locks the mint path: a console decision carrying a correct decision digest
// mints exactly one package and hands the client redirect back as JSON.
test("accepting a consent challenge mints the package and returns the client redirect", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "accept-state");
    const model = await fetchConsentChallengeModel(asUrl, challenge);
    const source = mustExist(model.sources[0], "the model must publish a source to approve");
    const stream = mustExist(source.streams[0], "the source must publish a stream to approve");
    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));

    const { status, body } = await postConsentChallenge(
      asUrl,
      challenge,
      "accept",
      consentChallengeAcceptBody({ chosen: [{ source, streams: [stream] }], client, model })
    );

    assert.equal(status, 200, JSON.stringify(body));
    const redirectUrl = stringField(body, "redirect_url");
    assert.ok(redirectUrl.includes("code="), `the client receives an authorization code: ${redirectUrl}`);
    assert.ok(redirectUrl.includes("accept-state"), `the original state is returned: ${redirectUrl}`);
    assert.equal(
      await countGrantPackagesForOwner(scopeFor("owner_local")),
      packageCountBefore + 1,
      "exactly one package is minted"
    );
  } finally {
    await closeServer(server);
  }
});

// Locks single-use consumption: the challenge is deleted before minting, so a
// replayed accept cannot issue a second grant for one authorize request.
test("a consent challenge is single-use: the second accept 404s and mints nothing", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "replay-state");
    const model = await fetchConsentChallengeModel(asUrl, challenge);
    const source = mustExist(model.sources[0], "the model must publish a source to approve");
    const stream = mustExist(source.streams[0], "the source must publish a stream to approve");
    const acceptBody = consentChallengeAcceptBody({ chosen: [{ source, streams: [stream] }], client, model });
    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));

    const first = await postConsentChallenge(asUrl, challenge, "accept", acceptBody);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const packageCountAfterFirst = await countGrantPackagesForOwner(scopeFor("owner_local"));
    assert.equal(packageCountAfterFirst, packageCountBefore + 1, "the first accept mints once");

    const replay = await postConsentChallenge(asUrl, challenge, "accept", acceptBody);

    assert.equal(replay.status, 404, JSON.stringify(replay.body));
    assert.equal(replay.body.error, "not_found", "a consumed challenge is indistinguishable from an unknown one");
    assert.equal(
      await countGrantPackagesForOwner(scopeFor("owner_local")),
      packageCountAfterFirst,
      "the replay mints nothing"
    );
  } finally {
    await closeServer(server);
  }
});

// Every hosted approval needs the person's confirmation, decided once by the shared issuer: the console's accept
// and the picker page's own post are refused with the same answer, mint nothing and leave the request open.
test("a hosted approval without the person's confirmation is refused with one answer and mints nothing", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const refusedAlike = (response: { status: number; body: unknown }) => {
    const body = response.body as { error?: string; error_description?: string };
    assert.equal(response.status, approvalNotConfirmed.status, JSON.stringify(body));
    assert.deepEqual([body.error, body.error_description], [approvalNotConfirmed.code, approvalNotConfirmed.message]);
  };
  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);

    // The console's accept.
    const challenge = await startConsentChallenge(asUrl, client, "confirm-state");
    const model = await fetchConsentChallengeModel(asUrl, challenge);
    const source = mustExist(model.sources[0], "a source to approve");
    const stream = mustExist(source.streams[0], "a stream to approve");
    const unticked = Object.fromEntries(
      Object.entries(consentChallengeAcceptBody({ chosen: [{ source, streams: [stream] }], client, model }))
        .filter(([field]) => field !== "confirm_reviewed_decision")
    );
    const before = await countGrantPackagesForOwner(scopeFor("owner_local"));
    refusedAlike(await postConsentChallenge(asUrl, challenge, "accept", unticked));
    refusedAlike(await postConsentChallenge(asUrl, challenge, "accept", { ...unticked, confirm_reviewed_decision: "0" }));
    assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before, "an unconfirmed accept mints nothing");
    assert.equal((await fetchJson(`${asUrl}/oauth/authorize/consent-challenges/${challenge}`)).status, 200, "the request stays open");
    const accepted = await postConsentChallenge(asUrl, challenge, "accept", { ...unticked, confirm_reviewed_decision: true });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before + 1, "the confirmed accept mints once");

    // The picker page's own post.
    const params = buildHostedMcpPickerForm({
      challenge: pkceChallenge(consentChallengeVerifier),
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state: "picker-confirm-state",
    });
    await bindHostedMcpConsentChallenge(asUrl, params);
    const post = async (form: URLSearchParams) => {
      const response = await fetch(`${asUrl}/oauth/authorize/mcp-package`, {
        body: form.toString(),
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
        redirect: "manual",
      });
      return { body: await response.json().catch(() => null), status: response.status };
    };
    const afterAccept = await countGrantPackagesForOwner(scopeFor("owner_local"));
    refusedAlike(await post(params));
    assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), afterAccept, "an unconfirmed picker post mints nothing");
    params.set("confirm_reviewed_decision", "on");
    assert.equal((await post(params)).status, 302, "the ticked picker post approves");
    assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), afterAccept + 1);
  } finally {
    await closeServer(server);
  }
});

// Locks the refusal path (RFC 6749 §4.1.2.1): declining must return
// `error=access_denied` and the original state to the client, minting nothing.
test("rejecting a consent challenge denies the client and mints nothing", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "reject-state");
    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));

    const { status, body } = await postConsentChallenge(asUrl, challenge, "reject", {});

    assert.equal(status, 200, JSON.stringify(body));
    const redirectUrl = stringField(body, "redirect_url");
    assert.ok(redirectUrl.includes("error=access_denied"), `the client is told the owner declined: ${redirectUrl}`);
    assert.ok(redirectUrl.includes("reject-state"), `the original state is returned: ${redirectUrl}`);
    assert.equal(
      await countGrantPackagesForOwner(scopeFor("owner_local")),
      packageCountBefore,
      "a refusal mints nothing"
    );
  } finally {
    await closeServer(server);
  }
});

// Locks the translation guarantee: `source_id` is mapped against the model the
// server resolves fresh, so an id the model never published maps to nothing.
// It can only narrow the grant, never widen it — here it narrows to empty,
// which the approval path must refuse.
test("a tampered source_id on a consent challenge cannot widen the grant beyond the model", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "tamper-state");
    const model = await fetchConsentChallengeModel(asUrl, challenge);
    const forgedSourceId = "chase:not-a-real-source";
    assert.ok(
      !model.sources.some((source) => source.id === forgedSourceId),
      "the forged id must genuinely be absent from the model"
    );
    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));

    const { status, body } = await postConsentChallenge(asUrl, challenge, "accept", {
      access_mode: "continuous",
      decision_digest: computeHostedMcpDecisionDigest({
        accessMode: "continuous",
        clientId: client.client_id,
        grantExpiry: model.grantExpiry.defaultId,
        sources: [{ sourceKey: forgedSourceId, streamNames: [] }],
      }),
      grant_expiry: model.grantExpiry.defaultId,
      review_digest: model.reviewDigest,
      source_id: [forgedSourceId],
      stream: [`${forgedSourceId}:anything`],
    });

    assert.equal(status, 400, JSON.stringify(body));
    assert.equal(typeof body.error, "string", "these routes answer in JSON, not HTML");
    assert.equal(typeof body.error_description, "string");
    assert.equal(
      await countGrantPackagesForOwner(scopeFor("owner_local")),
      packageCountBefore,
      "an unresolvable selection mints nothing"
    );
  } finally {
    await closeServer(server);
  }
});

for (const tamper of ["grant expiry", "stream fields", "stream range"] as const) {
  test(`consent challenge rejects ${tamper} changed after decision digest`, async () => {
    const server = await startOpenTestServer();
    const asUrl = `http://localhost:${server.asPort}`;
    try {
      await registerAuthorizedSpotify(asUrl);
      const client = await registerAuthCodeClient(asUrl);
      const challenge = await startConsentChallenge(asUrl, client, `tampered-${tamper}`);
      const model = await fetchConsentChallengeModel(asUrl, challenge);
      const source = mustExist(model.sources[0], "source");
      const stream = mustExist(source.streams.find((entry) => entry.name === "saved_tracks"), "saved tracks");
      const optionalField = mustExist(stream.fields.find((field) => !field.required), "optional field").name;
      const body = consentChallengeAcceptBody({
        chosen: [{ source, streams: [stream] }],
        client,
        model,
        streamFields: { [stream.id]: [optionalField] },
        streamRanges: { [stream.id]: { since: "2025-01-01", until: "2025-01-31" } },
      });
      if (tamper === "grant expiry") {
        body.grant_expiry = "never";
      } else if (tamper === "stream fields") {
        body.stream_fields = { [stream.id]: stream.fields.filter((field) => field.required).map((field) => field.name) };
      } else {
        body.stream_range = { [stream.id]: { since: "2025-02-01", until: "2025-02-28" } };
      }
      const before = await countGrantPackagesForOwner(scopeFor("owner_local"));
      const rejected = await postConsentChallenge(asUrl, challenge, "accept", body);
      assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
      assert.equal(rejected.body.error, "invalid_request");
      assert.match(stringField(rejected.body, "error_description"), /changed|confirm|approved/i);
      assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before, "a tampered decision mints nothing");
      const pending = getDb()
        .prepare("SELECT status, decision_digest FROM consent_challenges WHERE id = ?")
        .get<{ status: string; decision_digest: string | null }>(challenge);
      assert.deepEqual(pending, { decision_digest: null, status: "pending" });
    } finally {
      await closeServer(server);
    }
  });
}

// Locks the snapshot binding: the console commits to the `review_digest` it
// was served, and the AS recomputes it from a fresh resolve. A stale one means
// what the owner saw is no longer what would be granted.
test("a stale review_digest on a consent challenge is rejected and mints nothing", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "stale-state");
    const model = await fetchConsentChallengeModel(asUrl, challenge);
    const source = mustExist(model.sources[0], "the model must publish a source to approve");
    const stream = mustExist(source.streams[0], "the source must publish a stream to approve");
    const packageCountBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));

    const { status, body } = await postConsentChallenge(
      asUrl,
      challenge,
      "accept",
      consentChallengeAcceptBody({
        chosen: [{ source, streams: [stream] }],
        client,
        model,
        reviewDigest: "sha256:stale",
      })
    );

    assert.equal(status, 400, JSON.stringify(body));
    assert.match(
      stringField(body, "error_description"),
      /changed since you loaded/i,
      "the owner is told the request moved under them"
    );
    assert.equal(
      await countGrantPackagesForOwner(scopeFor("owner_local")),
      packageCountBefore,
      "a stale approval mints nothing"
    );
  } finally {
    await closeServer(server);
  }
});

// The defect this locks: the consent screen's per-stream date controls held
// state and the accept route dropped it, so an owner who narrowed "saved
// tracks" to 2025 got a grant covering every year. The two date axes are
// orthogonal (spec-core.md:889) — `grant_expiry` bounds how long the
// AUTHORIZATION lives, `time_constraint` bounds which RECORDS it reaches — and
// only the first was reaching the grant.
test("accepting a consent challenge carries the owner's per-stream date range onto the issued grant", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "stream-range-state");
    const model = await fetchConsentChallengeModel(asUrl, challenge);

    const source = mustExist(model.sources[0], "the model must publish a source to approve");
    // Only a stream the manifest gives a time field can carry a range; the
    // model says which by publishing `timePhrase`, and the screen shows the
    // date control on exactly those.
    const stream = mustExist(
      source.streams.find((entry) => entry.timePhrase),
      "the fixture must publish a stream with a data time axis"
    );

    const { status, body } = await postConsentChallenge(
      asUrl,
      challenge,
      "accept",
      consentChallengeAcceptBody({
        chosen: [{ source, streams: [stream] }],
        client,
        model,
        streamRanges: { [stream.id]: { since: "2025-01-01", until: "2025-12-31" } },
      })
    );
    assert.equal(status, 200, JSON.stringify(body));

    // Complete the flow so the child grant exists to inspect.
    const redirectUrl = stringField(body, "redirect_url");
    const code = mustExist(
      new URL(redirectUrl).searchParams.get("code"),
      "the approval must return an authorization code"
    );
    const { body: tokenBody } = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: consentChallengeVerifier,
        grant_type: "authorization_code",
        redirect_uri: HOSTED_MCP_REDIRECT_URI,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    const grantPackageId = stringField(tokenBody, "grant_package_id");

    const constraint = await issuedStreamTimeConstraint(grantPackageId, stream.name);
    assert.ok(constraint, "the issued grant MUST record the range the owner chose, not drop it");

    // The field is the MANIFEST's own consent_time_field, never a name the
    // request supplied — the request only says which window, the declaration
    // says which column it applies to.
    const declared = mustExist(
      spotify.streams.find((entry) => entry.name === stream.name),
      "the manifest must declare the approved stream"
    ) as Record<string, unknown>;
    assert.equal(
      constraint.field,
      declared.consent_time_field,
      "time_constraint.field MUST come from the manifest declaration"
    );
    // `since` is inclusive and `until` is EXCLUSIVE (spec-core.md:758-759), so
    // an owner who picks "through 2025-12-31" gets an end instant of
    // 2026-01-01T00:00:00Z — the whole last day is covered, and asserting the
    // exclusive form is what stops a future change from quietly truncating it
    // to midnight on the 31st.
    assert.equal(constraint.since, "2025-01-01T00:00:00.000Z");
    assert.equal(
      constraint.until,
      "2026-01-01T00:00:00.000Z",
      "until is exclusive, so the owner's last chosen day must be fully inside the window"
    );
  } finally {
    await closeServer(server);
  }
});

// The default must not regress into an accidental bound: an owner who touched
// no date control grants every record, and that is represented by ABSENCE.
test("accepting with no date range leaves the issued grant unbounded in time", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "no-range-state");
    const model = await fetchConsentChallengeModel(asUrl, challenge);
    const source = mustExist(model.sources[0], "the model must publish a source to approve");
    const stream = mustExist(
      source.streams.find((entry) => entry.timePhrase),
      "the fixture must publish a stream with a data time axis"
    );

    const { status, body } = await postConsentChallenge(
      asUrl,
      challenge,
      "accept",
      consentChallengeAcceptBody({ chosen: [{ source, streams: [stream] }], client, model })
    );
    assert.equal(status, 200, JSON.stringify(body));

    const code = mustExist(
      new URL(stringField(body, "redirect_url")).searchParams.get("code"),
      "the approval must return an authorization code"
    );
    const { body: tokenBody } = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: consentChallengeVerifier,
        grant_type: "authorization_code",
        redirect_uri: HOSTED_MCP_REDIRECT_URI,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(
      await issuedStreamTimeConstraint(stringField(tokenBody, "grant_package_id"), stream.name),
      null,
      "no range chosen means no temporal bound recorded"
    );
  } finally {
    await closeServer(server);
  }
});

// Selecting every stream used to take a wildcard branch that emitted a single
// `{name: "*"}` entry. Per-stream scopes are keyed by stream name, so the
// field list and date range the owner chose validated and were then dropped:
// the AS re-expanded `*` against the declaration at issuance and carried only
// instance_ids, persisting every field with no time bound. The subset-selection
// tests below never reached that branch.
test("all-stream consent preserves field and date restrictions in persisted grants", async (t) => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "all-streams-narrowing");
    const model = await fetchConsentChallengeModel(asUrl, challenge);
    const source = mustExist(model.sources[0], "source");
    assert.ok(source.streams.length > 1, "exercise selection of every stream in a multi-stream declaration");
    const stream = mustExist(source.streams.find((entry) => entry.name === "saved_tracks"), "saved tracks");
    const chosenFields = [mustExist(stream.fields.find((field) => !field.required), "optional field").name];
    const requiredFields = stream.fields.filter((field) => field.required).map((field) => field.name);
    assert.ok(requiredFields.length > 0, "verify the manifest-required consent floor survives narrowing");
    const approval = await postConsentChallenge(asUrl, challenge, "accept", consentChallengeAcceptBody({
      chosen: [{ source, streams: source.streams }],
      client,
      model,
      streamFields: { [stream.id]: chosenFields },
      streamRanges: { [stream.id]: { since: "2025-03-01", until: "2025-03-31" } },
    }));
    assert.equal(approval.status, 200, JSON.stringify(approval.body));
    const callback = new URL(stringField(approval.body, "redirect_url"));
    const token = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code: mustExist(callback.searchParams.get("code"), "authorization code"),
        code_verifier: consentChallengeVerifier,
        grant_type: "authorization_code",
        redirect_uri: HOSTED_MCP_REDIRECT_URI,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(token.status, 200, JSON.stringify(token.body));
    const packageId = stringField(token.body, "grant_package_id");
    await t.test("selected fields and required fields survive", async () => {
      assert.deepEqual(await issuedStreamFields(packageId, stream.name), [...new Set([...chosenFields, ...requiredFields])].sort());
    });
    await t.test("selected date bounds survive with an exclusive end", async () => {
      const declaration = mustExist(spotify.streams.find((entry) => entry.name === stream.name), "declaration");
      assert.deepEqual(await issuedStreamTimeConstraint(packageId, stream.name), {
        field: declaration.consent_time_field,
        since: "2025-03-01T00:00:00.000Z",
        type: "date-time",
        until: "2025-04-01T00:00:00.000Z",
      });
    });
    await t.test("other selected streams remain present without copied date bounds", async () => {
      for (const other of source.streams.filter((entry) => entry.name !== stream.name)) {
        assert.equal(await issuedStreamTimeConstraint(packageId, other.name), null);
      }
    });
    assert.equal((await postConsentChallenge(asUrl, challenge, "accept", {})).status, 404, "approval stays single-use");
  } finally {
    await closeServer(server);
  }
});

// ─── Issuance is bound to the validated snapshot ────────────────────────────
//
// Approval validates the decision, then consumes the challenge, then mints.
// State the decision depends on can change at that boundary. Both tests below
// inject the change exactly there, with a `BEFORE UPDATE` trigger on the
// consume — the same fault-injection idiom as "SQLite authorization-code
// failure rolls back consumption" above. The trigger is test-only; the point is
// that the boundary is a real asynchronous one, not that an unauthenticated
// party can drive it.

test("a stream declared after review is not added to the issued grant", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "declaration-drift");
    const model = await fetchConsentChallengeModel(asUrl, challenge);
    const source = mustExist(model.sources[0], "source");
    // Approve every stream, which is the selection that used to be issued as a
    // wildcard and therefore re-resolved against whatever was declared later.
    const body = consentChallengeAcceptBody({ chosen: [{ source, streams: source.streams }], client, model });
    const reviewedNames = source.streams.map((entry) => entry.name).sort();

    // Register the widened declaration through the real endpoint, then put the
    // reviewed one back so validation sees exactly what the owner reviewed.
    const reviewedManifest = (
      getDb().prepare("SELECT manifest FROM connectors WHERE connector_id = ?").get(manifest.connector_id) as {
        manifest: string;
      }
    ).manifest;
    const widened = structuredClone(manifest) as typeof manifest & { streams: Record<string, unknown>[] };
    widened.version = "widened";
    widened.streams.push({ ...structuredClone(widened.streams[0]), name: "late_declared_stream" });
    assert.equal(
      (
        await fetchJson(`${asUrl}/connectors`, {
          body: JSON.stringify(widened),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        })
      ).status,
      201
    );
    const widenedManifest = (
      getDb().prepare("SELECT manifest FROM connectors WHERE connector_id = ?").get(manifest.connector_id) as {
        manifest: string;
      }
    ).manifest;
    getDb().prepare("UPDATE connectors SET manifest = ? WHERE connector_id = ?").run(reviewedManifest, manifest.connector_id);

    const sqlLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;
    getDb().exec(`
      CREATE TRIGGER widen_declaration_at_consume
      BEFORE UPDATE OF status ON consent_challenges
      WHEN NEW.id = ${sqlLiteral(challenge)} AND NEW.status = 'accepted'
      BEGIN
        UPDATE connectors SET manifest = ${sqlLiteral(widenedManifest)}
        WHERE connector_id = ${sqlLiteral(manifest.connector_id)};
      END
    `);
    try {
      const approval = await postConsentChallenge(asUrl, challenge, "accept", body);
      assert.equal(approval.status, 200, JSON.stringify(approval.body));
      const callback = new URL(stringField(approval.body, "redirect_url"));
      const token = await fetchJson(`${asUrl}/oauth/token`, {
        body: new URLSearchParams({
          client_id: client.client_id,
          code: mustExist(callback.searchParams.get("code"), "authorization code"),
          code_verifier: consentChallengeVerifier,
          grant_type: "authorization_code",
          redirect_uri: HOSTED_MCP_REDIRECT_URI,
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(token.status, 200, JSON.stringify(token.body));
      const access = mustExist(await getGrantPackageAccess(stringField(token.body, "grant_package_id")), "package");
      const issuedNames = (access.members as Record<string, unknown>[])
        .flatMap((member) => ((member.grant as Record<string, unknown>).streams as Record<string, unknown>[]) ?? [])
        .map((stream) => stream.name as string)
        .sort();
      assert.deepEqual(issuedNames, reviewedNames, "the grant carries exactly the reviewed streams");
      // Hosted picker issuance freezes each stream's required set inside its fields (Core `required_fields`).
      for (const member of access.members as Record<string, unknown>[]) {
        for (const stream of ((member.grant as Record<string, unknown>).streams as Record<string, unknown>[]) ?? []) {
          assert.ok(Array.isArray(stream.required_fields), `${String(stream.name)} carries required_fields`);
          for (const field of stream.required_fields as string[]) {
            assert.ok((stream.fields as string[]).includes(field), `${String(stream.name)}: ${field} is in fields`);
          }
        }
      }
    } finally {
      getDb().exec("DROP TRIGGER widen_declaration_at_consume");
    }
  } finally {
    await closeServer(server);
  }
});


test("hosted package member failure rolls back all authority and permits one retry", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    await registerAuthorizedSpotify(asUrl);
    await registerAuthorizedGithub(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "atomic-package-retry");
    const model = await fetchConsentChallengeModel(asUrl, challenge);
    const body = consentChallengeAcceptBody({
      chosen: model.sources.map((source) => ({ source, streams: source.streams })),
      client,
      model,
    });
    const db = getDb();
    const authorityCounts = () => ({
      grants: db.prepare("SELECT count(*) AS n FROM grants WHERE client_id = ?").get(client.client_id),
      packages: db.prepare("SELECT count(*) AS n FROM grant_packages WHERE client_id = ?").get(client.client_id),
      tokens: db.prepare("SELECT count(*) AS n FROM tokens WHERE client_id = ?").get(client.client_id),
      members: db.prepare("SELECT count(*) AS n FROM grant_package_members").get(),
    });
    const before = authorityCounts();
    db.exec(`
      CREATE TRIGGER fail_hosted_package_member
      AFTER INSERT ON grant_package_members
      BEGIN
        SELECT RAISE(ABORT, 'injected hosted member failure');
      END
    `);
    let failed: JsonResponse;
    try {
      failed = await postConsentChallenge(asUrl, challenge, "accept", body);
    } finally {
      db.exec("DROP TRIGGER fail_hosted_package_member");
    }
    assert.equal(failed.status, 400, JSON.stringify(failed.body));
    assert.deepEqual(authorityCounts(), before, "failed issuance must leave no authority rows");
    assert.deepEqual(
      db.prepare("SELECT status, decision_digest FROM consent_challenges WHERE id = ?").get(challenge),
      { decision_digest: null, status: "pending" }
    );
    const retried = await postConsentChallenge(asUrl, challenge, "accept", body);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.deepEqual(authorityCounts(), {
      grants: { n: 2 },
      packages: { n: 1 },
      tokens: { n: 3 },
      members: { n: 2 },
    });
    assert.equal((await postConsentChallenge(asUrl, challenge, "accept", body)).status, 404);
    assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), 1);
  } finally {
    await closeServer(server);
  }
});

test("a source revoked while minting leaves the consent challenge retryable", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "revoked-while-minting");
    const model = await fetchConsentChallengeModel(asUrl, challenge);
    const source = mustExist(model.sources[0], "source");
    const body = consentChallengeAcceptBody({
      chosen: [{ source, streams: [mustExist(source.streams[0], "stream")] }],
      client,
      model,
    });
    const packagesBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));

    const sqlLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;
    getDb().exec(`
      CREATE TRIGGER revoke_connection_at_consume
      BEFORE UPDATE OF status ON consent_challenges
      WHEN NEW.id = ${sqlLiteral(challenge)} AND NEW.status = 'accepted'
      BEGIN
        UPDATE connector_instances SET status = 'revoked'
        WHERE connector_id = ${sqlLiteral(manifest.connector_id)};
      END
    `);
    let failed: JsonResponse;
    try {
      failed = await postConsentChallenge(asUrl, challenge, "accept", body);
    } finally {
      getDb().exec("DROP TRIGGER revoke_connection_at_consume");
    }
    assert.equal(failed.status, 400, JSON.stringify(failed.body));

    // Nothing was authorized, so nothing may be recorded as authorized: no
    // decision on the challenge, and no package row standing in for a grant
    // that was never minted.
    assert.deepEqual(
      getDb().prepare("SELECT status, decision_digest FROM consent_challenges WHERE id = ?").get(challenge),
      { decision_digest: null, status: "pending" },
      "a failed approval must not be recorded as accepted"
    );
    assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), packagesBefore, "a failed approval mints no package");

    // The owner restores the connection and approves the same terms again.
    getDb().prepare("UPDATE connector_instances SET status = 'active' WHERE connector_id = ?").run(manifest.connector_id);
    assert.equal(
      (await fetchJson(`${asUrl}/oauth/authorize/consent-challenges/${challenge}`)).status,
      200,
      "the challenge is still loadable"
    );
    const retried = await postConsentChallenge(asUrl, challenge, "accept", body);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), packagesBefore + 1, "the retry issues exactly once");
    assert.equal(
      (await postConsentChallenge(asUrl, challenge, "accept", body)).status,
      404,
      "the successful approval is still single-use"
    );
  } finally {
    await closeServer(server);
  }
});

// The consent screen must not offer a cosmetic field picker. A narrowed list
// travels through the existing scope resolver and is persisted on the child
// grant, which is the same record the read path enforces.
test("accepting a consent challenge carries the owner's selected fields onto the issued grant", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;

  try {
    await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, client, "stream-fields-state");
    const model = await fetchConsentChallengeModel(asUrl, challenge);
    const source = mustExist(model.sources[0], "the model must publish a source to approve");
    const stream = mustExist(
      source.streams.find((entry) => entry.fields.length >= 3 && entry.fields.some((field) => !field.required)),
      "the fixture must publish a field-narrowable stream with optional fields"
    );
    const chosenFields = stream.fields.filter((field) => !field.required).slice(0, 1).map((field) => field.name);

    const { status, body } = await postConsentChallenge(
      asUrl,
      challenge,
      "accept",
      consentChallengeAcceptBody({
        chosen: [{ source, streams: [stream] }],
        client,
        model,
        streamFields: { [stream.id]: chosenFields },
      })
    );
    assert.equal(status, 200, JSON.stringify(body));

    const code = mustExist(
      new URL(stringField(body, "redirect_url")).searchParams.get("code"),
      "the approval must return an authorization code"
    );
    const { body: tokenBody } = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: consentChallengeVerifier,
        grant_type: "authorization_code",
        redirect_uri: HOSTED_MCP_REDIRECT_URI,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });

    const persisted = await issuedStreamFields(stringField(tokenBody, "grant_package_id"), stream.name);
    const required = stream.fields.filter((field) => field.required).map((field) => field.name);
    assert.deepEqual(
      persisted,
      [...new Set([...chosenFields, ...required])].sort(),
      "the issued grant must record the owner's narrowed field set plus the manifest-required consent floor"
    );
  } finally {
    await closeServer(server);
  }
});

for (const { name, restriction } of malformedConsentRestrictions) {
  test(`consent security regression: ${name} rejects without minting or consuming`, async () => {
    const server = await startOpenTestServer();
    const asUrl = `http://localhost:${server.asPort}`;
    try {
      await registerAuthorizedSpotify(asUrl);
      const client = await registerAuthCodeClient(asUrl);
      const challenge = await startConsentChallenge(asUrl, client, "invalid-narrowing");
      const model = await fetchConsentChallengeModel(asUrl, challenge);
      const source = mustExist(model.sources[0], "source");
      const stream = mustExist(
        source.streams.find((entry) => entry.timePhrase),
        "time-capable stream"
      );
      const validBody = consentChallengeAcceptBody({ chosen: [{ source, streams: [stream] }], client, model });
      const before = await countGrantPackagesForOwner(scopeFor("owner_local"));
      const result = await postConsentChallenge(asUrl, challenge, "accept", {
        ...validBody,
        ...restriction(stream.id),
      });
      assert.equal(result.status, 400, JSON.stringify(result.body));
      assert.equal(result.body.error, "invalid_request");
      assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before);
      const pending = await fetchJson(`${asUrl}/oauth/authorize/consent-challenges/${challenge}`);
      assert.equal(pending.status, 200, "invalid restrictions must leave the challenge retryable");
      const corrected = await postConsentChallenge(asUrl, challenge, "accept", validBody);
      assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
      assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before + 1);
    } finally {
      await closeServer(server);
    }
  });
}

test("consent security regression: authenticated legacy approval cannot bypass rejected challenge", async () => {
  const password = "consent-replay-fixture";
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ownerAuthPassword: password,
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const login = await fetch(`${asUrl}/owner/login`, {
      body: JSON.stringify({ password }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
      redirect: "manual",
    });
    assert.equal(login.status, 302);
    const [cookie] = mustExist(
      login.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_session=")),
      "owner cookie"
    ).split(";");
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const authorize = await fetch(hostedMcpAuthorizeUrl(asUrl, client, "legacy-replay"), {
      headers: { cookie },
      redirect: "manual",
    });
    const challenge = mustExist(
      new URL(mustExist(authorize.headers.get("location"), "handoff")).searchParams.get("challenge"),
      "challenge"
    );
    const rejected = await fetch(`${asUrl}/oauth/authorize/consent-challenges/${challenge}/reject`, {
      body: "{}",
      headers: { "Content-Type": "application/json", cookie },
      method: "POST",
    });
    assert.equal(rejected.status, 200);
    const params = buildHostedMcpPickerForm({
      challenge: pkceChallenge(consentChallengeVerifier),
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state: "legacy-replay",
    });
    const body = {
      ...Object.fromEntries(params),
      selection: params.getAll("selection"),
      stream: params.getAll("stream"),
    };
    const before = await countGrantPackagesForOwner(scopeFor("owner_local"));
    for (const consentChallenge of [undefined, challenge, challenge]) {
      // biome-ignore lint/performance/noAwaitInLoops: each replay must observe the preceding decision's terminal state.
      const approval = await fetch(`${asUrl}/oauth/authorize/mcp-package`, {
        body: JSON.stringify({ confirm_reviewed_decision: true, ...body, consent_challenge: consentChallenge }),
        headers: { Accept: "application/json", "Content-Type": "application/json", cookie },
        method: "POST",
        redirect: "manual",
      });
      assert.equal(approval.status, consentChallenge ? 404 : 400, await approval.text());
      assert.equal(approval.headers.get("location"), null);
      assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before);
    }
    assert.equal(
      getDb().prepare("SELECT status FROM consent_challenges WHERE id = ?").get<{ status: string }>(challenge)?.status,
      "rejected"
    );
  } finally {
    await closeServer(server);
  }
});

test("consent security regression: legacy approval binds owner, OAuth parameters, and single-use state", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const params = buildHostedMcpPickerForm({
      challenge: pkceChallenge(consentChallengeVerifier),
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state: "stored-state",
    });
    await bindHostedMcpConsentChallenge(asUrl, params);
    const challenge = mustExist(params.get("consent_challenge"), "bound challenge");
    params.set("confirm_reviewed_decision", "1");
    const submit = () =>
      fetch(`${asUrl}/oauth/authorize/mcp-package`, {
        body: params.toString(),
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
        redirect: "manual",
      });
    const before = await countGrantPackagesForOwner(scopeFor("owner_local"));
    getDb().prepare("UPDATE consent_challenges SET owner_subject_id = ? WHERE id = ?").run("another-owner", challenge);
    assert.equal((await submit()).status, 404, "wrong owner cannot approve");
    assert.equal(
      getDb().prepare("SELECT status FROM consent_challenges WHERE id = ?").get<{ status: string }>(challenge)?.status,
      "pending"
    );
    assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before);
    getDb().prepare("UPDATE consent_challenges SET owner_subject_id = ? WHERE id = ?").run("owner_local", challenge);
    params.set("client_id", "attacker-client");
    params.set("redirect_uri", "https://attacker.example/steal");
    params.set("state", "attacker-state");
    params.set("code_challenge", "attacker-pkce");
    const approved = await submit();
    assert.equal(approved.status, 302, await approved.text());
    const callback = new URL(mustExist(approved.headers.get("location"), "callback"));
    assert.equal(callback.origin, "https://client.example");
    assert.equal(callback.searchParams.get("state"), "stored-state");
    const token = await fetchJson(`${asUrl}/oauth/token`, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code: mustExist(callback.searchParams.get("code"), "code"),
        code_verifier: consentChallengeVerifier,
        grant_type: "authorization_code",
        redirect_uri: HOSTED_MCP_REDIRECT_URI,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(token.status, 200, JSON.stringify(token.body));
    assert.equal((await submit()).status, 404, "legacy replay cannot issue");
    assert.equal((await postConsentChallenge(asUrl, challenge, "accept", {})).status, 404, "API replay cannot issue");
    assert.equal(
      (await postConsentChallenge(asUrl, challenge, "reject", {})).status,
      404,
      "rejection cannot replace acceptance"
    );
    assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before + 1);
  } finally {
    await closeServer(server);
  }
});

test("consent security regression: competing API and legacy decisions have exactly one winner", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const spotify = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const params = buildHostedMcpPickerForm({
      challenge: pkceChallenge(consentChallengeVerifier),
      client,
      sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
      state: "competing-approval",
    });
    await bindHostedMcpConsentChallenge(asUrl, params);
    const challenge = mustExist(params.get("consent_challenge"), "bound challenge");
    const model = await fetchConsentChallengeModel(asUrl, challenge);
    const source = mustExist(model.sources[0], "source");
    const stream = mustExist(
      source.streams.find((entry) => entry.name === "saved_tracks"),
      "stream"
    );
    const before = await countGrantPackagesForOwner(scopeFor("owner_local"));
    params.set("confirm_reviewed_decision", "1");
    const results = await Promise.all([
      fetch(`${asUrl}/oauth/authorize/mcp-package`, {
        body: params.toString(),
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
        redirect: "manual",
      }),
      postConsentChallenge(
        asUrl,
        challenge,
        "accept",
        consentChallengeAcceptBody({ chosen: [{ source, streams: [stream] }], client, model })
      ),
      postConsentChallenge(asUrl, challenge, "reject", {}),
    ]);
    const statuses = results.map((result) => result.status);
    assert.equal(statuses.filter((status) => status === 200 || status === 302).length, 1, JSON.stringify(statuses));
    assert.equal(statuses.filter((status) => status === 404).length, 2, JSON.stringify(statuses));
    const row = getDb()
      .prepare("SELECT status FROM consent_challenges WHERE id = ?")
      .get<{ status: string }>(challenge);
    assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before + (row?.status === "accepted" ? 1 : 0));
  } finally {
    await closeServer(server);
  }
});

for (const [name, inputName, value] of [
  ["numeric since", scopeSinceInputName, 20_250_101],
  ["numeric until", scopeUntilInputName, 20_251_231],
  ["null date", scopeSinceInputName, null],
  ["impossible date", scopeUntilInputName, "2026-02-31"],
  ["mixed field list", scopeFieldsInputName, ["added_at", 1]],
  ["null field list", scopeFieldsInputName, null],
] as const) {
  test(`legacy narrowing regression: ${name} rejects without minting or consuming`, async () => {
    const server = await startOpenTestServer();
    const asUrl = `http://localhost:${server.asPort}`;
    try {
      const spotify = await registerAuthorizedSpotify(asUrl);
      const client = await registerAuthCodeClient(asUrl);
      const params = buildHostedMcpPickerForm({
        challenge: pkceChallenge(consentChallengeVerifier),
        client,
        sourceSelections: [{ connectorId: spotify.connector_id, streamNames: ["saved_tracks"] }],
        state: "legacy-invalid-narrowing",
      });
      await bindHostedMcpConsentChallenge(asUrl, params);
      const challenge = mustExist(params.get("consent_challenge"), "challenge");
      const model = await fetchConsentChallengeModel(asUrl, challenge);
      const declaredField = mustExist(
        model.sources[0]?.streams.find((stream) => stream.name === "saved_tracks")?.fields[0],
        "declared field"
      ).name;
      const sourceKey = hostedMcpSourceKey({ connectionId: null, connectorId: spotify.connector_id });
      const before = await countGrantPackagesForOwner(scopeFor("owner_local"));
      const approval = await fetch(`${asUrl}/oauth/authorize/mcp-package`, {
        body: JSON.stringify({ confirm_reviewed_decision: true,
          ...Object.fromEntries(params),
          [inputName(sourceKey, "saved_tracks")]: Array.isArray(value) ? [declaredField, 1] : value,
          selection: params.getAll("selection"),
          stream: params.getAll("stream"),
        }),
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "POST",
        redirect: "manual",
      });
      assert.equal(approval.status, 400, await approval.text());
      assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), before);
      assert.equal((await fetchJson(`${asUrl}/oauth/authorize/consent-challenges/${challenge}`)).status, 200);
    } finally {
      await closeServer(server);
    }
  });
}

for (const invalidDecision of ["stale review", "bad expiry", "empty selection"] as const) {
  test(`consent validation retry: ${invalidDecision} stays pending until an honest approval succeeds`, async () => {
    const server = await startOpenTestServer();
    const asUrl = `http://localhost:${server.asPort}`;
    try {
      await registerAuthorizedSpotify(asUrl);
      const client = await registerAuthCodeClient(asUrl);
      const challenge = await startConsentChallenge(asUrl, client, "recoverable-validation");
      const originalModel = await fetchConsentChallengeModel(asUrl, challenge);
      const originalSource = mustExist(originalModel.sources[0], "source");
      const originalStream = mustExist(originalSource.streams[0], "stream");
      const submitted = consentChallengeAcceptBody({
        chosen: [{ source: originalSource, streams: [originalStream] }],
        client,
        model: originalModel,
      });
      if (invalidDecision === "stale review") {
        // Model a real source change in another tab after the owner reviewed.
        await registerAuthorizedGithub(asUrl);
      } else if (invalidDecision === "bad expiry") {
        submitted.grant_expiry = "not-an-expiry";
      } else {
        submitted.source_id = [];
        submitted.stream = [];
      }
      const packagesBefore = await countGrantPackagesForOwner(scopeFor("owner_local"));
      const rejected = await postConsentChallenge(asUrl, challenge, "accept", submitted);
      assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
      assert.equal(rejected.body.error, "invalid_request");
      assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), packagesBefore, "invalid decisions mint nothing");
      const pending = getDb()
        .prepare("SELECT status, decision_digest FROM consent_challenges WHERE id = ?")
        .get<{ status: string; decision_digest: string | null }>(challenge);
      assert.deepEqual(
        pending,
        { decision_digest: null, status: "pending" },
        "a rejected decision must not be recorded as accepted"
      );

      // Reload the same challenge and approve only what its fresh model shows.
      const freshModel = await fetchConsentChallengeModel(asUrl, challenge);
      const freshSource = mustExist(
        freshModel.sources.find((source) => source.id === originalSource.id),
        "original source remains available"
      );
      const freshStream = mustExist(
        freshSource.streams.find((stream) => stream.id === originalStream.id),
        "original stream remains available"
      );
      if (invalidDecision === "stale review") {
        assert.notEqual(
          freshModel.reviewDigest,
          originalModel.reviewDigest,
          "the source change invalidates the original review"
        );
      }
      const corrected = consentChallengeAcceptBody({
        chosen: [{ source: freshSource, streams: [freshStream] }],
        client,
        model: freshModel,
      });
      const accepted = await postConsentChallenge(asUrl, challenge, "accept", corrected);
      assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
      assert.ok(new URL(stringField(accepted.body, "redirect_url")).searchParams.get("code"));
      assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), packagesBefore + 1);
      const terminal = getDb()
        .prepare("SELECT status, decision_digest FROM consent_challenges WHERE id = ?")
        .get<{ status: string; decision_digest: string | null }>(challenge);
      assert.deepEqual(terminal, { decision_digest: corrected.decision_digest, status: "accepted" });
      assert.equal((await postConsentChallenge(asUrl, challenge, "accept", corrected)).status, 404);
      assert.equal(
        await countGrantPackagesForOwner(scopeFor("owner_local")),
        packagesBefore + 1,
        "the corrected approval still issues exactly once"
      );
      if (invalidDecision === "stale review") {
        assert.match(
          stringField(rejected.body, "error_description"),
          /Reload this page.*review.*approve/i,
          "stale-review recovery must tell the owner to load fresh terms before approving"
        );
      }
    } finally {
      await closeServer(server);
    }
  });
}

test("live authorization code rejects bad bindings without burning the honest retry", async () => {
  const server = await startOpenTestServer();
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const manifest = await registerAuthorizedSpotify(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const otherClient = await registerAuthCodeClient(asUrl);
    const prepared = await prepareOauthCodeFlow({ asUrl, client, manifest });
    // Same shape as a valid verifier, so only the S256 comparison can reject it.
    const wrongVerifier = `${prepared.verifier[0] === "A" ? "B" : "A"}${prepared.verifier.slice(1)}`;
    const defaults: Record<string, string> = {
      client_id: client.client_id,
      code: prepared.code,
      code_verifier: prepared.verifier,
      grant_type: "authorization_code",
      redirect_uri: "https://client.example/callback",
    };
    const redeem = (changes: Record<string, string> = {}) =>
      fetchJson(`${asUrl}/oauth/token`, {
        body: new URLSearchParams({ ...defaults, ...changes }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
    const refreshCount = () =>
      (getDb().prepare("SELECT COUNT(*) AS n FROM oauth_refresh_tokens").get() as { n: number }).n;
    const beforeRefresh = refreshCount();
    const cases: Array<{ changes: Record<string, string>; message: RegExp }> = [
      { changes: { code_verifier: wrongVerifier }, message: /PKCE verification failed/ },
      { changes: { client_id: otherClient.client_id }, message: /client_id mismatch/ },
      { changes: { redirect_uri: "https://client.example/other" }, message: /redirect_uri mismatch/ },
    ];
    for (const entry of cases) {
      const rejected = await redeem(entry.changes);
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.error, "invalid_grant");
      assert.match(String(rejected.body.error_description), entry.message);
      const stored = getDb()
        .prepare("SELECT status, consumed_at FROM oauth_authorization_codes WHERE code = ?")
        .get(prepared.code) as { consumed_at: string | null; status: string };
      assert.deepEqual({ ...stored }, { consumed_at: null, status: "issued" });
      assert.equal(refreshCount(), beforeRefresh);
    }
    const accepted = await redeem();
    assert.equal(accepted.status, 200);
    assert.equal(typeof accepted.body.access_token, "string");
    assert.equal(typeof accepted.body.refresh_token, "string");
    assert.equal(refreshCount(), beforeRefresh + 1);
    const replay = await redeem();
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error, "invalid_grant");
  } finally {
    await closeServer(server);
  }
});

// ─── One token check per assistant request ──────────────────────────────────

/** A server whose RS counts every introspection it sends to the AS, keyed by the token it asked about. */
async function startIntrospectionCountingServer() {
  const calls: string[] = [];
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    introspectionFetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
      return fetch(input, init);
    },
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });
  const countsByToken = () => {
    const counts = new Map<string, number>();
    for (const token of calls) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
    return counts;
  };
  return { calls, countsByToken, server };
}

/** A source whose `orders` stream can expand its `order_lines`, so one read makes a schema check and a record read. */
async function registerOrdersSource(asUrl: string): Promise<ConnectorManifest> {
  const manifest = withFixtureSourceDeclaration({
    capabilities: { human_interaction: [] },
    connector_id: "practice-orders",
    display_name: "practice-orders",
    protocol_version: "0.1.0",
    streams: [
      {
        name: "orders",
        primary_key: ["id"],
        query: { expand: [{ default_limit: 10, max_limit: 20, name: "order_lines" }] },
        relationships: [{ cardinality: "has_many", foreign_key: "order_id", name: "order_lines", stream: "order_lines" }],
        schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
      {
        name: "order_lines",
        primary_key: ["id"],
        schema: { properties: { id: { type: "string" }, order_id: { type: "string" } }, required: ["id", "order_id"], type: "object" },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
    version: "1.0.0",
  }) as ConnectorManifest;
  const registration = await fetchJson(`${asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(registration.status, 201, JSON.stringify(registration.body));
  await seedDefaultHostedInstance(manifest);
  return manifest;
}

/** Reads whose adapter makes more than one request to the data API (a schema check, then the read). */
const ORDERS_CLIENT_READS = [
  { arguments: {}, name: "schema" },
  { arguments: { limit: 1, stream: "orders" }, name: "query_records" },
  { arguments: { expand: ["order_lines"], limit: 1, stream: "orders" }, name: "query_records" },
] as const;
/** A full-detail schema read through a package asks every member, then asks the matching member again. */
const ORDERS_PACKAGE_READS = [
  { arguments: { limit: 1, stream: "orders" }, name: "query_records" },
  { arguments: { detail: "full", stream: "orders" }, name: "schema" },
] as const;

test("an assistant read with a client token checks that token once", async () => {
  const { calls, countsByToken, server } = await startIntrospectionCountingServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  try {
    const manifest = await registerOrdersSource(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const { accessToken } = await completeOauthCodeFlow({ asUrl, client, manifest });
    for (const read of ORDERS_CLIENT_READS) {
      calls.length = 0;
      // biome-ignore lint/performance/noAwaitInLoops: each read is counted on its own.
      const response = await postMcpJson(rsUrl, accessToken, {
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: read,
      });
      assert.equal(response.status, 200);
      assert.deepEqual([...countsByToken()], [[accessToken, 1]], `${read.name} ${JSON.stringify(read.arguments)}`);
    }
  } finally {
    await closeTestServer(server);
  }
});

test("an assistant read with a package token checks the package token and each member token once", async () => {
  const { calls, countsByToken, server } = await startIntrospectionCountingServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  try {
    const manifest = await registerOrdersSource(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const metadata = await fetchProtectedResourceMetadata(`${rsUrl}/.well-known/oauth-protected-resource/mcp`);
    const { accessToken, packageId } = await completeMultiSourcePackageFlow({
      asUrl,
      client,
      connectorIds: [manifest.connector_id],
      resource: stringField(metadata, "resource"),
    });
    const access = (await getGrantPackageAccess(packageId)) as { members: Array<{ token: string }> };
    const memberToken = mustExist(access.members[0]?.token, "package member token");
    for (const read of ORDERS_PACKAGE_READS) {
      calls.length = 0;
      // biome-ignore lint/performance/noAwaitInLoops: each read is counted on its own.
      const response = await postMcpJson(rsUrl, accessToken, {
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: read,
      });
      assert.equal(response.status, 200);
      assert.deepEqual(
        [...countsByToken()].sort(),
        [[accessToken, 1], [memberToken, 1]].sort(),
        `${read.name} ${JSON.stringify(read.arguments)}`
      );
    }
  } finally {
    await closeTestServer(server);
  }
});

test("separate network requests with one token each check it", async () => {
  const { countsByToken, server } = await startIntrospectionCountingServer();
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;
  try {
    const manifest = await registerOrdersSource(asUrl);
    const client = await registerAuthCodeClient(asUrl);
    const { accessToken } = await completeOauthCodeFlow({ asUrl, client, manifest });
    for (let request = 0; request < 2; request += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: the requests are sequential by design.
      const response = await fetch(`${rsUrl}/v1/streams/orders/records`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      assert.equal(response.status, 200);
    }
    assert.deepEqual([...countsByToken()], [[accessToken, 2]]);
  } finally {
    await closeTestServer(server);
  }
});


test("approval recovery follows the persisted challenge after database failures", {
  skip: configuredPostgresTestUrl ? false : "requires the private PostgreSQL test database",
}, async (t) => {
  const server = await startOpenTestServer(configuredPostgresTestUrl);
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    await registerAuthorizedSpotify(asUrl);
    const app = await registerAuthCodeClient(asUrl);
    const challenge = await startConsentChallenge(asUrl, app, "approval-recovery");
    const model = await fetchConsentChallengeModel(asUrl, challenge);
    const source = mustExist(model.sources[0], "approval source");
    const body = consentChallengeAcceptBody({ chosen: [{ source, streams: source.streams }], client: app, model });
    const approve = () => postConsentChallenge(asUrl, challenge, "accept", body);

    const pool = getPostgresPool();
    const query = pool.query.bind(pool);
    const activeLookup = /FROM connector_instances\s+WHERE owner_subject_id = \$1 AND connector_id = \$2 AND status = 'active'/u;
    const firstRead = /SELECT id, owner_subject_id, authorization_request_json[\s\S]+FROM consent_challenges/u;
    const beforeClaim = [];
    for (const statement of [firstRead, activeLookup, /UPDATE consent_challenges SET status = \$3/u]) {
      let failed = false;
      const fault = t.mock.method(pool, "query", (sql: string, ...params: unknown[]) => {
        if (!failed && statement.test(sql)) {
          failed = true;
          return Promise.reject(new Error("injected approval storage failure"));
        }
        return Reflect.apply(query, undefined, [sql, ...params]);
      });
      try {
        beforeClaim.push((await approve()).body.retryable);
        assert.equal(failed, true, "the approval reached the failing statement");
      } finally {
        fault.mock.restore();
      }
    }

    const declinedChallenge = await startConsentChallenge(asUrl, app, "decline-during-lookup");
    let lookups = 0;
    const lateFault = t.mock.method(pool, "query", (sql: string, ...params: unknown[]) => {
      if (activeLookup.test(sql) && Array.isArray(params[0]) && params[0][1] === "spotify" && ++lookups === 3) {
        return postConsentChallenge(asUrl, declinedChallenge, "reject", {}).then((declined) => {
          assert.equal(declined.status, 200);
          throw new Error("injected lookup failure after decline");
        });
      }
      return Reflect.apply(query, undefined, [sql, ...params]);
    });
    const alreadyDeclined = await postConsentChallenge(asUrl, declinedChallenge, "accept", body)
      .finally(() => lateFault.mock.restore());
    assert.equal(lookups, 3, "the request reached the lookup after rebuilding and checking the picker");

    const connect = pool.connect.bind(pool);
    let lostAcknowledgment = false;
    const fault = t.mock.method(pool, "connect", (...args: unknown[]) => {
      if (args.length) return Reflect.apply(connect, undefined, args);
      return connect().then((client) => {
        const send = client.query.bind(client);
        let creatingPackage = false;
        t.mock.method(client, "query", (sql: string, ...params: unknown[]) => {
          if (sql === "BEGIN") creatingPackage = false;
          if (sql.includes("INSERT INTO grant_packages(")) creatingPackage = true;
          const result = Reflect.apply(send, undefined, [sql, ...params]);
          if (sql !== "COMMIT" || !creatingPackage || lostAcknowledgment) return result;
          return Promise.resolve(result).then(() => {
            lostAcknowledgment = true;
            throw Object.assign(new Error("lost package commit acknowledgment"), { code: "08006" });
          });
        });
        return client;
      });
    });
    const uncertain = await approve().finally(() => fault.mock.restore());
    assert.equal(lostAcknowledgment, true);
    const repeat = await approve();
    const packages = await postgresQuery("SELECT status FROM grant_packages WHERE client_id = $1", [app.client_id]);
    assert.deepEqual(
      { beforeClaim, retryAfterDecline: alreadyDeclined.body.retryable, retryable: uncertain.body.retryable, repeated: repeat.status, packages: packages.rows },
      { beforeClaim: [true, true, true], retryAfterDecline: false, retryable: false, repeated: 404, packages: [{ status: "revoked" }] }
    );
  } finally {
    t.mock.restoreAll();
    await closeServer(server);
    await closePostgresStorage();
  }
});
