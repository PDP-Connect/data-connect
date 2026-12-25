// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { loopbackPort } from "./helpers/loopback-port.ts";
import {
  REFERENCE_IMPL_DIR,
  SPOTIFY_CONNECTOR_KEY,
  TEST_DCR_INITIAL_ACCESS_TOKEN,
  TOP_LEVEL_REGEX_STREAM_RECENTLY_PLAYED_NOT_IN_GRANT,
  TOP_LEVEL_REGEX_STREAM_SAVED_TRACKS_NOT_IN_GRANT,
  approveGrant,
  asRecord,
  closeServer,
  createTempDbPath,
  fetchJson,
  issueNorthstarClientGrant,
  issueOwnerToken,
  runCli,
  runCliExpectFailure,
  runCliExpectFailureSpawned,
  seedNorthstar,
  seedSpotify,
  type ApprovedGrant,
  type RsRecordsPage,
  type SpineEvent,
  type TestManifest,
  withHarness,
  withNativeHarness,
} from "./cli.fixture.ts";

const TOP_LEVEL_REGEX_3 = /Fresh consent is required/;
const TOP_LEVEL_REGEX_55 = /is not scoped to stream saved_tracks/;
const TOP_LEVEL_REGEX_59 = /view and fields are mutually exclusive/;
const TOP_LEVEL_REGEX_60 = /view and fields are mutually exclusive/;
const TOP_LEVEL_REGEX_61 = /Fresh consent is required/;
const TOP_LEVEL_REGEX_62 = /Request ID: (req_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_63 = /Reference trace ID: (trc_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_64 = /Fresh consent is required/;
const TOP_LEVEL_REGEX_65 = /Fresh consent is required/;
const TOP_LEVEL_REGEX_66 = /Request ID: (req_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_67 = /Reference trace ID: (trc_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_68 = /Fresh consent is required/;
const TOP_LEVEL_REGEX_69 = /Request ID: (req_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_70 = /Reference trace ID: (trc_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_71 = /Fresh consent is required/;
const TOP_LEVEL_REGEX_72 = /Fresh consent is required/;
const TOP_LEVEL_REGEX_73 = /Request ID: (req_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_74 = /Reference trace ID: (trc_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_CLIENT_FILTER_UNSUPPORTED =
  /filter\[\.\.\.\] is not supported for client-token reads in PDPP v0\.1/;

const TOP_LEVEL_REGEX_77 = /Record or source not found/;
const TOP_LEVEL_REGEX_78 = /Record or source not found/;
const TOP_LEVEL_REGEX_82 = /Record or source not found/;
const TOP_LEVEL_REGEX_83 = /Record or source not found/;

interface MalformedPolyfillClientContext {
  readonly approved: ApprovedGrant;
  readonly asUrl: string;
  readonly missingConnectorId: string;
  readonly rsUrl: string;
  readonly visibleRecord: Record<string, unknown>;
}

async function withMalformedPolyfillClientGrant(fn: (ctx: MalformedPolyfillClientContext) => Promise<void>) {
  const { dbPath, cleanup } = createTempDbPath();
  const spotifyManifest = JSON.parse(
    readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/spotify.json"), "utf8")
  ) as TestManifest;
  let server = await startServer({
    ownerAuthSubjectId: "cli_owner",
    asPort: await loopbackPort(),
    dbPath,
    dynamicClientRegistrationInitialAccessTokens: [TEST_DCR_INITIAL_ACCESS_TOKEN],
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: await loopbackPort(),
  });
  const asUrl = `http://localhost:${server.asPort}`;
  const rsUrl = `http://localhost:${server.rsPort}`;

  try {
    const registerResp = await fetchJson(`${asUrl}/connectors`, {
      body: JSON.stringify(spotifyManifest),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(registerResp.status, 201);

    const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
    await seedSpotify(rsUrl, spotifyManifest, ownerToken);
    const ownerRecordListResp = await fetchJson<RsRecordsPage>(
      `${rsUrl}/v1/streams/top_artists/records?connector_id=${encodeURIComponent(spotifyManifest.connector_id)}&limit=1`,
      { headers: { Authorization: `Bearer ${ownerToken}` } }
    );
    const visibleRecord = ownerRecordListResp.body.data?.[0];
    assert.ok(visibleRecord, "expected an owner-visible top_artists record before corrupting the grant binding");

    const approved = await approveGrant(asUrl, "cli_owner", {
      access_mode: "continuous",
      client_id: "concert_recommendation_app",
      purpose_code: "https://pdpp.dev/purpose/concert_recommendation",
      purpose_description: "Recommend concerts and nearby live events",
      source: { id: spotifyManifest.connector_id, kind: "connector" },
      streams: [{ fields: ["*"], name: "top_artists" }],
    });

    const missingConnectorId = "missing_spotify_connector";
    const remappedGrant = JSON.parse(JSON.stringify(approved.grant));
    remappedGrant.source = {
      id: missingConnectorId,
      kind: "connector",
    };

    getDb()
      .prepare(`
      UPDATE grants
      SET grant_digest = NULL, grant_json = ?,
          storage_binding_json = ?
      WHERE grant_id = ?
    `)
      .run(
        JSON.stringify(remappedGrant),
        JSON.stringify({ connector_id: missingConnectorId }),
        approved.grant.grant_id
      );

    await closeServer(server);
    server = await startServer({
      ownerAuthSubjectId: "cli_owner",
      asPort: server.asPort,
      dbPath,
      dynamicClientRegistrationInitialAccessTokens: [TEST_DCR_INITIAL_ACCESS_TOKEN],
      preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
      quiet: true,
      rsPort: server.rsPort,
      ...TEST_INTROSPECTION_SERVER_OPTS,
    });

    const reRegisterResp = await fetchJson(`${asUrl}/connectors`, {
      body: JSON.stringify(spotifyManifest),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(reRegisterResp.status, 201);

    await fn({ approved, asUrl, missingConnectorId, rsUrl, visibleRecord });
  } finally {
    await closeServer(server);
    cleanup();
  }
}

function assertMalformedPolyfillClientArtifacts({
  events,
  requestId,
  traceId,
  streamId = null,
  queryShape,
  requestedRecordId = null,
  missingConnectorId,
  label,
  stderr = "",
}: {
  events: readonly SpineEvent[] | undefined;
  requestId: string;
  traceId: string;
  streamId?: string | null | undefined;
  queryShape: unknown;
  requestedRecordId?: string | null | undefined;
  missingConnectorId: string;
  label: string;
  stderr?: string | undefined;
}) {
  const queryReceived = (events || []).find(
    (event) => event.event_type === "query.received" && event.object_id === requestId
  );
  assert.ok(queryReceived, `artifacts should include query.received for malformed polyfill client ${label}`);
  assert.equal(queryReceived.trace_id, traceId);
  const queryReceivedData = asRecord(queryReceived.data);
  assert.equal(queryReceivedData.query_shape, queryShape);
  assert.equal(
    queryReceivedData.source,
    undefined,
    `malformed source '${missingConnectorId}' must not be trusted for ${label}`
  );
  if (streamId) {
    assert.equal(queryReceived.stream_id, streamId);
  }
  if (requestedRecordId) {
    assert.equal(queryReceivedData.requested_record_id, requestedRecordId);
  }

  const rejectedEvent = (events || []).find(
    (event) => event.event_type === "query.rejected" && event.object_id === requestId
  );
  assert.ok(rejectedEvent, `artifacts should include query.rejected for malformed polyfill client ${label}`);
  assert.equal(rejectedEvent.trace_id, traceId);
  const rejectedEventData = asRecord(rejectedEvent.data);
  assert.equal(rejectedEventData.query_shape, queryShape);
  assert.equal(
    rejectedEventData.source,
    undefined,
    `malformed source '${missingConnectorId}' must not be trusted for ${label}`
  );
  const rejectedEventError = asRecord(rejectedEventData.error);
  assert.equal(rejectedEventError.code, "authorization_state.unsupported_legacy_shape");
  assert.match(String(rejectedEventError.message ?? ""), TOP_LEVEL_REGEX_3);
  if (streamId) {
    assert.equal(rejectedEvent.stream_id, streamId);
  }

  const servedEvent = (events || []).find(
    (event) => event.event_type === "disclosure.served" && event.object_id === requestId
  );
  assert.equal(servedEvent, undefined, `malformed polyfill client ${label} should not produce disclosure.served`);
  assert.equal(stderr, "");
}

describe("PDPP CLI smoke", () => {
  test("grant timeline returns the reference timeline for an issued grant", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);
      const approved = await approveGrant(asUrl, "cli_owner", {
        access_mode: "single_use",
        client_display: { name: "Concert Recommendation App" },
        client_id: "concert_recommendation_app",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "Recommend concerts based on listening history",
        source: { id: spotifyManifest.connector_id, kind: "connector" },
        streams: [{ name: "top_artists", view: "basic" }],
      });

      const result = await runCli([
        "grant",
        "timeline",
        approved.grant.grant_id,
        "--rs-url",
        rsUrl,
        "--format",
        "json",
      ]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "grant_timeline");
      assert.equal(result.json.grant_id, approved.grant.grant_id);
      assert.ok(Array.isArray(result.json.data));
      assert.ok(result.json.data.some((event) => event.event_type === "grant.issued"));
      assert.ok(result.json.data.some((event) => event.event_type === "token.issued"));
      assert.equal(result.stderr, "");
    });
  });

  test("grant timeline keeps grant-scoped state artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);
      const approved = await approveGrant(asUrl, "cli_owner", {
        access_mode: "continuous",
        client_display: { name: "Concert Recommendation App" },
        client_id: "concert_recommendation_app",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "Maintain grant-scoped state through the CLI timeline reader",
        source: { id: spotifyManifest.connector_id, kind: "connector" },
        streams: [{ fields: ["*"], name: "top_artists" }],
      });

      const updateResp = await fetch(
        // Grant-scoped state writes resolve the grant's storage binding, which
        // is persisted under the canonical connector key (Decision 1). The PUT
        // route compares that binding against the path connector id verbatim,
        // so the path must carry the canonical key to stay in scope.
        `${rsUrl}/v1/state/${encodeURIComponent(SPOTIFY_CONNECTOR_KEY)}?grant_id=${encodeURIComponent(approved.grant.grant_id)}`,
        {
          body: JSON.stringify({ state: { top_artists: { cursor: "cli_grant_timeline_cursor" } } }),
          headers: {
            Authorization: `Bearer ${ownerToken}`,
            "Content-Type": "application/json",
          },
          method: "PUT",
        }
      );
      assert.equal(updateResp.status, 200);
      const updateRequestId = updateResp.headers.get("Request-Id");
      assert.ok(updateRequestId, "expected updateRequestId to be present");
      assert.ok(updateRequestId.startsWith("req_"));

      const updateTimeline = await runCli([
        "grant",
        "timeline",
        approved.grant.grant_id,
        "--as-url",
        asUrl,
        "--format",
        "json",
      ]);
      assert.ok(updateTimeline.json, "expected CLI --format json output to parse");
      const stateRequested = (updateTimeline.json.data || []).find(
        (event) => event.event_type === "state.requested" && event.object_id === updateRequestId
      );
      assert.ok(stateRequested, "grant timeline should include state.requested for grant-scoped writes");
      assert.equal(stateRequested.data?.state_scope, "grant");
      assert.equal(stateRequested.data?.operation, "write");
      assert.deepEqual(stateRequested.data?.requested_streams, ["top_artists"]);

      const stateUpdated = (updateTimeline.json.data || []).find(
        (event) => event.event_type === "state.updated" && event.object_id === updateRequestId
      );
      assert.ok(stateUpdated, "grant timeline should include state.updated for grant-scoped writes");
      assert.deepEqual(stateUpdated.data?.persisted_streams, ["top_artists"]);

      const rejectedResp = await fetch(
        // Canonical connector key keeps the path in grant scope so the rejection
        // is driven by the out-of-grant stream, not a connector-id mismatch.
        `${rsUrl}/v1/state/${encodeURIComponent(SPOTIFY_CONNECTOR_KEY)}?grant_id=${encodeURIComponent(approved.grant.grant_id)}`,
        {
          body: JSON.stringify({ state: { saved_tracks: { cursor: "outside_grant" } } }),
          headers: {
            Authorization: `Bearer ${ownerToken}`,
            "Content-Type": "application/json",
          },
          method: "PUT",
        }
      );
      assert.equal(rejectedResp.status, 400);
      const rejectedRequestId = rejectedResp.headers.get("Request-Id");
      assert.ok(rejectedRequestId, "expected rejectedRequestId to be present");
      assert.ok(rejectedRequestId.startsWith("req_"));

      const rejectedTimeline = await runCli([
        "grant",
        "timeline",
        approved.grant.grant_id,
        "--as-url",
        asUrl,
        "--format",
        "json",
      ]);
      assert.ok(rejectedTimeline.json, "expected CLI --format json output to parse");
      const stateRejected = (rejectedTimeline.json.data || []).find(
        (event) => event.event_type === "state.rejected" && event.object_id === rejectedRequestId
      );
      assert.ok(stateRejected, "grant timeline should include state.rejected for grant-scoped write failures");
      assert.equal(stateRejected.data?.state_scope, "grant");
      assert.equal(stateRejected.data?.operation, "write");
      assert.equal(asRecord(stateRejected.data?.error).code, "invalid_request");
      assert.match(String(asRecord(stateRejected.data?.error).message ?? ""), TOP_LEVEL_REGEX_55);
    });
  });

  test("grant timeline keeps native revocation artifacts inspectable without connector leakage", async () => {
    await withNativeHarness(async ({ asUrl, nativeManifest }) => {
      const approved = await issueNorthstarClientGrant(asUrl, nativeManifest, "cli_owner");

      const revokeResp = await fetchJson(`${asUrl}/grants/${approved.grant.grant_id}/revoke`, {
        headers: {
          Authorization: `Bearer ${approved.token}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      });
      assert.equal(revokeResp.status, 200);

      const result = await runCli([
        "grant",
        "timeline",
        approved.grant.grant_id,
        "--as-url",
        asUrl,
        "--format",
        "json",
      ]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "grant_timeline");
      assert.equal(result.json.grant_id, approved.grant.grant_id);

      const revokedEvent = (result.json.data || []).find((event) => event.event_type === "grant.revoked");
      assert.ok(revokedEvent, "grant timeline should include grant.revoked after native revocation");
      assert.equal(asRecord(revokedEvent.data?.source).kind, "provider_native");
      assert.equal(asRecord(revokedEvent.data?.source).id, nativeManifest.provider_id);
      assert.ok(!("connector_id" in (revokedEvent.data || {})), "native revoked event should not expose connector_id");
      assert.ok(
        !("storage_connector_id" in (revokedEvent.data || {})),
        "native revoked event should not expose storage connector ids"
      );
      assert.equal(result.stderr, "");
    });
  });

  test(
    "grant timeline keeps malformed native revocation provider-first when source identity is still valid",
    async () => {
      await withNativeHarness(async ({ asUrl, nativeManifest }) => {
        const approved = await issueNorthstarClientGrant(asUrl, nativeManifest, "cli_owner");

        getDb()
          .prepare(`
        UPDATE grants
        SET storage_binding_json = ?
        WHERE grant_id = ?
      `)
          .run(
            JSON.stringify({
              connector_id: asRecord(nativeManifest.storage_binding).connector_id,
              debug_context: "should_not_escape",
            }),
            approved.grant.grant_id
          );

        const result = await runCli(
          ["grant", "revoke", approved.grant.grant_id, "--as-url", asUrl, "--format", "json"],
          {
            PDPP_CLIENT_TOKEN: approved.token,
            PDPP_OWNER_TOKEN: "definitely-invalid-owner-token",
          }
        );

        assert.ok(result.json);
        const requestId = result.json.request_id;
        const traceId = result.json.reference_trace_id;
        assert.ok(requestId);
        assert.ok(traceId);

        const timeline = await runCli([
          "grant",
          "timeline",
          approved.grant.grant_id,
          "--as-url",
          asUrl,
          "--format",
          "json",
        ]);
        assert.ok(timeline.json, "expected CLI --format json output to parse");
        const revokedEvent = (timeline.json.data || []).find(
          (event) => event.event_type === "grant.revoked" && event.object_id === approved.grant.grant_id
        );
        assert.ok(revokedEvent, "grant timeline should include grant.revoked for malformed native revocation");
        assert.equal(revokedEvent.request_id, requestId);
        assert.equal(revokedEvent.trace_id, traceId);
        assert.equal(asRecord(revokedEvent.data?.source).kind, "provider_native");
        assert.equal(asRecord(revokedEvent.data?.source).id, nativeManifest.provider_id);
        assert.ok(
          !("connector_id" in (revokedEvent.data || {})),
          "native revoke event should not expose connector_id"
        );
        assert.ok(
          !("storage_connector_id" in (revokedEvent.data || {})),
          "native revoke event should not expose storage connector ids"
        );
      });
    }
  );

  test("grant timeline keeps native issuance artifacts inspectable without connector leakage", async () => {
    await withNativeHarness(async ({ asUrl, nativeManifest }) => {
      const approved = await issueNorthstarClientGrant(asUrl, nativeManifest, "cli_owner");

      const result = await runCli([
        "grant",
        "timeline",
        approved.grant.grant_id,
        "--as-url",
        asUrl,
        "--format",
        "json",
      ]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "grant_timeline");
      assert.equal(result.json.grant_id, approved.grant.grant_id);

      const grantIssued = (result.json.data || []).find((event) => event.event_type === "grant.issued");
      assert.ok(grantIssued, "grant timeline should include grant.issued for native approval");
      assert.equal(asRecord(grantIssued.data?.source).kind, "provider_native");
      assert.equal(asRecord(grantIssued.data?.source).id, nativeManifest.provider_id);
      assert.ok(
        !("connector_id" in (grantIssued.data || {})),
        "native grant-issued event should not expose connector_id"
      );
      assert.ok(
        !("storage_connector_id" in (grantIssued.data || {})),
        "native grant-issued event should not expose storage connector ids"
      );

      const tokenIssued = (result.json.data || []).find((event) => event.event_type === "token.issued");
      assert.ok(tokenIssued, "grant timeline should include token.issued for native approval");
      assert.equal(asRecord(tokenIssued.data?.source).kind, "provider_native");
      assert.equal(asRecord(tokenIssued.data?.source).id, nativeManifest.provider_id);
      assert.equal(tokenIssued.data?.issuance_path, "grant_approval");
      assert.ok(
        !("connector_id" in (tokenIssued.data || {})),
        "native token-issued event should not expose connector_id"
      );
      assert.ok(
        !("storage_connector_id" in (tokenIssued.data || {})),
        "native token-issued event should not expose storage connector ids"
      );
      assert.equal(result.stderr, "");
    });
  });

  test(
    "grant timeline keeps rejected native client query artifacts inspectable without connector leakage",
    async () => {
      await withNativeHarness(async ({ asUrl, rsUrl, nativeManifest }) => {
        await seedNorthstar(nativeManifest);

        const approved = await approveGrant(asUrl, "employee_1", {
          access_mode: "continuous",
          client_id: "longview",
          purpose_code: "https://pdpp.dev/purpose/financial_planning",
          purpose_description: "Support compensation planning and verification",
          source: { id: nativeManifest.provider_id, kind: "provider_native" },
          streams: [{ fields: ["*"], name: "pay_statements" }],
        });

        const rejectedResp = await fetch(`${rsUrl}/v1/streams/pay_statements/records?view=summary&fields=id`, {
          headers: { Authorization: `Bearer ${approved.token}` },
        });
        assert.equal(rejectedResp.status, 400);
        const rejectedRequestId = rejectedResp.headers.get("Request-Id");
        const rejectedTraceId = rejectedResp.headers.get("PDPP-Reference-Trace-Id");
        assert.ok(rejectedRequestId, "expected rejectedRequestId to be present");
        assert.ok(rejectedRequestId.startsWith("req_"));
        assert.ok(rejectedTraceId, "expected rejectedTraceId to be present");
        assert.ok(rejectedTraceId.startsWith("trc_"));
        const rejectedBody = asRecord(await rejectedResp.json());
        assert.equal(asRecord(rejectedBody.error).code, "invalid_request");
        assert.match(String(asRecord(rejectedBody.error).message ?? ""), TOP_LEVEL_REGEX_59);

        const timeline = await runCli([
          "grant",
          "timeline",
          approved.grant.grant_id,
          "--as-url",
          asUrl,
          "--format",
          "json",
        ]);
        assert.ok(timeline.json, "expected CLI --format json output to parse");

        const queryReceived = (timeline.json.data || []).find(
          (event) => event.event_type === "query.received" && event.object_id === rejectedRequestId
        );
        assert.ok(queryReceived, "grant timeline should include query.received for rejected native client reads");
        assert.equal(queryReceived.trace_id, rejectedTraceId);
        assert.equal(queryReceived.stream_id, "pay_statements");
        assert.equal(queryReceived.data?.query_shape, "record_list");
        assert.equal(asRecord(queryReceived.data?.source).kind, "provider_native");
        assert.equal(asRecord(queryReceived.data?.source).id, nativeManifest.provider_id);
        assert.ok(!("connector_id" in (queryReceived.data || {})));
        assert.ok(!("storage_connector_id" in (queryReceived.data || {})));

        const rejectedEvent = (timeline.json.data || []).find(
          (event) => event.event_type === "query.rejected" && event.object_id === rejectedRequestId
        );
        assert.ok(rejectedEvent, "grant timeline should include query.rejected for rejected native client reads");
        assert.equal(rejectedEvent.trace_id, rejectedTraceId);
        assert.equal(rejectedEvent.stream_id, "pay_statements");
        assert.equal(rejectedEvent.data?.query_shape, "record_list");
        assert.equal(asRecord(rejectedEvent.data?.source).kind, "provider_native");
        assert.equal(asRecord(rejectedEvent.data?.source).id, nativeManifest.provider_id);
        assert.ok(!("connector_id" in (rejectedEvent.data || {})));
        assert.ok(!("storage_connector_id" in (rejectedEvent.data || {})));
        assert.equal(asRecord(rejectedEvent.data?.error).code, "invalid_request");
        assert.match(String(asRecord(rejectedEvent.data?.error).message ?? ""), TOP_LEVEL_REGEX_60);
        assert.equal(timeline.stderr, "");
      }, "employee_1");
    }
  );

  test("grant timeline keeps malformed polyfill client stream-list artifacts inspectable", async () => {
    await withMalformedPolyfillClientGrant(async ({ asUrl, rsUrl, approved, missingConnectorId }) => {
      const result = await runCliExpectFailureSpawned(["query", "streams", "--rs-url", rsUrl], {
        PDPP_CLIENT_TOKEN: approved.token,
      });

      assert.notEqual(result.code, 0);
      assert.match(result.stderr, TOP_LEVEL_REGEX_61);
      const requestId = result.stderr.match(TOP_LEVEL_REGEX_62)?.[1];
      const traceId = result.stderr.match(TOP_LEVEL_REGEX_63)?.[1];
      assert.ok(requestId, "malformed polyfill client stream-list read should surface a request id on stderr");
      assert.ok(traceId, "malformed polyfill client stream-list read should surface a reference trace id on stderr");

      const timeline = await runCli([
        "grant",
        "timeline",
        approved.grant.grant_id,
        "--as-url",
        asUrl,
        "--format",
        "json",
      ]);
      assert.ok(timeline.json, "expected CLI --format json output to parse");

      assertMalformedPolyfillClientArtifacts({
        events: timeline.json.data,
        label: "stream-list reads",
        missingConnectorId,
        queryShape: "stream_list",
        requestId,
        stderr: timeline.stderr,
        traceId,
      });
    });
  });

  test("grant timeline keeps malformed polyfill client stream-metadata artifacts inspectable", async () => {
    await withMalformedPolyfillClientGrant(async ({ asUrl, rsUrl, approved, missingConnectorId }) => {
      const rejectedResp = await fetch(`${rsUrl}/v1/streams/top_artists`, {
        headers: { Authorization: `Bearer ${approved.token}` },
      });
      assert.equal(rejectedResp.status, 401);
      const requestId = rejectedResp.headers.get("Request-Id");
      const traceId = rejectedResp.headers.get("PDPP-Reference-Trace-Id");
      assert.ok(requestId, "malformed polyfill client stream-metadata read should surface a request id");
      assert.ok(traceId, "malformed polyfill client stream-metadata read should surface a reference trace id");
      assert.ok(requestId.startsWith("req_"));
      assert.ok(traceId.startsWith("trc_"));
      const rejectedBody = asRecord(await rejectedResp.json());
      assert.equal(asRecord(rejectedBody.error).code, "authorization_state.unsupported_legacy_shape");
      assert.match(String(asRecord(rejectedBody.error).message ?? ""), TOP_LEVEL_REGEX_64);

      const timeline = await runCli([
        "grant",
        "timeline",
        approved.grant.grant_id,
        "--as-url",
        asUrl,
        "--format",
        "json",
      ]);
      assert.ok(timeline.json, "expected CLI --format json output to parse");

      assertMalformedPolyfillClientArtifacts({
        events: timeline.json.data,
        label: "stream-metadata reads",
        missingConnectorId,
        queryShape: "stream_metadata",
        requestId,
        stderr: timeline.stderr,
        streamId: "top_artists",
        traceId,
      });
    });
  });

  test("grant timeline keeps malformed polyfill client record-list artifacts inspectable", async () => {
    await withMalformedPolyfillClientGrant(async ({ asUrl, rsUrl, approved, missingConnectorId }) => {
      const result = await runCliExpectFailureSpawned(
        ["query", "records", "top_artists", "--rs-url", rsUrl, "--format", "json"],
        { PDPP_CLIENT_TOKEN: approved.token }
      );

      assert.notEqual(result.code, 0);
      assert.match(result.stderr, TOP_LEVEL_REGEX_65);
      const requestId = result.stderr.match(TOP_LEVEL_REGEX_66)?.[1];
      const traceId = result.stderr.match(TOP_LEVEL_REGEX_67)?.[1];
      assert.ok(requestId, "malformed polyfill client record-list read should surface a request id on stderr");
      assert.ok(traceId, "malformed polyfill client record-list read should surface a reference trace id on stderr");

      const timeline = await runCli([
        "grant",
        "timeline",
        approved.grant.grant_id,
        "--as-url",
        asUrl,
        "--format",
        "json",
      ]);
      assert.ok(timeline.json, "expected CLI --format json output to parse");

      assertMalformedPolyfillClientArtifacts({
        events: timeline.json.data,
        label: "record-list reads",
        missingConnectorId,
        queryShape: "record_list",
        requestId,
        stderr: timeline.stderr,
        streamId: "top_artists",
        traceId,
      });
    });
  });

  test("grant timeline keeps malformed polyfill client record-detail artifacts inspectable", async () => {
    await withMalformedPolyfillClientGrant(async ({ asUrl, rsUrl, approved, visibleRecord, missingConnectorId }) => {
      const result = await runCliExpectFailureSpawned(
        ["query", "get", "top_artists", String(visibleRecord.id), "--rs-url", rsUrl],
        { PDPP_CLIENT_TOKEN: approved.token }
      );

      assert.notEqual(result.code, 0);
      assert.match(result.stderr, TOP_LEVEL_REGEX_68);
      const requestId = result.stderr.match(TOP_LEVEL_REGEX_69)?.[1];
      const traceId = result.stderr.match(TOP_LEVEL_REGEX_70)?.[1];
      assert.ok(requestId, "malformed polyfill client record-detail read should surface a request id on stderr");
      assert.ok(traceId, "malformed polyfill client record-detail read should surface a reference trace id on stderr");

      const timeline = await runCli([
        "grant",
        "timeline",
        approved.grant.grant_id,
        "--as-url",
        asUrl,
        "--format",
        "json",
      ]);
      assert.ok(timeline.json, "expected CLI --format json output to parse");

      assertMalformedPolyfillClientArtifacts({
        events: timeline.json.data,
        label: "record-detail reads",
        missingConnectorId,
        queryShape: "record_detail",
        requestedRecordId: String(visibleRecord.id),
        requestId,
        stderr: timeline.stderr,
        streamId: "top_artists",
        traceId,
      });
    });
  });

  test("trace show keeps malformed polyfill client query artifacts inspectable", async () => {
    interface QueryTriggerResult {
      readonly requestId?: string | null;
      readonly stderr: string;
      readonly traceId?: string | null;
    }
    type QueryTriggerContext = Pick<MalformedPolyfillClientContext, "rsUrl" | "approved" | "visibleRecord">;
    interface QueryScenario {
      readonly label: string;
      readonly queryShape: string;
      readonly requestedRecordId?: (ctx: Pick<MalformedPolyfillClientContext, "visibleRecord">) => string;
      readonly streamId?: string;
      readonly trigger: (ctx: QueryTriggerContext) => Promise<QueryTriggerResult>;
    }
    const scenarios: readonly QueryScenario[] = [
      {
        label: "stream-list reads",
        queryShape: "stream_list",
        trigger: ({ rsUrl, approved }) =>
          runCliExpectFailure(["query", "streams", "--rs-url", rsUrl], { PDPP_CLIENT_TOKEN: approved.token }),
      },
      {
        label: "stream-metadata reads",
        queryShape: "stream_metadata",
        streamId: "top_artists",
        trigger: async ({ rsUrl, approved }) => {
          const rejectedResp = await fetch(`${rsUrl}/v1/streams/top_artists`, {
            headers: { Authorization: `Bearer ${approved.token}` },
          });
          assert.equal(rejectedResp.status, 401);
          const rejectedBody = asRecord(await rejectedResp.json());
          const rejectedError = asRecord(rejectedBody.error);
          assert.equal(rejectedError.code, "authorization_state.unsupported_legacy_shape");
          assert.match(String(rejectedError.message ?? ""), TOP_LEVEL_REGEX_71);
          return {
            requestId: rejectedResp.headers.get("Request-Id"),
            stderr: "",
            traceId: rejectedResp.headers.get("PDPP-Reference-Trace-Id"),
          };
        },
      },
      {
        label: "record-list reads",
        queryShape: "record_list",
        streamId: "top_artists",
        trigger: ({ rsUrl, approved }) =>
          runCliExpectFailure(["query", "records", "top_artists", "--rs-url", rsUrl, "--format", "json"], {
            PDPP_CLIENT_TOKEN: approved.token,
          }),
      },
      {
        label: "record-detail reads",
        queryShape: "record_detail",
        requestedRecordId: ({ visibleRecord }) => String(visibleRecord.id),
        streamId: "top_artists",
        trigger: ({ rsUrl, approved, visibleRecord }) =>
          runCliExpectFailure(["query", "get", "top_artists", String(visibleRecord.id), "--rs-url", rsUrl], {
            PDPP_CLIENT_TOKEN: approved.token,
          }),
      },
    ];

    for await (const scenario of scenarios) {
      await withMalformedPolyfillClientGrant(async ({ asUrl, rsUrl, approved, visibleRecord, missingConnectorId }) => {
        const failure = await scenario.trigger({ approved, rsUrl, visibleRecord });
        assert.match(failure.stderr || "Fresh consent is required", TOP_LEVEL_REGEX_72);
        const requestId = failure.requestId || failure.stderr?.match(TOP_LEVEL_REGEX_73)?.[1];
        const traceId = failure.traceId || failure.stderr?.match(TOP_LEVEL_REGEX_74)?.[1];
        assert.ok(requestId, `malformed polyfill client ${scenario.label} should surface a request id`);
        assert.ok(traceId, `malformed polyfill client ${scenario.label} should surface a reference trace id`);

        const trace = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
        assert.ok(trace.json, "expected CLI --format json output to parse");

        assertMalformedPolyfillClientArtifacts({
          events: trace.json.data,
          label: scenario.label,
          missingConnectorId,
          queryShape: scenario.queryShape,
          requestedRecordId:
            typeof scenario.requestedRecordId === "function" ? scenario.requestedRecordId({ visibleRecord }) : null,
          requestId,
          stderr: trace.stderr,
          streamId: scenario.streamId,
          traceId,
        });
      });
    }
  });

  test("grant timeline keeps rejected field-limited changes_since filter artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      const approved = await approveGrant(asUrl, "cli_owner", {
        access_mode: "continuous",
        client_display: { name: "Concert Recommendation App" },
        client_id: "concert_recommendation_app",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "Maintain a concert-recommendation profile over time using the basic top-artist subset",
        source: { id: spotifyManifest.connector_id, kind: "connector" },
        streams: [
          {
            fields: ["id", "name", "genres"],
            name: "top_artists",
          },
        ],
      });

      const changesSince = Buffer.from(JSON.stringify({ kind: "changes_since", version: 0 })).toString("base64");
      const rejectedResp = await fetch(
        `${rsUrl}/v1/streams/top_artists/records?changes_since=${encodeURIComponent(changesSince)}&filter[popularity][eq]=96`,
        { headers: { Authorization: `Bearer ${approved.token}` } }
      );
      assert.equal(rejectedResp.status, 400);
      const rejectedRequestId = rejectedResp.headers.get("Request-Id");
      const rejectedTraceId = rejectedResp.headers.get("PDPP-Reference-Trace-Id");
      assert.ok(rejectedRequestId, "expected rejectedRequestId to be present");
      assert.ok(rejectedRequestId.startsWith("req_"));
      assert.ok(rejectedTraceId, "expected rejectedTraceId to be present");
      assert.ok(rejectedTraceId.startsWith("trc_"));
      const rejectedBody = asRecord(await rejectedResp.json());
      assert.equal(asRecord(rejectedBody.error).code, "invalid_request");
      assert.match(String(asRecord(rejectedBody.error).message ?? ""), TOP_LEVEL_REGEX_CLIENT_FILTER_UNSUPPORTED);

      const timeline = await runCli([
        "grant",
        "timeline",
        approved.grant.grant_id,
        "--as-url",
        asUrl,
        "--format",
        "json",
      ]);
      assert.ok(timeline.json, "expected CLI --format json output to parse");

      const queryReceived = (timeline.json.data || []).find(
        (event) => event.event_type === "query.received" && event.object_id === rejectedRequestId
      );
      assert.ok(queryReceived, "grant timeline should include query.received for rejected changes_since filter reads");
      assert.equal(queryReceived.trace_id, rejectedTraceId);
      assert.equal(queryReceived.stream_id, "top_artists");
      assert.equal(queryReceived.data?.query_shape, "record_list");
      assert.equal(queryReceived.data?.has_changes_since, true);
      assert.equal(asRecord(queryReceived.data?.source).kind, "connector");
      assert.equal(asRecord(queryReceived.data?.source).id, spotifyManifest.connector_id);

      const rejectedEvent = (timeline.json.data || []).find(
        (event) => event.event_type === "query.rejected" && event.object_id === rejectedRequestId
      );
      assert.ok(rejectedEvent, "grant timeline should include query.rejected for rejected changes_since filter reads");
      assert.equal(rejectedEvent.trace_id, rejectedTraceId);
      assert.equal(rejectedEvent.stream_id, "top_artists");
      assert.equal(rejectedEvent.data?.query_shape, "record_list");
      assert.equal(rejectedEvent.data?.has_changes_since, true);
      assert.equal(asRecord(rejectedEvent.data?.source).kind, "connector");
      assert.equal(asRecord(rejectedEvent.data?.source).id, spotifyManifest.connector_id);
      assert.equal(asRecord(rejectedEvent.data?.error).code, "invalid_request");
      assert.match(
        String(asRecord(rejectedEvent.data?.error).message ?? ""),
        TOP_LEVEL_REGEX_CLIENT_FILTER_UNSUPPORTED
      );

      const servedEvent = (timeline.json.data || []).find(
        (event) => event.event_type === "disclosure.served" && event.object_id === rejectedRequestId
      );
      assert.equal(servedEvent, undefined, "rejected changes_since filter reads should not produce disclosure.served");
      assert.equal(timeline.stderr, "");
    });
  });

  test("grant timeline keeps rejected record-detail resource boundaries inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      const approved = await approveGrant(asUrl, "cli_owner", {
        access_mode: "single_use",
        client_display: { name: "Concert Recommendation App" },
        client_id: "concert_recommendation_app",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "Recommend concerts using a chosen artist subset",
        source: { id: spotifyManifest.connector_id, kind: "connector" },
        streams: [
          {
            fields: ["*"],
            name: "top_artists",
            resources: ["spotify:artist:0C0XlULifJtAgn6ZNCW2eu", "spotify:artist:1Xyo4u8uXC1ZmMpatF05PJ"],
          },
        ],
      });

      const rejectedId = "spotify:artist:6eUKZXaKkcviH0Ku9w2n3V";
      const rejectedResp = await fetch(`${rsUrl}/v1/streams/top_artists/records/${encodeURIComponent(rejectedId)}`, {
        headers: { Authorization: `Bearer ${approved.token}` },
      });
      assert.equal(rejectedResp.status, 404);
      const rejectedRequestId = rejectedResp.headers.get("Request-Id");
      const rejectedTraceId = rejectedResp.headers.get("PDPP-Reference-Trace-Id");
      assert.ok(rejectedRequestId, "expected rejectedRequestId to be present");
      assert.ok(rejectedRequestId.startsWith("req_"));
      assert.ok(rejectedTraceId, "expected rejectedTraceId to be present");
      assert.ok(rejectedTraceId.startsWith("trc_"));
      const rejectedBody = asRecord(await rejectedResp.json());
      assert.equal(asRecord(rejectedBody.error).code, "not_found");
      assert.match(String(asRecord(rejectedBody.error).message ?? ""), TOP_LEVEL_REGEX_77);

      const timeline = await runCli([
        "grant",
        "timeline",
        approved.grant.grant_id,
        "--as-url",
        asUrl,
        "--format",
        "json",
      ]);
      assert.ok(timeline.json, "expected CLI --format json output to parse");

      const queryReceived = (timeline.json.data || []).find(
        (event) => event.event_type === "query.received" && event.object_id === rejectedRequestId
      );
      assert.ok(queryReceived, "grant timeline should include query.received for rejected record-detail reads");
      assert.equal(queryReceived.trace_id, rejectedTraceId);
      assert.equal(queryReceived.stream_id, "top_artists");
      assert.equal(queryReceived.data?.query_shape, "record_detail");
      assert.equal(queryReceived.data?.requested_record_id, rejectedId);
      assert.equal(asRecord(queryReceived.data?.source).kind, "connector");
      assert.equal(asRecord(queryReceived.data?.source).id, spotifyManifest.connector_id);

      const rejectedEvent = (timeline.json.data || []).find(
        (event) => event.event_type === "query.rejected" && event.object_id === rejectedRequestId
      );
      assert.ok(rejectedEvent, "grant timeline should include query.rejected for rejected record-detail reads");
      assert.equal(rejectedEvent.trace_id, rejectedTraceId);
      assert.equal(rejectedEvent.stream_id, "top_artists");
      assert.equal(rejectedEvent.data?.query_shape, "record_detail");
      assert.equal(rejectedEvent.data?.requested_record_id, rejectedId);
      assert.equal(asRecord(rejectedEvent.data?.source).kind, "connector");
      assert.equal(asRecord(rejectedEvent.data?.source).id, spotifyManifest.connector_id);
      assert.equal(asRecord(rejectedEvent.data?.error).code, "not_found");
      assert.match(String(asRecord(rejectedEvent.data?.error).message ?? ""), TOP_LEVEL_REGEX_78);

      const servedEvent = (timeline.json.data || []).find(
        (event) => event.event_type === "disclosure.served" && event.object_id === rejectedRequestId
      );
      assert.equal(servedEvent, undefined, "rejected record-detail reads should not produce disclosure.served");
      assert.equal(timeline.stderr, "");
    });
  });

  test(
    "grant timeline keeps rejected stream-boundary client reads inspectable across metadata, record-list, and record-detail routes",
    async () => {
      await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
        const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
        await seedSpotify(rsUrl, spotifyManifest, ownerToken);

        const ownerListResp = await fetchJson<RsRecordsPage>(
          `${rsUrl}/v1/streams/saved_tracks/records?connector_id=${encodeURIComponent(spotifyManifest.connector_id)}&limit=1`,
          { headers: { Authorization: `Bearer ${ownerToken}` } }
        );
        const hiddenRecord = ownerListResp.body.data?.[0];
        assert.ok(hiddenRecord, "expected an owner-visible saved_tracks record outside the client grant");
        assert.ok(hiddenRecord.id, "expected the hidden saved_tracks record to carry an id");

        await approveGrant(asUrl, "cli_owner", {
          access_mode: "single_use",
          client_display: { name: "Concert Recommendation App" },
          client_id: "concert_recommendation_app",
          purpose_code: "https://pdpp.dev/purpose/personalization",
          purpose_description: "Recommend concerts using top artists only",
          source: { id: spotifyManifest.connector_id, kind: "connector" },
          streams: [{ name: "top_artists", view: "basic" }],
        });

        const scenarios = [
          {
            expectedBodyMessage: TOP_LEVEL_REGEX_STREAM_RECENTLY_PLAYED_NOT_IN_GRANT,
            expectedCode: "grant_stream_not_allowed",
            expectedTimelineMessage: TOP_LEVEL_REGEX_STREAM_RECENTLY_PLAYED_NOT_IN_GRANT,
            expectStatus: 403,
            label: "stream-metadata reads",
            queryShape: "stream_metadata",
            streamId: "recently_played",
            trigger: (token: string) =>
              fetch(`${rsUrl}/v1/streams/recently_played`, {
                headers: { Authorization: `Bearer ${token}` },
              }),
          },
          {
            expectedBodyMessage: TOP_LEVEL_REGEX_STREAM_RECENTLY_PLAYED_NOT_IN_GRANT,
            expectedCode: "grant_stream_not_allowed",
            expectedTimelineMessage: TOP_LEVEL_REGEX_STREAM_RECENTLY_PLAYED_NOT_IN_GRANT,
            expectStatus: 403,
            label: "record-list reads",
            queryShape: "record_list",
            streamId: "recently_played",
            trigger: (token: string) =>
              fetch(`${rsUrl}/v1/streams/recently_played/records?limit=1`, {
                headers: { Authorization: `Bearer ${token}` },
              }),
          },
          {
            expectedBodyMessage: TOP_LEVEL_REGEX_STREAM_SAVED_TRACKS_NOT_IN_GRANT,
            expectedCode: "grant_stream_not_allowed",
            expectedTimelineMessage: TOP_LEVEL_REGEX_STREAM_SAVED_TRACKS_NOT_IN_GRANT,
            expectStatus: 403,
            label: "record-detail reads",
            queryShape: "record_detail",
            requestedRecordId: hiddenRecord.id,
            streamId: "saved_tracks",
            trigger: (token: string) =>
              fetch(`${rsUrl}/v1/streams/saved_tracks/records/${encodeURIComponent(String(hiddenRecord.id))}`, {
                headers: { Authorization: `Bearer ${token}` },
              }),
          },
        ];

        for await (const scenario of scenarios) {
          const approved = await approveGrant(asUrl, "cli_owner", {
            access_mode: "continuous",
            client_display: { name: "Concert Recommendation App" },
            client_id: "concert_recommendation_app",
            purpose_code: "https://pdpp.dev/purpose/personalization",
            purpose_description: "Recommend concerts using top artists only",
            source: { id: spotifyManifest.connector_id, kind: "connector" },
            streams: [{ name: "top_artists", view: "basic" }],
          });
          const rejectedResp = await scenario.trigger(approved.token);
          const rejectedBody = asRecord(await rejectedResp.clone().json());
          assert.equal(rejectedResp.status, scenario.expectStatus, JSON.stringify({ body: rejectedBody, scenario }));
          const rejectedRequestId = rejectedResp.headers.get("Request-Id");
          const rejectedTraceId = rejectedResp.headers.get("PDPP-Reference-Trace-Id");
          assert.ok(rejectedRequestId, "expected rejectedRequestId to be present");
          assert.ok(rejectedRequestId.startsWith("req_"));
          assert.ok(rejectedTraceId, "expected rejectedTraceId to be present");
          assert.ok(rejectedTraceId.startsWith("trc_"));
          assert.equal(asRecord(rejectedBody.error).code, scenario.expectedCode);
          assert.match(String(asRecord(rejectedBody.error).message ?? ""), scenario.expectedBodyMessage);

          const timeline = await runCli([
            "grant",
            "timeline",
            approved.grant.grant_id,
            "--as-url",
            asUrl,
            "--format",
            "json",
          ]);
          assert.ok(timeline.json, "expected CLI --format json output to parse");

          const queryReceived = (timeline.json.data || []).find(
            (event) => event.event_type === "query.received" && event.object_id === rejectedRequestId
          );
          assert.ok(queryReceived, `grant timeline should include query.received for rejected ${scenario.label}`);
          assert.equal(queryReceived.trace_id, rejectedTraceId);
          assert.equal(queryReceived.stream_id, scenario.streamId);
          assert.equal(queryReceived.data?.query_shape, scenario.queryShape);
          assert.equal(queryReceived.data?.requested_record_id ?? null, scenario.requestedRecordId ?? null);
          if (scenario.expectStatus === 403) {
            assert.equal(asRecord(queryReceived.data?.source).kind, "connector");
            assert.equal(asRecord(queryReceived.data?.source).id, spotifyManifest.connector_id);
          } else {
            assert.equal(queryReceived.data?.source, undefined);
          }

          const rejectedEvent = (timeline.json.data || []).find(
            (event) => event.event_type === "query.rejected" && event.object_id === rejectedRequestId
          );
          assert.ok(rejectedEvent, `grant timeline should include query.rejected for rejected ${scenario.label}`);
          assert.equal(rejectedEvent.trace_id, rejectedTraceId);
          assert.equal(rejectedEvent.stream_id, scenario.streamId);
          assert.equal(rejectedEvent.data?.query_shape, scenario.queryShape);
          assert.equal(rejectedEvent.data?.requested_record_id ?? null, scenario.requestedRecordId ?? null);
          if (scenario.expectStatus === 403) {
            assert.equal(asRecord(rejectedEvent.data?.source).kind, "connector");
            assert.equal(asRecord(rejectedEvent.data?.source).id, spotifyManifest.connector_id);
          } else {
            assert.equal(rejectedEvent.data?.source, undefined);
          }
          assert.equal(asRecord(rejectedEvent.data?.error).code, scenario.expectedCode);
          assert.match(String(asRecord(rejectedEvent.data?.error).message ?? ""), scenario.expectedTimelineMessage);

          const servedEvent = (timeline.json.data || []).find(
            (event) => event.event_type === "disclosure.served" && event.object_id === rejectedRequestId
          );
          assert.equal(servedEvent, undefined, `rejected ${scenario.label} should not produce disclosure.served`);
          assert.equal(timeline.stderr, "");
        }
      });
    }
  );

  test("grant timeline keeps rejected record-detail time-range boundaries inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      const since = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
      const approved = await approveGrant(asUrl, "cli_owner", {
        access_mode: "single_use",
        client_display: { name: "Concert Recommendation App" },
        client_id: "concert_recommendation_app",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "Recommend concerts from recent listening only",
        source: { id: spotifyManifest.connector_id, kind: "connector" },
        streams: [
          {
            fields: ["*"],
            name: "top_artists",
            time_range: { since },
          },
        ],
      });

      const ownerRecordsResp = await fetch(
        `${rsUrl}/v1/streams/top_artists/records?connector_id=${encodeURIComponent(spotifyManifest.connector_id)}&limit=20`,
        { headers: { Authorization: `Bearer ${ownerToken}` } }
      );
      assert.equal(ownerRecordsResp.status, 200);
      const ownerRecordsBody = (await ownerRecordsResp.json()) as RsRecordsPage;
      const ownerRecords = ownerRecordsBody.data || [];

      const clientRecordsResp = await fetch(`${rsUrl}/v1/streams/top_artists/records?limit=20`, {
        headers: { Authorization: `Bearer ${approved.token}` },
      });
      assert.equal(clientRecordsResp.status, 200);
      const clientRecordsBody = (await clientRecordsResp.json()) as RsRecordsPage;
      const clientRecords = clientRecordsBody.data || [];

      const visibleIds = new Set(clientRecords.map((record) => record.id));
      const hiddenRecord = ownerRecords.find((record) => !visibleIds.has(record.id));
      assert.ok(hiddenRecord, "expected at least one owner-visible record outside the grant time_range");
      assert.ok(hiddenRecord.id, "expected the hidden record to carry an id");

      const rejectedResp = await fetch(
        `${rsUrl}/v1/streams/top_artists/records/${encodeURIComponent(hiddenRecord.id)}`,
        {
          headers: { Authorization: `Bearer ${approved.token}` },
        }
      );
      assert.equal(rejectedResp.status, 404);
      const rejectedRequestId = rejectedResp.headers.get("Request-Id");
      const rejectedTraceId = rejectedResp.headers.get("PDPP-Reference-Trace-Id");
      assert.ok(rejectedRequestId, "expected rejectedRequestId to be present");
      assert.ok(rejectedRequestId.startsWith("req_"));
      assert.ok(rejectedTraceId, "expected rejectedTraceId to be present");
      assert.ok(rejectedTraceId.startsWith("trc_"));
      const rejectedBody = asRecord(await rejectedResp.json());
      assert.equal(asRecord(rejectedBody.error).code, "not_found");
      assert.match(String(asRecord(rejectedBody.error).message ?? ""), TOP_LEVEL_REGEX_82);

      const timeline = await runCli([
        "grant",
        "timeline",
        approved.grant.grant_id,
        "--as-url",
        asUrl,
        "--format",
        "json",
      ]);
      assert.ok(timeline.json, "expected CLI --format json output to parse");

      const queryReceived = (timeline.json.data || []).find(
        (event) => event.event_type === "query.received" && event.object_id === rejectedRequestId
      );
      assert.ok(
        queryReceived,
        "grant timeline should include query.received for rejected time-range record-detail reads"
      );
      assert.equal(queryReceived.trace_id, rejectedTraceId);
      assert.equal(queryReceived.stream_id, "top_artists");
      assert.equal(queryReceived.data?.query_shape, "record_detail");
      assert.equal(queryReceived.data?.requested_record_id, hiddenRecord.id);
      assert.equal(asRecord(queryReceived.data?.source).kind, "connector");
      assert.equal(asRecord(queryReceived.data?.source).id, spotifyManifest.connector_id);

      const rejectedEvent = (timeline.json.data || []).find(
        (event) => event.event_type === "query.rejected" && event.object_id === rejectedRequestId
      );
      assert.ok(
        rejectedEvent,
        "grant timeline should include query.rejected for rejected time-range record-detail reads"
      );
      assert.equal(rejectedEvent.trace_id, rejectedTraceId);
      assert.equal(rejectedEvent.stream_id, "top_artists");
      assert.equal(rejectedEvent.data?.query_shape, "record_detail");
      assert.equal(rejectedEvent.data?.requested_record_id, hiddenRecord.id);
      assert.equal(asRecord(rejectedEvent.data?.source).kind, "connector");
      assert.equal(asRecord(rejectedEvent.data?.source).id, spotifyManifest.connector_id);
      assert.equal(asRecord(rejectedEvent.data?.error).code, "not_found");
      assert.match(String(asRecord(rejectedEvent.data?.error).message ?? ""), TOP_LEVEL_REGEX_83);

      const servedEvent = (timeline.json.data || []).find(
        (event) => event.event_type === "disclosure.served" && event.object_id === rejectedRequestId
      );
      assert.equal(
        servedEvent,
        undefined,
        "rejected time-range record-detail reads should not produce disclosure.served"
      );
      assert.equal(timeline.stderr, "");
    });
  });
});
