// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { getDb } from "../server/db.ts";
import {
  SPOTIFY_CONNECTOR_KEY,
  asRecord,
  fetchJson,
  issueOwnerToken,
  runCli,
  runCliExpectFailureSpawned,
  seedNorthstar,
  seedSpotify,
  type RsRecordsPage,
  withHarness,
  withNativeHarness,
} from "./cli.fixture.ts";

const TOP_LEVEL_REGEX_120 = /Unknown source: missing_spotify_connector/;
const TOP_LEVEL_REGEX_121 = /Request ID: req_/;
const TOP_LEVEL_REGEX_122 = /Reference trace ID: trc_qry_/;
const TOP_LEVEL_REGEX_123 = /Request ID: (req_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_124 = /Reference trace ID: (trc_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_125 = /Request ID: (req_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_126 = /Reference trace ID: (trc_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_127 = /Request ID: (req_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_128 = /Reference trace ID: (trc_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_129 = /Stream 'not_a_stream' not found/;
const TOP_LEVEL_REGEX_130 = /Request ID: req_/;
const TOP_LEVEL_REGEX_131 = /Reference trace ID: trc_qry_/;
const TOP_LEVEL_REGEX_132 = /Request ID: (req_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_133 = /Reference trace ID: (trc_[A-Za-z0-9_]+)/;
const TOP_LEVEL_REGEX_134 = /Stream 'not_a_stream' not found/;
const TOP_LEVEL_REGEX_135 = /connector_id must be a single non-empty string for polyfill owner access/;

describe("PDPP CLI smoke", () => {
  test("owner streams works without --connector-id against a polyfill RS", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      const result = await runCli(["owner", "streams", "--rs-url", rsUrl, "--format", "json"], {
        PDPP_OWNER_TOKEN: ownerToken,
      });
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "list");
      assert.ok(Array.isArray(result.json.data));
      assert.ok(
        result.json.data.some(
          (stream) => stream.name === "top_artists" && stream.connector_id === SPOTIFY_CONNECTOR_KEY
        )
      );
      assert.ok(
        result.json.data.some(
          (stream) => stream.name === "saved_tracks" && stream.connector_id === SPOTIFY_CONNECTOR_KEY
        )
      );
      assert.ok(result.json.request_id?.startsWith("req_"));
      assert.ok(typeof result.json.reference_trace_id === "string" && result.json.reference_trace_id.length > 0);
      assert.equal(result.stderr, "");
    });
  });

  test(
    "polyfill owner read failures surface connector-first messages and correlation ids on stderr",
    async () => {
      await withHarness(async ({ asUrl, rsUrl }) => {
        const ownerToken = await issueOwnerToken(asUrl, "cli_owner");

        const result = await runCliExpectFailureSpawned(
          ["owner", "streams", "--connector-id", "missing_spotify_connector", "--rs-url", rsUrl, "--format", "json"],
          { PDPP_OWNER_TOKEN: ownerToken }
        );

        assert.notEqual(result.code, 0);
        assert.match(result.stderr, TOP_LEVEL_REGEX_120);
        assert.match(result.stderr, TOP_LEVEL_REGEX_121);
        assert.match(result.stderr, TOP_LEVEL_REGEX_122);
      });
    }
  );

  test("trace show keeps malformed polyfill owner read artifacts inspectable", async () => {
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

      const result = await runCliExpectFailureSpawned(
        ["owner", "streams", "--connector-id", spotifyManifest.connector_id, "--rs-url", rsUrl, "--format", "json"],
        { PDPP_OWNER_TOKEN: ownerToken }
      );

      assert.notEqual(result.code, 0);
      assert.match(
        result.stderr,
        new RegExp(`Connector manifest for ${SPOTIFY_CONNECTOR_KEY} is malformed or no longer valid`)
      );
      const requestId = result.stderr.match(TOP_LEVEL_REGEX_123)?.[1];
      const traceId = result.stderr.match(TOP_LEVEL_REGEX_124)?.[1];
      assert.ok(requestId, "malformed polyfill owner read should surface a request id on stderr");
      assert.ok(traceId, "malformed polyfill owner read should surface a reference trace id on stderr");

      const trace = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
      assert.ok(trace.json, "expected CLI --format json output to parse");

      const queryReceived = (trace.json.data || []).find(
        (event) => event.event_type === "query.received" && event.object_id === requestId
      );
      assert.ok(queryReceived, "trace show should include query.received for malformed polyfill owner reads");
      assert.equal(queryReceived.data?.query_shape, "stream_list");
      assert.equal(asRecord(queryReceived.data?.source).kind, "connector");
      assert.equal(asRecord(queryReceived.data?.source).id, SPOTIFY_CONNECTOR_KEY);

      const rejectedEvent = (trace.json.data || []).find(
        (event) => event.event_type === "query.rejected" && event.object_id === requestId
      );
      assert.ok(rejectedEvent, "trace show should include query.rejected for malformed polyfill owner reads");
      assert.equal(rejectedEvent.data?.query_shape, "stream_list");
      assert.equal(asRecord(rejectedEvent.data?.source).kind, "connector");
      assert.equal(asRecord(rejectedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
      assert.equal(asRecord(rejectedEvent.data?.error).code, "connector_invalid");
      assert.match(
        String(asRecord(rejectedEvent.data?.error).message ?? ""),
        new RegExp(`Connector manifest for ${SPOTIFY_CONNECTOR_KEY} is malformed or no longer valid`)
      );

      const servedEvent = (trace.json.data || []).find(
        (event) => event.event_type === "disclosure.served" && event.object_id === requestId
      );
      assert.equal(servedEvent, undefined, "malformed polyfill owner reads should not produce disclosure.served");
    });
  });

  test("trace show keeps malformed polyfill owner record-detail artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      const beforeResp = await fetchJson<RsRecordsPage>(
        `${rsUrl}/v1/streams/top_artists/records?connector_id=${encodeURIComponent(spotifyManifest.connector_id)}&limit=1`,
        { headers: { Authorization: `Bearer ${ownerToken}` } }
      );
      const protectedRecordId = beforeResp.body.data?.[0]?.id;
      assert.ok(protectedRecordId, "expected a seeded record before corrupting the connector manifest");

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

      const result = await runCliExpectFailureSpawned(
        [
          "owner",
          "get",
          "top_artists",
          protectedRecordId,
          "--connector-id",
          spotifyManifest.connector_id,
          "--rs-url",
          rsUrl,
        ],
        { PDPP_OWNER_TOKEN: ownerToken }
      );

      assert.notEqual(result.code, 0);
      assert.match(
        result.stderr,
        new RegExp(`Connector manifest for ${SPOTIFY_CONNECTOR_KEY} is malformed or no longer valid`)
      );
      const requestId = result.stderr.match(TOP_LEVEL_REGEX_125)?.[1];
      const traceId = result.stderr.match(TOP_LEVEL_REGEX_126)?.[1];
      assert.ok(requestId, "malformed polyfill owner record-detail read should surface a request id on stderr");
      assert.ok(traceId, "malformed polyfill owner record-detail read should surface a reference trace id on stderr");

      const trace = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
      assert.ok(trace.json, "expected CLI --format json output to parse");

      const queryReceived = (trace.json.data || []).find(
        (event) => event.event_type === "query.received" && event.object_id === requestId
      );
      assert.ok(
        queryReceived,
        "trace show should include query.received for malformed polyfill owner record-detail reads"
      );
      assert.equal(queryReceived.data?.query_shape, "record_detail");
      assert.equal(queryReceived.stream_id, "top_artists");
      assert.equal(asRecord(queryReceived.data?.source).kind, "connector");
      assert.equal(asRecord(queryReceived.data?.source).id, SPOTIFY_CONNECTOR_KEY);

      const rejectedEvent = (trace.json.data || []).find(
        (event) => event.event_type === "query.rejected" && event.object_id === requestId
      );
      assert.ok(
        rejectedEvent,
        "trace show should include query.rejected for malformed polyfill owner record-detail reads"
      );
      assert.equal(rejectedEvent.data?.query_shape, "record_detail");
      assert.equal(rejectedEvent.stream_id, "top_artists");
      assert.equal(asRecord(rejectedEvent.data?.source).kind, "connector");
      assert.equal(asRecord(rejectedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
      assert.equal(asRecord(rejectedEvent.data?.error).code, "connector_invalid");
      assert.match(
        String(asRecord(rejectedEvent.data?.error).message ?? ""),
        new RegExp(`Connector manifest for ${SPOTIFY_CONNECTOR_KEY} is malformed or no longer valid`)
      );

      const servedEvent = (trace.json.data || []).find(
        (event) => event.event_type === "disclosure.served" && event.object_id === requestId
      );
      assert.equal(
        servedEvent,
        undefined,
        "malformed polyfill owner record-detail reads should not produce disclosure.served"
      );
    });
  });

  test("trace show keeps malformed polyfill owner record-list artifacts inspectable", async () => {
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

      const result = await runCliExpectFailureSpawned(
        ["owner", "export", "top_artists", "--connector-id", spotifyManifest.connector_id, "--rs-url", rsUrl],
        { PDPP_OWNER_TOKEN: ownerToken }
      );

      assert.notEqual(result.code, 0);
      assert.match(
        result.stderr,
        new RegExp(`Connector manifest for ${SPOTIFY_CONNECTOR_KEY} is malformed or no longer valid`)
      );
      const requestId = result.stderr.match(TOP_LEVEL_REGEX_127)?.[1];
      const traceId = result.stderr.match(TOP_LEVEL_REGEX_128)?.[1];
      assert.ok(requestId, "malformed polyfill owner record-list read should surface a request id on stderr");
      assert.ok(traceId, "malformed polyfill owner record-list read should surface a reference trace id on stderr");

      const trace = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
      assert.ok(trace.json, "expected CLI --format json output to parse");

      const queryReceived = (trace.json.data || []).find(
        (event) => event.event_type === "query.received" && event.object_id === requestId
      );
      assert.ok(
        queryReceived,
        "trace show should include query.received for malformed polyfill owner record-list reads"
      );
      assert.equal(queryReceived.data?.query_shape, "record_list");
      assert.equal(queryReceived.stream_id, "top_artists");
      assert.equal(asRecord(queryReceived.data?.source).kind, "connector");
      assert.equal(asRecord(queryReceived.data?.source).id, SPOTIFY_CONNECTOR_KEY);

      const rejectedEvent = (trace.json.data || []).find(
        (event) => event.event_type === "query.rejected" && event.object_id === requestId
      );
      assert.ok(
        rejectedEvent,
        "trace show should include query.rejected for malformed polyfill owner record-list reads"
      );
      assert.equal(rejectedEvent.data?.query_shape, "record_list");
      assert.equal(rejectedEvent.stream_id, "top_artists");
      assert.equal(asRecord(rejectedEvent.data?.source).kind, "connector");
      assert.equal(asRecord(rejectedEvent.data?.source).id, SPOTIFY_CONNECTOR_KEY);
      assert.equal(asRecord(rejectedEvent.data?.error).code, "connector_invalid");
      assert.match(
        String(asRecord(rejectedEvent.data?.error).message ?? ""),
        new RegExp(`Connector manifest for ${SPOTIFY_CONNECTOR_KEY} is malformed or no longer valid`)
      );

      const servedEvent = (trace.json.data || []).find(
        (event) => event.event_type === "disclosure.served" && event.object_id === requestId
      );
      assert.equal(
        servedEvent,
        undefined,
        "malformed polyfill owner record-list reads should not produce disclosure.served"
      );
    });
  });

  test("owner query works without --connector-id against a native provider RS", async () => {
    await withNativeHarness(async ({ asUrl, rsUrl, nativeManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedNorthstar(nativeManifest);

      const result = await runCli(["owner", "query", "pay_statements", "--rs-url", rsUrl, "--format", "json"], {
        PDPP_OWNER_TOKEN: ownerToken,
      });
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "list");
      const northstarRecords = result.json.data || [];
      assert.equal(northstarRecords.length, 1);
      assert.equal(northstarRecords[0]?.id, "ps_2026_04_15");
      assert.ok(result.json.request_id?.startsWith("req_"));
      assert.ok(result.json.reference_trace_id?.startsWith("trc_qry_"));
      assert.equal(result.stderr, "");
    });
  });

  test("owner export works without --connector-id against a native provider RS", async () => {
    await withNativeHarness(async ({ asUrl, rsUrl, nativeManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedNorthstar(nativeManifest);

      const result = await runCli(["owner", "export", "pay_statements", "--rs-url", rsUrl], {
        PDPP_OWNER_TOKEN: ownerToken,
      });

      const lines = result.stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(lines.length, 1);
      assert.equal(lines[0].id, "ps_2026_04_15");
      assert.equal(lines[0].data.employer, "Northstar HR");
      assert.equal(result.stderr, "");
    });
  });

  test("native owner query failures surface request and reference trace ids on stderr", async () => {
    await withNativeHarness(async ({ asUrl, rsUrl, nativeManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedNorthstar(nativeManifest);

      const result = await runCliExpectFailureSpawned(
        ["owner", "query", "not_a_stream", "--rs-url", rsUrl, "--format", "json"],
        { PDPP_OWNER_TOKEN: ownerToken }
      );

      assert.equal(result.code, 5);
      assert.match(result.stderr, TOP_LEVEL_REGEX_129);
      assert.match(result.stderr, TOP_LEVEL_REGEX_130);
      assert.match(result.stderr, TOP_LEVEL_REGEX_131);
    });
  });

  test("trace show keeps rejected native owner query artifacts inspectable", async () => {
    await withNativeHarness(async ({ asUrl, rsUrl, nativeManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedNorthstar(nativeManifest);

      const result = await runCliExpectFailureSpawned(
        ["owner", "query", "not_a_stream", "--rs-url", rsUrl, "--format", "json"],
        { PDPP_OWNER_TOKEN: ownerToken }
      );

      assert.equal(result.code, 5);
      const requestId = result.stderr.match(TOP_LEVEL_REGEX_132)?.[1];
      const traceId = result.stderr.match(TOP_LEVEL_REGEX_133)?.[1];
      assert.ok(requestId, "native owner query failure should surface a request id on stderr");
      assert.ok(traceId, "native owner query failure should surface a reference trace id on stderr");

      const trace = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
      assert.ok(trace.json, "expected CLI --format json output to parse");

      const queryReceived = (trace.json.data || []).find(
        (event) => event.event_type === "query.received" && event.object_id === requestId
      );
      assert.ok(queryReceived, "trace show should include query.received for rejected native owner reads");
      assert.equal(queryReceived.data?.query_shape, "record_list");
      assert.equal(queryReceived.stream_id, "not_a_stream");
      assert.equal(asRecord(queryReceived.data?.source).kind, "provider_native");
      assert.equal(asRecord(queryReceived.data?.source).id, nativeManifest.provider_id);
      assert.ok(!("connector_id" in (queryReceived.data || {})));
      assert.ok(!("storage_connector_id" in (queryReceived.data || {})));

      const rejectedEvent = (trace.json.data || []).find(
        (event) => event.event_type === "query.rejected" && event.object_id === requestId
      );
      assert.ok(rejectedEvent, "trace show should include query.rejected for rejected native owner reads");
      assert.equal(rejectedEvent.data?.query_shape, "record_list");
      assert.equal(rejectedEvent.stream_id, "not_a_stream");
      assert.equal(asRecord(rejectedEvent.data?.source).kind, "provider_native");
      assert.equal(asRecord(rejectedEvent.data?.source).id, nativeManifest.provider_id);
      assert.ok(!("connector_id" in (rejectedEvent.data || {})));
      assert.ok(!("storage_connector_id" in (rejectedEvent.data || {})));
      assert.equal(asRecord(rejectedEvent.data?.error).code, "not_found");
      assert.match(String(asRecord(rejectedEvent.data?.error).message ?? ""), TOP_LEVEL_REGEX_134);
      assert.equal(trace.stderr, "");
    });
  });

  test("owner get works without --connector-id against a native provider RS", async () => {
    await withNativeHarness(async ({ asUrl, rsUrl, nativeManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedNorthstar(nativeManifest);

      const result = await runCli(
        ["owner", "get", "pay_statements", "ps_2026_04_15", "--rs-url", rsUrl, "--format", "json"],
        { PDPP_OWNER_TOKEN: ownerToken }
      );
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.id, "ps_2026_04_15");
      assert.equal(asRecord(result.json.data).employer, "Northstar HR");
      assert.ok(result.json.request_id?.startsWith("req_"));
      assert.ok(result.json.reference_trace_id?.startsWith("trc_qry_"));
      assert.equal(result.stderr, "");
    });
  });

  test("owner export fails honestly without --connector-id against a polyfill RS", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, ownerToken);

      const result = await runCliExpectFailureSpawned(["owner", "export", "top_artists", "--rs-url", rsUrl], {
        PDPP_OWNER_TOKEN: ownerToken,
      });

      assert.notEqual(result.code, 0);
      assert.match(result.stderr, TOP_LEVEL_REGEX_135);
    });
  });
});
