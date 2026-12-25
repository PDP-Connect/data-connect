// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { accessTokenIdOf } from "../lib/access-token-id.ts";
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
  runCliSpawned,
  runCliExpectFailureSpawned,
  seedNorthstar,
  seedSpotify,
  type ApprovedGrant,
  type RsRecordsPage,
  type TestManifest,
  type TestServer,
  withHarness,
  withNativeHarness,
} from "./cli.fixture.ts";

const TOP_LEVEL_REGEX_91 = /Unknown connector: missing_spotify_connector/;
const TOP_LEVEL_REGEX_92 = /Unknown connector: missing_spotify_connector/;
const TOP_LEVEL_REGEX_93 = /view and fields are mutually exclusive/;
const TOP_LEVEL_REGEX_94 = /Request ID: req_/;
const TOP_LEVEL_REGEX_95 = /Reference trace ID: trc_/;
const TOP_LEVEL_REGEX_96 = /Fresh consent is required/;
const TOP_LEVEL_REGEX_97 = /Request ID: req_/;
const TOP_LEVEL_REGEX_98 = /Reference trace ID: trc_/;
const TOP_LEVEL_REGEX_99 = /Grant has been revoked/;
const TOP_LEVEL_REGEX_100 = /Request ID: req_/;
const TOP_LEVEL_REGEX_101 = /Reference trace ID: trc_/;
const TOP_LEVEL_REGEX_102 = /Grant has expired/;
const TOP_LEVEL_REGEX_103 = /Request ID: req_/;
const TOP_LEVEL_REGEX_104 = /Reference trace ID: trc_/;
const TOP_LEVEL_REGEX_105 = /Fresh consent is required/;
const TOP_LEVEL_REGEX_106 = /Grant has been revoked/;
const TOP_LEVEL_REGEX_107 = /Grant has expired/;
const TOP_LEVEL_REGEX_108 = /Fresh consent is required/;
const TOP_LEVEL_REGEX_109 = /Grant has been revoked/;
const TOP_LEVEL_REGEX_110 = /Grant has expired/;
const TOP_LEVEL_REGEX_111 = /Request ID: (req_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_112 = /Reference trace ID: (trc_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_113 = /Fresh consent is required/;
const TOP_LEVEL_REGEX_114 = /Request ID: (req_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_115 = /Reference trace ID: (trc_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_116 = /view and fields are mutually exclusive/;
const TOP_LEVEL_REGEX_117 = /Request ID: (req_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_118 = /Reference trace ID: (trc_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_119 = /view and fields are mutually exclusive/;

// Shared by the two 'auth-gate ... stay inspectable' tests below, each of
// which builds its own scenario table (grant_invalid/grant_revoked/
// grant_expired) with a `prepare()` step that mutates DB/server state
// before the CLI is invoked.
interface AuthGatePrepareContext {
  readonly approved: ApprovedGrant;
  readonly asUrl: string;
  readonly dbPath: string;
  readonly nativeManifest: TestManifest;
  readonly server: TestServer;
}

interface AuthGateScenario {
  readonly expectedMessage: RegExp;
  readonly name: string;
  readonly prepare: (ctx: AuthGatePrepareContext) => Promise<TestServer>;
}

// Retain the original parent label in Node's full names for these subtests.
describe("PDPP CLI smoke", () => {
  test("trace show returns the enclosing trace for an issued grant", async () => {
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

      const timeline = await runCli([
        "grant",
        "timeline",
        approved.grant.grant_id,
        "--rs-url",
        rsUrl,
        "--format",
        "json",
      ]);
      assert.ok(timeline.json, "expected CLI --format json output to parse");
      const traceId = timeline.json.trace_id;
      assert.ok(typeof traceId === "string", "expected a string trace_id");

      const result = await runCliSpawned(["trace", "show", traceId, "--rs-url", rsUrl, "--format", "json"]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "trace");
      assert.equal(result.json.trace_id, traceId);
      assert.ok(Array.isArray(result.json.data));
      assert.ok(result.json.data.some((event) => event.event_type === "grant.issued"));
      assert.ok(result.json.data.some((event) => event.event_type === "token.issued"));
      assert.equal(result.stderr, "");
    });
  });

  test("trace show keeps owner mutation artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");

      const ingestResp = await fetch(
        `${rsUrl}/v1/ingest/top_artists?connector_id=${encodeURIComponent(spotifyManifest.connector_id)}`,
        {
          body: [
            JSON.stringify({
              data: { id: "cli_trace_owner_mutation", name: "CLI Trace Artist" },
              emitted_at: "2026-04-18T00:00:00Z",
              key: "cli_trace_owner_mutation",
            }),
            '{"bad":',
          ].join("\n"),
          headers: {
            Authorization: `Bearer ${ownerToken}`,
            "Content-Type": "application/x-ndjson",
          },
          method: "POST",
        }
      );
      assert.equal(ingestResp.status, 200);
      const ingestTraceId = ingestResp.headers.get("PDPP-Reference-Trace-Id");
      assert.ok(ingestTraceId, "expected ingestTraceId to be present");
      assert.ok(ingestTraceId.startsWith("trc_mut_"));

      const ingestTrace = await runCli(["trace", "show", ingestTraceId, "--as-url", asUrl, "--format", "json"]);
      assert.ok(ingestTrace.json, "expected CLI --format json output to parse");
      const ingestRequested = (ingestTrace.json.data || []).find((event) => event.event_type === "mutation.requested");
      assert.ok(ingestRequested, "trace show should include mutation.requested for owner ingest");
      assert.equal(ingestRequested.data?.operation, "ingest_records");
      assert.equal(asRecord(ingestRequested.data?.source).kind, "connector");
      assert.equal(asRecord(ingestRequested.data?.source).id, SPOTIFY_CONNECTOR_KEY);

      const ingestCompleted = (ingestTrace.json.data || []).find((event) => event.event_type === "mutation.completed");
      assert.ok(ingestCompleted, "trace show should include mutation.completed for owner ingest");
      assert.equal(ingestCompleted.data?.records_accepted, 1);
      assert.equal(ingestCompleted.data?.records_rejected, 1);

      const rejectedDeleteResp = await fetch(
        `${rsUrl}/v1/streams/top_artists/records?connector_id=${encodeURIComponent("missing_spotify_connector")}`,
        {
          headers: { Authorization: `Bearer ${ownerToken}` },
          method: "DELETE",
        }
      );
      assert.equal(rejectedDeleteResp.status, 404);
      const rejectedDeleteTraceId = rejectedDeleteResp.headers.get("PDPP-Reference-Trace-Id");
      assert.ok(rejectedDeleteTraceId, "expected rejectedDeleteTraceId to be present");
      assert.ok(rejectedDeleteTraceId.startsWith("trc_mut_"));

      const rejectedDeleteTrace = await runCli([
        "trace",
        "show",
        rejectedDeleteTraceId,
        "--as-url",
        asUrl,
        "--format",
        "json",
      ]);
      assert.ok(rejectedDeleteTrace.json, "expected CLI --format json output to parse");
      const rejectedDelete = (rejectedDeleteTrace.json.data || []).find(
        (event) => event.event_type === "mutation.rejected"
      );
      assert.ok(rejectedDelete, "trace show should include mutation.rejected for owner delete failures");
      assert.equal(rejectedDelete.data?.operation, "delete_stream_records");
      assert.equal(asRecord(rejectedDelete.data?.error).code, "not_found");
      assert.match(String(asRecord(rejectedDelete.data?.error).message ?? ""), TOP_LEVEL_REGEX_91);
    });
  });

  test("trace show keeps malformed polyfill owner mutation artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      getDb()
        .prepare(`
        UPDATE connectors
        SET manifest = ?
        WHERE connector_id = ?
      `)
        .run(
          '{"connector_id":"https://registry.pdpp.dev/connectors/spotify","streams":[{"name":"top_artists","primary_key":["missing_id"]}]}',
          SPOTIFY_CONNECTOR_KEY
        );

      const rejectedResp = await fetch(
        `${rsUrl}/v1/streams/top_artists/records?connector_id=${encodeURIComponent(spotifyManifest.connector_id)}`,
        {
          headers: { Authorization: `Bearer ${ownerToken}` },
          method: "DELETE",
        }
      );
      assert.equal(rejectedResp.status, 400);
      const rejectedBody = asRecord(await rejectedResp.json());
      assert.equal(asRecord(rejectedBody.error).code, "connector_invalid");
      // Owner mutation routes canonicalize the connector id at the namespace
      // boundary, so traces and diagnostics carry the operational key even
      // when the caller supplied the first-party manifest URL.
      assert.match(
        String(asRecord(rejectedBody.error).message ?? ""),
        new RegExp(`Connector manifest for ${SPOTIFY_CONNECTOR_KEY} is malformed or no longer valid`)
      );
      const requestId = rejectedResp.headers.get("Request-Id");
      const traceId = rejectedResp.headers.get("PDPP-Reference-Trace-Id");
      assert.ok(requestId, "malformed polyfill owner mutation should surface a request id");
      assert.ok(traceId, "malformed polyfill owner mutation should surface a reference trace id");

      const trace = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
      assert.ok(trace.json, "expected CLI --format json output to parse");

      const mutationRejected = (trace.json.data || []).find(
        (event) => event.event_type === "mutation.rejected" && event.object_id === requestId
      );
      assert.ok(mutationRejected, "trace show should include mutation.rejected for malformed polyfill owner mutations");
      assert.equal(mutationRejected.data?.operation, "delete_stream_records");
      assert.equal(asRecord(mutationRejected.data?.source).kind, "connector");
      assert.equal(asRecord(mutationRejected.data?.source).id, SPOTIFY_CONNECTOR_KEY);
      assert.equal(asRecord(mutationRejected.data?.error).code, "connector_invalid");
      assert.match(
        String(asRecord(mutationRejected.data?.error).message ?? ""),
        new RegExp(`Connector manifest for ${SPOTIFY_CONNECTOR_KEY} is malformed or no longer valid`)
      );
    });
  });

  test("trace show keeps owner state artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");

      const updateResp = await fetch(`${rsUrl}/v1/state/${encodeURIComponent(spotifyManifest.connector_id)}`, {
        body: JSON.stringify({ state: { top_artists: { cursor: "cli_trace_state_cursor" } } }),
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
        },
        method: "PUT",
      });
      assert.equal(updateResp.status, 200);
      const updateTraceId = updateResp.headers.get("PDPP-Reference-Trace-Id");
      assert.ok(updateTraceId, "expected updateTraceId to be present");
      assert.ok(updateTraceId.startsWith("trc_state"));

      const updateTrace = await runCli(["trace", "show", updateTraceId, "--as-url", asUrl, "--format", "json"]);
      assert.ok(updateTrace.json, "expected CLI --format json output to parse");
      const stateRequested = (updateTrace.json.data || []).find((event) => event.event_type === "state.requested");
      assert.ok(stateRequested, "trace show should include state.requested for owner state writes");
      assert.equal(stateRequested.data?.state_scope, "owner");
      assert.equal(stateRequested.data?.operation, "write");
      assert.deepEqual(stateRequested.data?.requested_streams, ["top_artists"]);
      assert.equal(asRecord(stateRequested.data?.source).kind, "connector");
      assert.equal(asRecord(stateRequested.data?.source).id, SPOTIFY_CONNECTOR_KEY);

      const stateUpdated = (updateTrace.json.data || []).find((event) => event.event_type === "state.updated");
      assert.ok(stateUpdated, "trace show should include state.updated for owner state writes");
      assert.deepEqual(stateUpdated.data?.persisted_streams, ["top_artists"]);

      const rejectedResp = await fetch(`${rsUrl}/v1/state/${encodeURIComponent("missing_spotify_connector")}`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(rejectedResp.status, 404);
      const rejectedTraceId = rejectedResp.headers.get("PDPP-Reference-Trace-Id");
      assert.ok(rejectedTraceId, "expected rejectedTraceId to be present");
      assert.ok(rejectedTraceId.startsWith("trc_state"));

      const rejectedTrace = await runCli(["trace", "show", rejectedTraceId, "--as-url", asUrl, "--format", "json"]);
      assert.ok(rejectedTrace.json, "expected CLI --format json output to parse");
      const stateRejected = (rejectedTrace.json.data || []).find((event) => event.event_type === "state.rejected");
      assert.ok(stateRejected, "trace show should include state.rejected for owner state failures");
      assert.equal(stateRejected.data?.state_scope, "owner");
      assert.equal(stateRejected.data?.operation, "read");
      assert.equal(asRecord(stateRejected.data?.error).code, "not_found");
      assert.match(String(asRecord(stateRejected.data?.error).message ?? ""), TOP_LEVEL_REGEX_92);
    });
  });

  test("trace show keeps malformed polyfill owner state artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");

      getDb()
        .prepare(`
        UPDATE connectors
        SET manifest = ?
        WHERE connector_id = ?
      `)
        .run(
          '{"connector_id":"https://registry.pdpp.dev/connectors/spotify","streams":[{"name":"top_artists","primary_key":["missing_id"]}]}',
          SPOTIFY_CONNECTOR_KEY
        );

      const rejectedResp = await fetch(`${rsUrl}/v1/state/${encodeURIComponent(spotifyManifest.connector_id)}`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });

      assert.equal(rejectedResp.status, 400);
      const rejectedBody = asRecord(await rejectedResp.json());
      assert.equal(asRecord(rejectedBody.error).code, "connector_invalid");
      // Owner state routes canonicalize the connector id at the namespace
      // boundary, so traces and diagnostics carry the operational key even
      // when the caller supplied the first-party manifest URL.
      assert.match(
        String(asRecord(rejectedBody.error).message ?? ""),
        new RegExp(`Connector manifest for ${SPOTIFY_CONNECTOR_KEY} is malformed or no longer valid`)
      );
      const requestId = rejectedResp.headers.get("Request-Id");
      const traceId = rejectedResp.headers.get("PDPP-Reference-Trace-Id");
      assert.ok(requestId, "malformed polyfill owner state read should surface a request id");
      assert.ok(traceId, "malformed polyfill owner state read should surface a reference trace id");

      const trace = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
      assert.ok(trace.json, "expected CLI --format json output to parse");

      const stateRejected = (trace.json.data || []).find(
        (event) => event.event_type === "state.rejected" && event.object_id === requestId
      );
      assert.ok(stateRejected, "trace show should include state.rejected for malformed polyfill owner state reads");
      assert.equal(stateRejected.data?.state_scope, "owner");
      assert.equal(stateRejected.data?.operation, "read");
      assert.equal(asRecord(stateRejected.data?.source).kind, "connector");
      assert.equal(asRecord(stateRejected.data?.source).id, SPOTIFY_CONNECTOR_KEY);
      assert.equal(asRecord(stateRejected.data?.error).code, "connector_invalid");
      assert.match(
        String(asRecord(stateRejected.data?.error).message ?? ""),
        new RegExp(`Connector manifest for ${SPOTIFY_CONNECTOR_KEY} is malformed or no longer valid`)
      );
    });
  });

  test("owner streams lists seeded streams through the RS", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      const result = await runCliSpawned(
        ["owner", "streams", "--connector-id", spotifyManifest.connector_id, "--rs-url", rsUrl, "--format", "json"],
        { PDPP_OWNER_TOKEN: ownerToken }
      );
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "list");
      assert.ok(Array.isArray(result.json.data));
      assert.ok(result.json.data.some((stream) => stream.name === "top_artists"));
      assert.ok(result.json.data.some((stream) => stream.name === "saved_tracks"));
      assert.ok(result.json.request_id?.startsWith("req_"));
      assert.ok(typeof result.json.reference_trace_id === "string" && result.json.reference_trace_id.length > 0);
      assert.equal(result.stderr, "");
    });
  });

  test("client query streams uses a granted client token against the RS", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      const approved = await approveGrant(asUrl, "cli_owner", {
        access_mode: "continuous",
        client_id: "concert_recommendation_app",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "Maintain a concert-recommendation profile over time",
        source: { id: spotifyManifest.connector_id, kind: "connector" },
        streams: [{ name: "top_artists", view: "basic" }],
      });

      const result = await runCliSpawned(["query", "streams", "--rs-url", rsUrl, "--format", "json"], {
        PDPP_CLIENT_TOKEN: approved.token,
      });
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "list");
      assert.ok(Array.isArray(result.json.data));
      assert.deepEqual(
        result.json.data.map((stream) => stream.name),
        ["top_artists"]
      );
      assert.ok(result.json.request_id?.startsWith("req_"));
      assert.ok(typeof result.json.reference_trace_id === "string" && result.json.reference_trace_id.length > 0);
      assert.equal(result.stderr, "");
    });
  });

  test("client query records surfaces request and reference trace ids from the RS", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      const approved = await approveGrant(asUrl, "cli_owner", {
        access_mode: "continuous",
        client_id: "concert_recommendation_app",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "Maintain a concert-recommendation profile over time",
        source: { id: spotifyManifest.connector_id, kind: "connector" },
        streams: [{ name: "top_artists", view: "basic" }],
      });

      const result = await runCli(["query", "records", "top_artists", "--rs-url", rsUrl, "--format", "json"], {
        PDPP_CLIENT_TOKEN: approved.token,
      });
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "list");
      assert.ok(Array.isArray(result.json.data));
      assert.ok(result.json.request_id?.startsWith("req_"));
      assert.ok(typeof result.json.reference_trace_id === "string" && result.json.reference_trace_id.length > 0);
      assert.equal(result.stderr, "");
    });
  });

  test("client query commands exit 4 on a grant denial and 3 on a rejected token", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);
      const approved = await approveGrant(asUrl, "cli_owner", {
        access_mode: "continuous",
        client_id: "concert_recommendation_app",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "Maintain a concert-recommendation profile over time",
        source: { id: spotifyManifest.connector_id, kind: "connector" },
        streams: [{ name: "top_artists", view: "basic" }],
      });

      // A valid token naming a stream outside its grant is a 403 permission
      // denial (spec-core §8 Errors), which the CLI reports as exit 4.
      for (const [args, expectedMessage] of [
        [
          ["query", "records", "recently_played", "--rs-url", rsUrl, "--format", "json"],
          TOP_LEVEL_REGEX_STREAM_RECENTLY_PLAYED_NOT_IN_GRANT,
        ],
        [
          ["query", "get", "saved_tracks", "any-id", "--rs-url", rsUrl, "--format", "json"],
          TOP_LEVEL_REGEX_STREAM_SAVED_TRACKS_NOT_IN_GRANT,
        ],
      ] as const) {
        const denied = await runCliExpectFailureSpawned(args, { PDPP_CLIENT_TOKEN: approved.token });
        assert.equal(denied.code, 4, `${args.join(" ")}: ${denied.stderr}${denied.stdout}`);
        assert.match(denied.stderr, expectedMessage);
      }

      // A presented but rejected token is a 401, which the CLI reports as exit 3.
      const rejected = await runCliExpectFailureSpawned(
        ["query", "records", "top_artists", "--rs-url", rsUrl, "--format", "json"],
        { PDPP_CLIENT_TOKEN: "not-a-real-token" }
      );
      assert.equal(rejected.code, 3, `${rejected.stderr}${rejected.stdout}`);
    });
  });

  test("client query records and get preserve field-limited disclosure projections", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      const approved = await approveGrant(asUrl, "cli_owner", {
        access_mode: "single_use",
        client_id: "concert_recommendation_app",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "Recommend concerts using the basic top-artist subset",
        source: { id: spotifyManifest.connector_id, kind: "connector" },
        streams: [
          {
            fields: ["id", "name", "genres"],
            name: "top_artists",
          },
        ],
      });

      const listResult = await runCli(
        ["query", "records", "top_artists", "--rs-url", rsUrl, "--format", "json", "--limit", "1"],
        { PDPP_CLIENT_TOKEN: approved.token }
      );
      assert.ok(listResult.json, "expected CLI --format json output to parse");

      assert.equal(listResult.json.object, "list");
      const firstRecord = listResult.json.data?.[0];
      assert.ok(firstRecord, "expected at least one granted record from CLI query records");
      assert.deepEqual(Object.keys(firstRecord.data || {}).sort(), ["genres", "id", "name"]);
      assert.ok(!("popularity" in (firstRecord.data || {})));
      assert.ok(!("followers" in (firstRecord.data || {})));
      assert.ok(!("image_url" in (firstRecord.data || {})));
      assert.ok(!("source_updated_at" in (firstRecord.data || {})));
      assert.ok(listResult.json.request_id?.startsWith("req_"));
      assert.ok(
        typeof listResult.json.reference_trace_id === "string" && listResult.json.reference_trace_id.length > 0
      );
      assert.equal(listResult.stderr, "");

      const detailResult = await runCli(
        ["query", "get", "top_artists", String(firstRecord.id), "--rs-url", rsUrl, "--format", "json"],
        { PDPP_CLIENT_TOKEN: approved.token }
      );
      assert.ok(detailResult.json, "expected CLI --format json output to parse");

      assert.equal(detailResult.json.object, "record");
      assert.deepEqual(Object.keys(detailResult.json.data || {}).sort(), ["genres", "id", "name"]);
      assert.ok(!("popularity" in (detailResult.json.data || {})));
      assert.ok(!("followers" in (detailResult.json.data || {})));
      assert.ok(!("image_url" in (detailResult.json.data || {})));
      assert.ok(!("source_updated_at" in (detailResult.json.data || {})));
      assert.ok(detailResult.json.request_id?.startsWith("req_"));
      assert.ok(
        typeof detailResult.json.reference_trace_id === "string" && detailResult.json.reference_trace_id.length > 0
      );
      assert.equal(detailResult.stderr, "");
    });
  });

  test("client query records keeps resource-limited pagination honest", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      const ownerRecordsResp = await fetch(
        `${rsUrl}/v1/streams/top_artists/records?connector_id=${encodeURIComponent(spotifyManifest.connector_id)}&limit=20`,
        { headers: { Authorization: `Bearer ${ownerToken}` } }
      );
      assert.equal(ownerRecordsResp.status, 200);
      const ownerRecordsBody = (await ownerRecordsResp.json()) as RsRecordsPage;
      const ownerRecords = ownerRecordsBody.data || [];
      const [mostRecentVisible] = ownerRecords;
      assert.ok(
        mostRecentVisible,
        "expected at least one owner-visible record to scope the CLI resource-limited grant"
      );

      const approved = await approveGrant(asUrl, "cli_owner", {
        access_mode: "single_use",
        client_id: "concert_recommendation_app",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "Recommend concerts using only the latest permitted artist",
        source: { id: spotifyManifest.connector_id, kind: "connector" },
        streams: [
          {
            fields: ["*"],
            name: "top_artists",
            resources: [mostRecentVisible.id],
          },
        ],
      });

      const result = await runCli(
        ["query", "records", "top_artists", "--rs-url", rsUrl, "--format", "json", "--limit", "1"],
        { PDPP_CLIENT_TOKEN: approved.token }
      );
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "list");
      assert.equal(
        result.json.has_more,
        false,
        "CLI query records should not claim more pages when only hidden records remain"
      );
      assert.ok(
        !result.json.next_cursor,
        "CLI query records should not expose next_cursor when no more visible records exist"
      );
      assert.equal(result.json.data?.length, 1);
      assert.equal(result.json.data?.[0]?.id, mostRecentVisible.id);
      assert.ok(result.json.request_id?.startsWith("req_"));
      assert.ok(typeof result.json.reference_trace_id === "string" && result.json.reference_trace_id.length > 0);
      assert.equal(result.stderr, "");
    });
  });

  test("owner streams works without --connector-id against a native provider RS", async () => {
    await withNativeHarness(async ({ asUrl, rsUrl, nativeManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedNorthstar(nativeManifest);

      const result = await runCli(["owner", "streams", "--rs-url", rsUrl, "--format", "json"], {
        PDPP_OWNER_TOKEN: ownerToken,
      });
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "list");
      assert.ok(Array.isArray(result.json.data));
      assert.deepEqual(
        result.json.data.map((stream) => stream.name),
        ["pay_statements", "equity_grants", "benefits_enrollments"]
      );
      assert.ok(result.json.request_id?.startsWith("req_"));
      assert.ok(result.json.reference_trace_id?.startsWith("trc_qry_"));
      assert.equal(result.stderr, "");
    });
  });

  test("client query failures surface request and reference trace ids on stderr", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      const approved = await approveGrant(asUrl, "cli_owner", {
        access_mode: "continuous",
        client_id: "concert_recommendation_app",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        purpose_description: "Maintain a concert-recommendation profile over time",
        source: { id: spotifyManifest.connector_id, kind: "connector" },
        streams: [{ name: "top_artists", view: "basic" }],
      });

      const result = await runCliExpectFailureSpawned(
        ["query", "records", "top_artists", "--rs-url", rsUrl, "--view", "basic", "--fields", "id"],
        { PDPP_CLIENT_TOKEN: approved.token }
      );

      assert.equal(result.code, 1);
      assert.match(result.stderr, TOP_LEVEL_REGEX_93);
      assert.match(result.stderr, TOP_LEVEL_REGEX_94);
      assert.match(result.stderr, TOP_LEVEL_REGEX_95);
    });
  });

  test(
    "client auth-gate damaged-grant failures still surface request and reference trace ids on stderr",
    async () => {
      const { dbPath, cleanup } = createTempDbPath();
      const nativeManifest = JSON.parse(
        readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/northstar-hr.json"), "utf8")
      );
      let server = await startServer({
        ownerAuthSubjectId: "cli_owner",
        asPort: await loopbackPort(),
        dbPath,
        nativeManifest,
        preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
        quiet: true,
        rsPort: await loopbackPort(),
        ...TEST_INTROSPECTION_SERVER_OPTS,
      });
      const asUrl = `http://localhost:${server.asPort}`;
      const rsUrl = `http://localhost:${server.rsPort}`;

      try {
        await seedNorthstar(nativeManifest);

        const approved = await approveGrant(asUrl, "cli_owner", {
          access_mode: "continuous",
          client_id: "longview",
          purpose_code: "https://pdpp.dev/purpose/financial_planning",
          purpose_description: "Support compensation planning and verification",
          source: { id: nativeManifest.provider_id, kind: "provider_native" },
          streams: [{ fields: ["*"], name: "pay_statements" }],
        });

        getDb()
          .prepare(`
        UPDATE grants
        SET storage_binding_json = NULL
        WHERE grant_id = ?
      `)
          .run(approved.grant.grant_id);

        await closeServer(server);
        server = await startServer({
          ownerAuthSubjectId: "cli_owner",
          asPort: server.asPort,
          dbPath,
          nativeManifest,
          preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
          quiet: true,
          rsPort: server.rsPort,
          ...TEST_INTROSPECTION_SERVER_OPTS,
        });

        const result = await runCliExpectFailureSpawned(["query", "streams", "--rs-url", rsUrl], {
          PDPP_CLIENT_TOKEN: approved.token,
        });

        assert.equal(result.code, 3);
        assert.match(result.stderr, TOP_LEVEL_REGEX_96);
        assert.match(result.stderr, TOP_LEVEL_REGEX_97);
        assert.match(result.stderr, TOP_LEVEL_REGEX_98);
      } finally {
        await closeServer(server);
        cleanup();
      }
    }
  );

  test(
    "client auth-gate grant_revoked failures still surface request and reference trace ids on stderr",
    async () => {
      await withNativeHarness(async ({ asUrl, rsUrl, nativeManifest }) => {
        await seedNorthstar(nativeManifest);

        const approved = await approveGrant(asUrl, "cli_owner", {
          access_mode: "continuous",
          client_id: "longview",
          purpose_code: "https://pdpp.dev/purpose/financial_planning",
          purpose_description: "Support compensation planning and verification",
          source: { id: nativeManifest.provider_id, kind: "provider_native" },
          streams: [{ fields: ["*"], name: "pay_statements" }],
        });

        await fetchJson(`${asUrl}/grants/${approved.grant.grant_id}/revoke`, {
          headers: {
            Authorization: `Bearer ${approved.token}`,
            "Content-Type": "application/json",
          },
          method: "POST",
        });

        const result = await runCliExpectFailureSpawned(["query", "streams", "--rs-url", rsUrl], {
          PDPP_CLIENT_TOKEN: approved.token,
        });

        assert.equal(result.code, 3);
        assert.match(result.stderr, TOP_LEVEL_REGEX_99);
        assert.match(result.stderr, TOP_LEVEL_REGEX_100);
        assert.match(result.stderr, TOP_LEVEL_REGEX_101);
      });
    }
  );

  test(
    "client auth-gate grant_expired failures still surface request and reference trace ids on stderr",
    async () => {
      await withNativeHarness(async ({ asUrl, rsUrl, nativeManifest }) => {
        await seedNorthstar(nativeManifest);

        const approved = await approveGrant(asUrl, "cli_owner", {
          access_mode: "continuous",
          client_id: "longview",
          purpose_code: "https://pdpp.dev/purpose/financial_planning",
          purpose_description: "Support compensation planning and verification",
          source: { id: nativeManifest.provider_id, kind: "provider_native" },
          streams: [{ fields: ["*"], name: "pay_statements" }],
        });

        getDb()
          .prepare(`
        UPDATE tokens
        SET expires_at = ?
        WHERE token_id = ?
      `)
          .run(new Date(Date.now() - 60_000).toISOString(), accessTokenIdOf(approved.token));

        const result = await runCliExpectFailureSpawned(["query", "streams", "--rs-url", rsUrl], {
          PDPP_CLIENT_TOKEN: approved.token,
        });

        assert.equal(result.code, 3);
        assert.match(result.stderr, TOP_LEVEL_REGEX_102);
        assert.match(result.stderr, TOP_LEVEL_REGEX_103);
        assert.match(result.stderr, TOP_LEVEL_REGEX_104);
      });
    }
  );

  test("auth-gate client failures stay inspectable through CLI grant timeline and trace readers", async () => {
    const scenarios: readonly AuthGateScenario[] = [
      {
        expectedMessage: TOP_LEVEL_REGEX_105,
        name: "authorization_state.unsupported_legacy_shape",
        prepare: async ({ approved, server, dbPath, nativeManifest }) => {
          getDb()
            .prepare(`
            UPDATE grants
            SET storage_binding_json = NULL
            WHERE grant_id = ?
          `)
            .run(approved.grant.grant_id);

          await closeServer(server);
          return startServer({
            asPort: server.asPort,
            dbPath,
            nativeManifest,
            preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
            quiet: true,
            rsPort: server.rsPort,
            ...TEST_INTROSPECTION_SERVER_OPTS,
          });
        },
      },
      {
        expectedMessage: TOP_LEVEL_REGEX_106,
        name: "grant_revoked",
        prepare: async ({ asUrl, approved, server }) => {
          await fetchJson(`${asUrl}/grants/${approved.grant.grant_id}/revoke`, {
            headers: {
              Authorization: `Bearer ${approved.token}`,
              "Content-Type": "application/json",
            },
            method: "POST",
          });
          return server;
        },
      },
      {
        expectedMessage: TOP_LEVEL_REGEX_107,
        name: "grant_expired",
        prepare: ({ approved, server }) => {
          getDb()
            .prepare(`
            UPDATE tokens
            SET expires_at = ?
            WHERE token_id = ?
          `)
            .run(new Date(Date.now() - 60_000).toISOString(), accessTokenIdOf(approved.token));
          return Promise.resolve(server);
        },
      },
    ];

    for await (const scenario of scenarios) {
      const { dbPath, cleanup } = createTempDbPath();
      const nativeManifest = JSON.parse(
        readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/northstar-hr.json"), "utf8")
      ) as TestManifest;
      let server = await startServer({
        asPort: await loopbackPort(),
        dbPath,
        nativeManifest,
        preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
        quiet: true,
        rsPort: await loopbackPort(),
        ...TEST_INTROSPECTION_SERVER_OPTS,
      });
      const asUrl = `http://localhost:${server.asPort}`;
      const rsUrl = `http://localhost:${server.rsPort}`;

      try {
        await seedNorthstar(nativeManifest);
        const approved = await issueNorthstarClientGrant(asUrl, nativeManifest);

        server = await scenario.prepare({ approved, asUrl, dbPath, nativeManifest, server });

        const queryFailure = await runCliExpectFailureSpawned(["query", "streams", "--rs-url", rsUrl], {
          PDPP_CLIENT_TOKEN: approved.token,
        });

        assert.equal(queryFailure.code, 3);
        assert.match(queryFailure.stderr, scenario.expectedMessage);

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
        const rejectedFromGrantTimeline = (timeline.json.data || []).find(
          (event) => event.event_type === "query.rejected" && event.data?.auth_gate === true
        );

        assert.ok(
          rejectedFromGrantTimeline,
          `grant timeline should include auth-gate query.rejected for ${scenario.name}`
        );
        assert.equal(asRecord(rejectedFromGrantTimeline.data?.error).code, scenario.name);
        assert.equal(rejectedFromGrantTimeline.data?.query_shape, "stream_list");
        assert.ok(typeof timeline.json.trace_id === "string" && timeline.json.trace_id.startsWith("trc_"));

        const traceId = timeline.json.trace_id;
        const trace = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
        assert.ok(trace.json, "expected CLI --format json output to parse");
        const rejectedFromTrace = (trace.json.data || []).find(
          (event) => event.event_type === "query.rejected" && event.data?.auth_gate === true
        );

        assert.ok(rejectedFromTrace, `trace show should include auth-gate query.rejected for ${scenario.name}`);
        assert.equal(asRecord(rejectedFromTrace.data?.error).code, scenario.name);
        assert.equal(rejectedFromTrace.data?.query_shape, "stream_list");
        assert.equal(trace.json.trace_id, timeline.json.trace_id);
      } finally {
        await closeServer(server);
        cleanup();
      }
    }
  });

  test(
    "auth-gate record-detail failures stay inspectable through CLI grant timeline and trace readers",
    async () => {
      const scenarios: readonly AuthGateScenario[] = [
        {
          expectedMessage: TOP_LEVEL_REGEX_108,
          name: "authorization_state.unsupported_legacy_shape",
          prepare: async ({ approved, server, dbPath, nativeManifest }) => {
            getDb()
              .prepare(`
            UPDATE grants
            SET storage_binding_json = NULL
            WHERE grant_id = ?
          `)
              .run(approved.grant.grant_id);

            await closeServer(server);
            return startServer({
              asPort: server.asPort,
              dbPath,
              nativeManifest,
              preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
              quiet: true,
              rsPort: server.rsPort,
              ...TEST_INTROSPECTION_SERVER_OPTS,
            });
          },
        },
        {
          expectedMessage: TOP_LEVEL_REGEX_109,
          name: "grant_revoked",
          prepare: async ({ asUrl, approved, server }) => {
            await fetchJson(`${asUrl}/grants/${approved.grant.grant_id}/revoke`, {
              headers: {
                Authorization: `Bearer ${approved.token}`,
                "Content-Type": "application/json",
              },
              method: "POST",
            });
            return server;
          },
        },
        {
          expectedMessage: TOP_LEVEL_REGEX_110,
          name: "grant_expired",
          prepare: ({ approved, server }) => {
            getDb()
              .prepare(`
            UPDATE tokens
            SET expires_at = ?
            WHERE token_id = ?
          `)
              .run(new Date(Date.now() - 60_000).toISOString(), accessTokenIdOf(approved.token));
            return Promise.resolve(server);
          },
        },
      ];

      for await (const scenario of scenarios) {
        const { dbPath, cleanup } = createTempDbPath();
        const nativeManifest = JSON.parse(
          readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/northstar-hr.json"), "utf8")
        ) as TestManifest;
        let server = await startServer({
          asPort: 0,
          dbPath,
          nativeManifest,
          preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
          quiet: true,
          rsPort: 0,
          ...TEST_INTROSPECTION_SERVER_OPTS,
        });
        const asUrl = `http://localhost:${server.asPort}`;
        const rsUrl = `http://localhost:${server.rsPort}`;

        try {
          await seedNorthstar(nativeManifest);
          const approved = await issueNorthstarClientGrant(asUrl, nativeManifest);

          server = await scenario.prepare({ approved, asUrl, dbPath, nativeManifest, server });

          const recordId = "ps_2026_04_15";
          const queryFailure = await runCliExpectFailureSpawned(
            ["query", "get", "pay_statements", recordId, "--rs-url", rsUrl],
            { PDPP_CLIENT_TOKEN: approved.token }
          );

          assert.equal(queryFailure.code, 3);
          assert.match(queryFailure.stderr, scenario.expectedMessage);
          const requestId = queryFailure.stderr.match(TOP_LEVEL_REGEX_111)?.[1];
          const traceId = queryFailure.stderr.match(TOP_LEVEL_REGEX_112)?.[1];
          assert.ok(requestId, `record-detail auth-gate failure should surface a request id for ${scenario.name}`);
          assert.ok(traceId, `record-detail auth-gate failure should surface a trace id for ${scenario.name}`);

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
          const receivedFromGrantTimeline = (timeline.json.data || []).find(
            (event) =>
              event.event_type === "query.received" && event.object_id === requestId && event.data?.auth_gate === true
          );
          const rejectedFromGrantTimeline = (timeline.json.data || []).find(
            (event) =>
              event.event_type === "query.rejected" && event.object_id === requestId && event.data?.auth_gate === true
          );

          assert.ok(
            receivedFromGrantTimeline,
            `grant timeline should include auth-gate record-detail receipt for ${scenario.name}`
          );
          assert.equal(receivedFromGrantTimeline.trace_id, traceId);
          assert.equal(receivedFromGrantTimeline.stream_id, "pay_statements");
          assert.equal(receivedFromGrantTimeline.data?.query_shape, "record_detail");
          assert.equal(receivedFromGrantTimeline.data?.requested_record_id, recordId);
          assert.ok(
            rejectedFromGrantTimeline,
            `grant timeline should include auth-gate record-detail rejection for ${scenario.name}`
          );
          assert.equal(rejectedFromGrantTimeline.trace_id, traceId);
          assert.equal(rejectedFromGrantTimeline.stream_id, "pay_statements");
          assert.equal(asRecord(rejectedFromGrantTimeline.data?.error).code, scenario.name);
          assert.equal(rejectedFromGrantTimeline.data?.query_shape, "record_detail");
          assert.equal(rejectedFromGrantTimeline.data?.requested_record_id, recordId);
          assert.ok(typeof timeline.json.trace_id === "string" && timeline.json.trace_id.startsWith("trc_"));

          const trace = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
          assert.ok(trace.json, "expected CLI --format json output to parse");
          const receivedFromTrace = (trace.json.data || []).find(
            (event) =>
              event.event_type === "query.received" && event.object_id === requestId && event.data?.auth_gate === true
          );
          const rejectedFromTrace = (trace.json.data || []).find(
            (event) =>
              event.event_type === "query.rejected" && event.object_id === requestId && event.data?.auth_gate === true
          );

          assert.ok(
            receivedFromTrace,
            `trace show should include auth-gate record-detail receipt for ${scenario.name}`
          );
          assert.equal(receivedFromTrace.data?.query_shape, "record_detail");
          assert.equal(receivedFromTrace.data?.requested_record_id, recordId);
          assert.ok(
            rejectedFromTrace,
            `trace show should include auth-gate record-detail rejection for ${scenario.name}`
          );
          assert.equal(asRecord(rejectedFromTrace.data?.error).code, scenario.name);
          assert.equal(rejectedFromTrace.data?.query_shape, "record_detail");
          assert.equal(rejectedFromTrace.data?.requested_record_id, recordId);
          assert.equal(trace.json.trace_id, traceId);
        } finally {
          await closeServer(server);
          cleanup();
        }
      }
    }
  );

  test(
    "auth-gate record-list failures preserve limit and changes_since through CLI grant timeline and trace readers",
    async () => {
      const { dbPath, cleanup } = createTempDbPath();
      const nativeManifest = JSON.parse(
        readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/northstar-hr.json"), "utf8")
      );
      let server = await startServer({
        asPort: await loopbackPort(),
        dbPath,
        nativeManifest,
        preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
        quiet: true,
        rsPort: await loopbackPort(),
        ...TEST_INTROSPECTION_SERVER_OPTS,
      });
      const asUrl = `http://localhost:${server.asPort}`;
      const rsUrl = `http://localhost:${server.rsPort}`;

      try {
        await seedNorthstar(nativeManifest);
        const approved = await issueNorthstarClientGrant(asUrl, nativeManifest);

        getDb()
          .prepare(`
        UPDATE grants
        SET storage_binding_json = NULL
        WHERE grant_id = ?
      `)
          .run(approved.grant.grant_id);

        await closeServer(server);
        server = await startServer({
          asPort: server.asPort,
          dbPath,
          nativeManifest,
          preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
          quiet: true,
          rsPort: server.rsPort,
        });

        const changesSince = Buffer.from(JSON.stringify({ kind: "changes_since", version: 0 })).toString("base64");
        const queryFailure = await runCliExpectFailureSpawned(
          ["query", "records", "pay_statements", "--rs-url", rsUrl, "--limit", "1", "--changes-since", changesSince],
          { PDPP_CLIENT_TOKEN: approved.token }
        );

        assert.equal(queryFailure.code, 3);
        assert.match(queryFailure.stderr, TOP_LEVEL_REGEX_113);
        const requestId = queryFailure.stderr.match(TOP_LEVEL_REGEX_114)?.[1];
        const traceId = queryFailure.stderr.match(TOP_LEVEL_REGEX_115)?.[1];
        assert.ok(requestId, "record-list auth-gate failure should surface a request id");
        assert.ok(traceId, "record-list auth-gate failure should surface a trace id");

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
        const receivedFromGrantTimeline = (timeline.json.data || []).find(
          (event) =>
            event.event_type === "query.received" && event.object_id === requestId && event.data?.auth_gate === true
        );
        const rejectedFromGrantTimeline = (timeline.json.data || []).find(
          (event) =>
            event.event_type === "query.rejected" && event.object_id === requestId && event.data?.auth_gate === true
        );

        assert.ok(receivedFromGrantTimeline, "grant timeline should include auth-gate record-list receipt");
        assert.equal(receivedFromGrantTimeline.trace_id, traceId);
        assert.equal(receivedFromGrantTimeline.stream_id, "pay_statements");
        assert.equal(receivedFromGrantTimeline.data?.query_shape, "record_list");
        assert.equal(receivedFromGrantTimeline.data?.has_changes_since, true);
        assert.equal(receivedFromGrantTimeline.data?.limit, 1);
        assert.ok(rejectedFromGrantTimeline, "grant timeline should include auth-gate record-list rejection");
        assert.equal(rejectedFromGrantTimeline.trace_id, traceId);
        assert.equal(rejectedFromGrantTimeline.stream_id, "pay_statements");
        assert.equal(asRecord(rejectedFromGrantTimeline.data?.error).code, "authorization_state.unsupported_legacy_shape");
        assert.equal(rejectedFromGrantTimeline.data?.query_shape, "record_list");
        assert.equal(rejectedFromGrantTimeline.data?.has_changes_since, true);
        assert.equal(rejectedFromGrantTimeline.data?.limit, 1);

        const trace = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
        assert.ok(trace.json, "expected CLI --format json output to parse");
        const receivedFromTrace = (trace.json.data || []).find(
          (event) =>
            event.event_type === "query.received" && event.object_id === requestId && event.data?.auth_gate === true
        );
        const rejectedFromTrace = (trace.json.data || []).find(
          (event) =>
            event.event_type === "query.rejected" && event.object_id === requestId && event.data?.auth_gate === true
        );

        assert.ok(receivedFromTrace, "trace show should include auth-gate record-list receipt");
        assert.equal(receivedFromTrace.data?.query_shape, "record_list");
        assert.equal(receivedFromTrace.data?.has_changes_since, true);
        assert.equal(receivedFromTrace.data?.limit, 1);
        assert.ok(rejectedFromTrace, "trace show should include auth-gate record-list rejection");
        assert.equal(asRecord(rejectedFromTrace.data?.error).code, "authorization_state.unsupported_legacy_shape");
        assert.equal(rejectedFromTrace.data?.query_shape, "record_list");
        assert.equal(rejectedFromTrace.data?.has_changes_since, true);
        assert.equal(rejectedFromTrace.data?.limit, 1);
        assert.equal(trace.json.trace_id, traceId);
      } finally {
        await closeServer(server);
        cleanup();
      }
    }
  );

  test(
    "trace show keeps rejected native client query artifacts inspectable without connector leakage",
    async () => {
      await withNativeHarness(async ({ asUrl, rsUrl, nativeManifest }) => {
        await seedNorthstar(nativeManifest);
        const approved = await issueNorthstarClientGrant(asUrl, nativeManifest);

        const queryFailure = await runCliExpectFailureSpawned(
          ["query", "records", "pay_statements", "--rs-url", rsUrl, "--view", "summary", "--fields", "id"],
          { PDPP_CLIENT_TOKEN: approved.token }
        );

        assert.equal(queryFailure.code, 1);
        assert.match(queryFailure.stderr, TOP_LEVEL_REGEX_116);
        const requestId = queryFailure.stderr.match(TOP_LEVEL_REGEX_117)?.[1];
        const traceId = queryFailure.stderr.match(TOP_LEVEL_REGEX_118)?.[1];
        assert.ok(requestId, "native client query failure should surface a request id on stderr");
        assert.ok(traceId, "native client query failure should surface a reference trace id on stderr");

        const trace = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
        assert.ok(trace.json, "expected CLI --format json output to parse");

        const queryReceived = (trace.json.data || []).find(
          (event) => event.event_type === "query.received" && event.object_id === requestId
        );
        assert.ok(queryReceived, "trace show should include query.received for rejected native client reads");
        assert.equal(queryReceived.data?.query_shape, "record_list");
        assert.equal(queryReceived.stream_id, "pay_statements");
        assert.equal(asRecord(queryReceived.data?.source).kind, "provider_native");
        assert.equal(asRecord(queryReceived.data?.source).id, nativeManifest.provider_id);
        assert.ok(!("connector_id" in (queryReceived.data || {})));
        assert.ok(!("storage_connector_id" in (queryReceived.data || {})));

        const rejectedEvent = (trace.json.data || []).find(
          (event) => event.event_type === "query.rejected" && event.object_id === requestId
        );
        assert.ok(rejectedEvent, "trace show should include query.rejected for rejected native client reads");
        assert.equal(rejectedEvent.data?.query_shape, "record_list");
        assert.equal(rejectedEvent.stream_id, "pay_statements");
        assert.equal(asRecord(rejectedEvent.data?.source).kind, "provider_native");
        assert.equal(asRecord(rejectedEvent.data?.source).id, nativeManifest.provider_id);
        assert.ok(!("connector_id" in (rejectedEvent.data || {})));
        assert.ok(!("storage_connector_id" in (rejectedEvent.data || {})));
        assert.equal(asRecord(rejectedEvent.data?.error).code, "invalid_request");
        assert.match(String(asRecord(rejectedEvent.data?.error).message ?? ""), TOP_LEVEL_REGEX_119);
        assert.equal(trace.stderr, "");
      });
    }
  );
});
