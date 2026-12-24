// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { parsePendingConsentRequestUri } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import {
  CLI_PATH,
  REFERENCE_IMPL_DIR,
  TEST_DCR_INITIAL_ACCESS_TOKEN,
  approveGrant,
  approveGrantRequest,
  asRecord,
  closeServer,
  fetchJson,
  issueNorthstarClientGrant,
  issueOwnerToken,
  runCli,
  runCliSpawned,
  runCliExpectFailureSpawned,
  seedNorthstar,
  seedSpotify,
  startGrantRequest,
  updateRegisteredClientRow,
  waitForRegex,
  withHarness,
  withNativeHarness,
} from "./cli.fixture.ts";

const TOP_LEVEL_REGEX_36 = /Registered client .* malformed or no longer valid/;
const TOP_LEVEL_REGEX_37 = /Request ID: req_/;
const TOP_LEVEL_REGEX_38 = /Reference trace ID: trc_/;
const TOP_LEVEL_REGEX_39 = /malformed or no longer valid/;
const TOP_LEVEL_REGEX_40 = /Unknown client_id/;
const TOP_LEVEL_REGEX_42 = /Nothing was shared/;
const TOP_LEVEL_REGEX_43 = /Nothing was shared/;
const TOP_LEVEL_REGEX_44 = /Unsupported request fields: redirect_uri, response_type/;
const TOP_LEVEL_REGEX_45 = /Each stream request must contain exactly one of fields or view|Stream 'saved_tracks' requires exactly one of fields or view/u;
const TOP_LEVEL_REGEX_49 = /Invalid initial access token/;
const TOP_LEVEL_REGEX_50 = /Source kind does not match the retained declaration/;
const TOP_LEVEL_REGEX_51 = /Unknown source/;
const TOP_LEVEL_REGEX_52 = /Selection request is invalid: .*additional properties.*source\/id must match format "uri"/s;
const TOP_LEVEL_REGEX_53 = /Registered client:/;
const TOP_LEVEL_REGEX_54 = /User code: ([A-Z0-9]+)/;

// A successful PAR initiation (status 201) always returns a request_uri —
// GenericJsonBody types it optional since not every JSON response carries
// one, but this suite only reads it off startGrantRequest()'s own body.
function requireRequestUri(body: { request_uri?: string }): string {
  assert.ok(body.request_uri, "expected request_uri from a successful PAR initiation");
  return body.request_uri;
}

async function denyGrantRequest(asUrl: string, requestUri: string) {
  const resp = await fetch(`${asUrl}/consent/deny`, {
    body: JSON.stringify({ request_uri: requestUri }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  return {
    body: await resp.text(),
    headers: Object.fromEntries(resp.headers.entries()),
    status: resp.status,
  };
}

function mutatePendingConsentRequest(requestUri: string, mutate: (request: Record<string, unknown>) => void) {
  const deviceCode = parsePendingConsentRequestUri(requestUri);
  assert.ok(deviceCode, "request_uri should decode to a pending device code");

  const rows = getDb()
    .prepare(`
    SELECT params_json
    FROM pending_consents
    WHERE device_code = ?
  `)
    .all(deviceCode) as { params_json: string }[];
  assert.equal(rows.length, 1);
  const [firstRow] = rows;
  assert.ok(firstRow, "expected one pending_consents row");

  const request = JSON.parse(firstRow.params_json) as Record<string, unknown>;
  mutate(request);

  getDb()
    .prepare(`
    UPDATE pending_consents
    SET params_json = ?
    WHERE device_code = ?
  `)
    .run(JSON.stringify(request), deviceCode);
}

interface PendingConsentTraceContext {
  readonly request_id: string;
  readonly scenario_id: string;
  readonly trace_id: string;
}

function readPendingConsentTraceContext(requestUri: string): Promise<PendingConsentTraceContext> {
  const deviceCode = parsePendingConsentRequestUri(requestUri);
  assert.ok(deviceCode, "request_uri should decode to a pending device code");

  const rows = getDb()
    .prepare(`
    SELECT request_id, trace_id, scenario_id
    FROM pending_consents
    WHERE device_code = ?
  `)
    .all(deviceCode) as PendingConsentTraceContext[];
  assert.equal(rows.length, 1);
  const [firstRow] = rows;
  assert.ok(firstRow, "expected one pending_consents row");
  return Promise.resolve(firstRow);
}

describe("PDPP CLI smoke", () => {
  test("grant start accepts a dynamically registered client", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-dcr-grant-"));
      const registrationPath = join(tmpDir, "client.json");
      writeFileSync(
        registrationPath,
        JSON.stringify(
          {
            client_name: "Dynamic Longview",
            client_uri: "https://longview.example",
            policy_uri: "https://longview.example/privacy",
            token_endpoint_auth_method: "none",
            tos_uri: "https://longview.example/terms",
          },
          null,
          2
        )
      );

      const registration = await runCliSpawned([
        "provider",
        "register",
        registrationPath,
        "--rs-url",
        rsUrl,
        "--initial-access-token",
        TEST_DCR_INITIAL_ACCESS_TOKEN,
        "--format",
        "json",
      ]);
      assert.ok(registration.json, "expected CLI --format json output to parse");

      const requestPath = join(tmpDir, "request.json");
      writeFileSync(
        requestPath,
        JSON.stringify(
          {
            authorization_details: [
              {
                access_mode: "single_use",
                purpose_code: "https://pdpp.dev/purpose/compensation_planning",
                purpose_description: "Compare pay, equity, and benefits data",
                source: { id: spotifyManifest.connector_id, kind: "connector" },
                streams: [{ fields: ["id", "name"], name: "saved_tracks" }],
                type: "https://pdpp.dev/data-access",
              },
            ],
            client_id: registration.json.client_id,
          },
          null,
          2
        )
      );

      const result = await runCliSpawned(["grant", "start", requestPath, "--as-url", asUrl, "--format", "json"]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.ok(
        typeof result.json.request_uri === "string" && result.json.request_uri.startsWith("urn:pdpp:pending-consent:")
      );
      assert.ok(
        typeof result.json.authorization_url === "string" &&
          result.json.authorization_url.includes("/consent?request_uri=")
      );
      assert.equal(result.stderr, "");
    });
  });

  test(
    "grant start fails honestly when the registered client row is malformed before PAR staging",
    async () => {
      await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-dcr-grant-invalid-"));
        const registrationPath = join(tmpDir, "client.json");
        writeFileSync(
          registrationPath,
          JSON.stringify(
            {
              client_name: "Dynamic Longview",
              token_endpoint_auth_method: "none",
            },
            null,
            2
          )
        );

        const registration = await runCli([
          "provider",
          "register",
          registrationPath,
          "--rs-url",
          rsUrl,
          "--initial-access-token",
          TEST_DCR_INITIAL_ACCESS_TOKEN,
          "--format",
          "json",
        ]);
        assert.ok(registration.json, "expected CLI --format json output to parse");

        assert.ok(registration.json.client_id, "expected client_id from provider register output");
        await updateRegisteredClientRow(registration.json.client_id, {
          metadata_json: "{",
        });

        const requestPath = join(tmpDir, "request.json");
        writeFileSync(
          requestPath,
          JSON.stringify(
            {
              authorization_details: [
                {
                  access_mode: "single_use",
                  purpose_code: "https://pdpp.dev/purpose/compensation_planning",
                  purpose_description: "Compare pay, equity, and benefits data",
                  source: { id: spotifyManifest.connector_id, kind: "connector" },
                  streams: [{ fields: ["id", "name"], name: "saved_tracks" }],
                  type: "https://pdpp.dev/data-access",
                },
              ],
              client_id: registration.json.client_id,
            },
            null,
            2
          )
        );

        const result = await runCliExpectFailureSpawned([
          "grant",
          "start",
          requestPath,
          "--as-url",
          asUrl,
          "--format",
          "json",
        ]);

        assert.notEqual(result.code, 0);
        assert.match(result.stderr, TOP_LEVEL_REGEX_36);
        assert.match(result.stderr, TOP_LEVEL_REGEX_37);
        assert.match(result.stderr, TOP_LEVEL_REGEX_38);
      });
    }
  );

  test("trace show keeps rejected provider-connect start artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-dcr-grant-trace-invalid-"));
      const registrationPath = join(tmpDir, "client.json");
      writeFileSync(
        registrationPath,
        JSON.stringify(
          {
            client_name: "Dynamic Longview",
            token_endpoint_auth_method: "none",
          },
          null,
          2
        )
      );

      const registration = await runCli([
        "provider",
        "register",
        registrationPath,
        "--rs-url",
        rsUrl,
        "--initial-access-token",
        TEST_DCR_INITIAL_ACCESS_TOKEN,
        "--format",
        "json",
      ]);
      assert.ok(registration.json, "expected CLI --format json output to parse");

      assert.ok(registration.json.client_id, "expected client_id from provider register output");
      await updateRegisteredClientRow(registration.json.client_id, {
        metadata_json: "{",
      });

      const rejectedResp = await fetch(`${asUrl}/oauth/par`, {
        body: JSON.stringify({
          authorization_details: [
            {
              access_mode: "single_use",
              purpose_code: "https://pdpp.dev/purpose/compensation_planning",
              purpose_description: "Compare pay, equity, and benefits data",
              source: { id: spotifyManifest.connector_id, kind: "connector" },
              streams: [{ fields: ["id", "name"], name: "saved_tracks" }],
              type: "https://pdpp.dev/data-access",
            },
          ],
          client_id: registration.json.client_id,
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(rejectedResp.status, 400);
      const requestId = rejectedResp.headers.get("Request-Id");
      const traceId = rejectedResp.headers.get("PDPP-Reference-Trace-Id");
      assert.ok(requestId, "expected Request-Id header");
      assert.ok(traceId, "expected PDPP-Reference-Trace-Id header");
      assert.ok(requestId.startsWith("req_"));
      assert.ok(traceId.startsWith("trc_"));

      const result = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "trace");
      assert.equal(result.json.trace_id, traceId);

      const rejected = (result.json.data || []).find(
        (event) => event.event_type === "request.rejected" && event.request_id === requestId
      );
      assert.ok(rejected, "trace show should include request.rejected for provider-connect start failures");
      assert.equal(rejected.client_id, registration.json.client_id);
      assert.equal(asRecord(rejected.data?.error).code, "invalid_client");
      assert.match(String(asRecord(rejected.data?.error).message ?? ""), TOP_LEVEL_REGEX_39);
      assert.equal(result.stderr, "");
    });
  });

  test("trace show keeps consent-time deleted-client drift artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-consent-trace-deleted-client-"));
      const registrationPath = join(tmpDir, "client.json");
      writeFileSync(
        registrationPath,
        JSON.stringify(
          {
            client_name: "Transient Longview",
            token_endpoint_auth_method: "none",
          },
          null,
          2
        )
      );

      const registration = await runCli([
        "provider",
        "register",
        registrationPath,
        "--rs-url",
        rsUrl,
        "--initial-access-token",
        TEST_DCR_INITIAL_ACCESS_TOKEN,
        "--format",
        "json",
      ]);
      assert.ok(registration.json, "expected CLI --format json output to parse");

      assert.ok(typeof registration.json.client_id === "string", "expected client_id from provider register output");
      const initiate = await startGrantRequest(asUrl, {
        access_mode: "single_use",
        client_id: registration.json.client_id,
        purpose_code: "https://pdpp.dev/purpose/compensation_planning",
        purpose_description: "Compare pay, equity, and benefits data",
        source: { id: spotifyManifest.connector_id, kind: "connector" },
        streams: [{ fields: ["id", "name"], name: "saved_tracks" }],
      });
      assert.equal(initiate.status, 201);

      getDb().prepare("DELETE FROM oauth_clients WHERE client_id = ?").run(registration.json.client_id);

      const consentResp = await fetch(
        `${asUrl}/consent?request_uri=${encodeURIComponent(requireRequestUri(initiate.body))}`
      );
      assert.equal(consentResp.status, 400);
      const requestId = consentResp.headers.get("Request-Id");
      const traceId = consentResp.headers.get("PDPP-Reference-Trace-Id");
      assert.ok(requestId, "expected Request-Id header");
      assert.ok(traceId, "expected PDPP-Reference-Trace-Id header");
      assert.ok(requestId.startsWith("req_"));
      assert.ok(traceId.startsWith("trc_"));

      const result = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "trace");
      assert.equal(result.json.trace_id, traceId);

      const rejected = (result.json.data || []).find(
        (event) => event.event_type === "request.rejected" && event.request_id === requestId
      );
      assert.ok(rejected, "trace show should include request.rejected for consent-time deleted-client drift");
      assert.equal(rejected.object_type, "pending_consent");
      assert.equal(rejected.client_id, registration.json.client_id);
      assert.equal(asRecord(rejected.data?.source).kind, "connector");
      assert.equal(asRecord(rejected.data?.source).id, spotifyManifest.connector_id);
      assert.equal(asRecord(rejected.data?.error).code, "invalid_client");
      assert.match(String(asRecord(rejected.data?.error).message ?? ""), TOP_LEVEL_REGEX_40);
      assert.equal(result.stderr, "");
    });
  });

  test(
    "trace show keeps approval artifacts on the original staged trace when persisted pending trace-context drifts",
    async () => {
      await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
        const ownerToken = await issueOwnerToken(asUrl, "u1");
        await seedSpotify(rsUrl, spotifyManifest, ownerToken, "u1");

        const initiate = await startGrantRequest(asUrl, {
          access_mode: "single_use",
          client_id: "longview",
          purpose_code: "https://pdpp.dev/purpose/compensation_planning",
          purpose_description: "Compare pay, equity, and benefits data",
          source: { id: spotifyManifest.connector_id, kind: "connector" },
          streams: [{ fields: ["id", "name"], name: "saved_tracks" }],
        });
        assert.equal(initiate.status, 201);
        const stagedTrace = await readPendingConsentTraceContext(requireRequestUri(initiate.body));
        const stagedRequestId = stagedTrace.request_id;
        const stagedTraceId = stagedTrace.trace_id;
        assert.ok(stagedRequestId, "expected stagedRequestId to be present");
        assert.ok(stagedRequestId.startsWith("req_"));
        assert.ok(stagedTraceId, "expected stagedTraceId to be present");
        assert.ok(stagedTraceId.startsWith("trc_"));

        await mutatePendingConsentRequest(requireRequestUri(initiate.body), (request) => {
          request.trace_context = {
            debug_context: "should_not_escape",
            request_id: "req_forged_pending",
            scenario_id: "scn_forged_pending",
            trace_id: "trc_forged_pending",
          };
        });

        const approveResp = await approveGrantRequest(asUrl, requireRequestUri(initiate.body), "u1");
        assert.equal(approveResp.status, 200);

        const result = await runCli(["trace", "show", stagedTraceId, "--as-url", asUrl, "--format", "json"]);
        assert.ok(result.json, "expected CLI --format json output to parse");

        assert.equal(result.json.object, "trace");
        assert.equal(result.json.trace_id, stagedTraceId);

        const approved = (result.json.data || []).find(
          (event) => event.event_type === "consent.approved" && event.request_id === stagedRequestId
        );
        assert.ok(approved, "trace show should keep consent.approved on the original staged trace");
        assert.equal(asRecord(approved.data?.source).kind, "connector");
        assert.equal(asRecord(approved.data?.source).id, spotifyManifest.connector_id);

        const grantIssued = (result.json.data || []).find(
          (event) => event.event_type === "grant.issued" && event.request_id === stagedRequestId
        );
        assert.ok(grantIssued, "trace show should keep grant.issued on the original staged trace");
        assert.equal(asRecord(grantIssued.data?.source).kind, "connector");
        assert.equal(asRecord(grantIssued.data?.source).id, spotifyManifest.connector_id);

        const tokenIssued = (result.json.data || []).find(
          (event) => event.event_type === "token.issued" && event.request_id === stagedRequestId
        );
        assert.ok(tokenIssued, "trace show should keep token.issued on the original staged trace");
        assert.equal(asRecord(tokenIssued.data?.source).kind, "connector");
        assert.equal(asRecord(tokenIssued.data?.source).id, spotifyManifest.connector_id);
        assert.equal(tokenIssued.data?.issuance_path, "grant_approval");
        assert.equal(result.stderr, "");
      }, undefined, "u1");
    }
  );

  test("trace show keeps native consent approval artifacts inspectable without connector leakage", async () => {
    await withNativeHarness(async ({ asUrl, nativeManifest }) => {
      const initiate = await startGrantRequest(asUrl, {
        access_mode: "single_use",
        client_id: "longview",
        purpose_code: "https://pdpp.dev/purpose/financial_planning",
        purpose_description: "Support compensation planning and verification",
        source: { id: nativeManifest.provider_id, kind: "provider_native" },
        streams: [{ fields: ["*"], name: "pay_statements" }],
      });
      assert.equal(initiate.status, 201);
      const stagedTrace = await readPendingConsentTraceContext(requireRequestUri(initiate.body));
      const stagedRequestId = stagedTrace.request_id;
      const stagedTraceId = stagedTrace.trace_id;
      assert.ok(stagedRequestId, "expected stagedRequestId to be present");
      assert.ok(stagedRequestId.startsWith("req_"));
      assert.ok(stagedTraceId, "expected stagedTraceId to be present");
      assert.ok(stagedTraceId.startsWith("trc_"));

      const approveResp = await approveGrantRequest(asUrl, requireRequestUri(initiate.body), "employee_1");
      assert.equal(approveResp.status, 200);

      const result = await runCli(["trace", "show", stagedTraceId, "--as-url", asUrl, "--format", "json"]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "trace");
      assert.equal(result.json.trace_id, stagedTraceId);

      const approved = (result.json.data || []).find(
        (event) => event.event_type === "consent.approved" && event.request_id === stagedRequestId
      );
      assert.ok(approved, "trace show should keep consent.approved on the original staged native trace");
      assert.equal(asRecord(approved.data?.source).kind, "provider_native");
      assert.equal(asRecord(approved.data?.source).id, nativeManifest.provider_id);
      assert.ok(!("connector_id" in (approved.data || {})));
      assert.ok(!("storage_connector_id" in (approved.data || {})));

      const grantIssued = (result.json.data || []).find(
        (event) => event.event_type === "grant.issued" && event.request_id === stagedRequestId
      );
      assert.ok(grantIssued, "trace show should keep grant.issued on the original staged native trace");
      assert.equal(asRecord(grantIssued.data?.source).kind, "provider_native");
      assert.equal(asRecord(grantIssued.data?.source).id, nativeManifest.provider_id);
      assert.ok(!("connector_id" in (grantIssued.data || {})));
      assert.ok(!("storage_connector_id" in (grantIssued.data || {})));

      const tokenIssued = (result.json.data || []).find(
        (event) => event.event_type === "token.issued" && event.request_id === stagedRequestId
      );
      assert.ok(tokenIssued, "trace show should keep token.issued on the original staged native trace");
      assert.equal(asRecord(tokenIssued.data?.source).kind, "provider_native");
      assert.equal(asRecord(tokenIssued.data?.source).id, nativeManifest.provider_id);
      assert.equal(tokenIssued.data?.issuance_path, "grant_approval");
      assert.ok(!("connector_id" in (tokenIssued.data || {})));
      assert.ok(!("storage_connector_id" in (tokenIssued.data || {})));
      assert.equal(result.stderr, "");
    });
  });

  test(
    "trace show keeps request rejection on the original staged trace when persisted pending bindings drift out of contract",
    async () => {
      await withHarness(async ({ asUrl, spotifyManifest }) => {
        const initiate = await startGrantRequest(asUrl, {
          access_mode: "single_use",
          client_id: "longview",
          purpose_code: "https://pdpp.dev/purpose/financial_planning",
          purpose_description: "Compare pay, equity, and benefits data",
          source: { id: spotifyManifest.connector_id, kind: "connector" },
          streams: [{ fields: ["id", "name"], name: "saved_tracks" }],
        });
        assert.equal(initiate.status, 201);
        const stagedTrace = await readPendingConsentTraceContext(requireRequestUri(initiate.body));
        const stagedRequestId = stagedTrace.request_id;
        const stagedTraceId = stagedTrace.trace_id;

        await mutatePendingConsentRequest(requireRequestUri(initiate.body), (request) => {
          request.trace_context = {
            debug_context: "should_not_escape",
            request_id: "req_forged_pending",
            scenario_id: "scn_forged_pending",
            trace_id: "trc_forged_pending",
          };
          request.source_binding = {
            ...asRecord(request.source_binding),
            debug_context: "should_not_escape",
          };
          request.storage_binding = {
            ...asRecord(request.storage_binding),
            debug_context: "should_not_escape",
          };
        });

        const reviewResp = await fetchJson(`${asUrl}/consent/review`, {
          body: JSON.stringify({ request_uri: requireRequestUri(initiate.body), subject_id: "u1" }),
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          method: "POST",
        });
        assert.equal(reviewResp.status, 400);

        const result = await runCli(["trace", "show", stagedTraceId, "--as-url", asUrl, "--format", "json"]);
        assert.ok(result.json, "expected CLI --format json output to parse");

        assert.equal(result.json.object, "trace");
        assert.equal(result.json.trace_id, stagedTraceId);

        const rejected = (result.json.data || []).find(
          (event) => event.event_type === "request.rejected" && event.request_id === stagedRequestId
        );
        assert.ok(rejected, "trace show should keep request.rejected on the original staged trace");
        assert.equal(asRecord(rejected.data?.source).kind, "connector");
        assert.equal(asRecord(rejected.data?.source).id, spotifyManifest.connector_id);
        assert.equal(result.stderr, "");
      });
    }
  );

  test(
    "trace show keeps malformed pending source-binding rejection artifacts truthful instead of reconstructing connector source",
    async () => {
      await withHarness(async ({ asUrl, spotifyManifest }) => {
        const initiate = await startGrantRequest(asUrl, {
          access_mode: "single_use",
          client_id: "longview",
          purpose_code: "https://pdpp.dev/purpose/financial_planning",
          purpose_description: "Compare pay, equity, and benefits data",
          source: { id: spotifyManifest.connector_id, kind: "connector" },
          streams: [{ fields: ["id", "name"], name: "saved_tracks" }],
        });
        assert.equal(initiate.status, 201);
        const stagedTrace = await readPendingConsentTraceContext(requireRequestUri(initiate.body));
        const stagedRequestId = stagedTrace.request_id;
        const stagedTraceId = stagedTrace.trace_id;

        await mutatePendingConsentRequest(requireRequestUri(initiate.body), (request) => {
          request.source_binding = {
            id: asRecord(request.source_binding).id,
          };
        });

        const reviewResp = await fetchJson(`${asUrl}/consent/review`, {
          body: JSON.stringify({ request_uri: requireRequestUri(initiate.body), subject_id: "u1" }),
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          method: "POST",
        });
        assert.equal(reviewResp.status, 400);

        const result = await runCli(["trace", "show", stagedTraceId, "--as-url", asUrl, "--format", "json"]);
        assert.ok(result.json, "expected CLI --format json output to parse");

        assert.equal(result.json.object, "trace");
        assert.equal(result.json.trace_id, stagedTraceId);

        const rejected = (result.json.data || []).find(
          (event) => event.event_type === "request.rejected" && event.request_id === stagedRequestId
        );
        assert.ok(rejected, "trace show should keep request.rejected on the original staged trace");
        assert.equal(rejected.data?.source, null);
        assert.equal(result.stderr, "");
      });
    }
  );

  test("trace show keeps retained native authorization stable across manifest label drift", async () => {
    await withNativeHarness(async ({ asUrl, nativeManifest }) => {
      const initiate = await startGrantRequest(asUrl, {
        access_mode: "continuous",
        client_id: "longview",
        purpose_code: "https://pdpp.dev/purpose/financial_planning",
        purpose_description: "Support compensation planning and verification",
        source: { id: nativeManifest.provider_id, kind: "provider_native" },
        streams: [{ fields: ["*"], name: "pay_statements" }],
      });
      assert.equal(initiate.status, 201);
      const stagedTrace = await readPendingConsentTraceContext(requireRequestUri(initiate.body));

      await mutatePendingConsentRequest(requireRequestUri(initiate.body), (request) => {
        request.manifest_version = "999.0.0";
      });

      const consentResp = await fetch(
        `${asUrl}/consent?request_uri=${encodeURIComponent(requireRequestUri(initiate.body))}`
      );
      assert.equal(consentResp.status, 200);

      const approval = await approveGrantRequest(asUrl, requireRequestUri(initiate.body), "employee_1");
      assert.equal(approval.status, 200);

      const result = await runCli(["trace", "show", stagedTrace.trace_id, "--as-url", asUrl, "--format", "json"]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "trace");
      assert.equal(result.json.trace_id, stagedTrace.trace_id);

      const approved = (result.json.data || []).find(
        (event) => event.event_type === "consent.approved" && event.request_id === stagedTrace.request_id
      );
      assert.ok(approved, "trace show should include consent.approved from the retained native declaration");
      assert.equal(approved.object_type, "pending_consent");
      assert.equal(approved.client_id, "longview");
      assert.equal(asRecord(approved.data?.source).kind, "provider_native");
      assert.equal(asRecord(approved.data?.source).id, nativeManifest.provider_id);
      assert.equal(
        (result.json.data || []).find(
          (event) => event.event_type === "request.rejected" && event.request_id === stagedTrace.request_id
        ),
        undefined
      );
      assert.equal(result.stderr, "");
    });
  });

  test("trace show keeps consent-denied provider-connect traces inspectable", async () => {
    await withHarness(async ({ asUrl, spotifyManifest }) => {
      const initiate = await startGrantRequest(asUrl, {
        access_mode: "single_use",
        client_id: "longview",
        purpose_code: "https://pdpp.dev/purpose/compensation_planning",
        purpose_description: "Compare pay, equity, and benefits data",
        source: { id: spotifyManifest.connector_id, kind: "connector" },
        streams: [{ fields: ["id", "name"], name: "saved_tracks" }],
      });
      assert.equal(initiate.status, 201);
      const stagedTrace = await readPendingConsentTraceContext(requireRequestUri(initiate.body));
      const requestId = stagedTrace.request_id;
      const traceId = stagedTrace.trace_id;
      assert.ok(requestId, "expected Request-Id header");
      assert.ok(traceId, "expected PDPP-Reference-Trace-Id header");
      assert.ok(requestId.startsWith("req_"));
      assert.ok(traceId.startsWith("trc_"));

      const denyResp = await denyGrantRequest(asUrl, requireRequestUri(initiate.body));
      assert.equal(denyResp.status, 200);
      assert.equal(denyResp.headers["request-id"], requestId);
      assert.equal(denyResp.headers["pdpp-reference-trace-id"], traceId);
      assert.match(denyResp.body, TOP_LEVEL_REGEX_42);

      const result = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "trace");
      assert.equal(result.json.trace_id, traceId);

      const denied = (result.json.data || []).find(
        (event) => event.event_type === "consent.denied" && event.request_id === requestId
      );
      assert.ok(denied, "trace show should include consent.denied for staged provider-connect denial");
      assert.equal(denied.client_id, "longview");
      assert.equal(denied.object_type, "pending_consent");
      assert.equal(denied.status, "denied");
      assert.equal(asRecord(denied.data?.source).kind, "connector");
      assert.equal(asRecord(denied.data?.source).id, spotifyManifest.connector_id);
      assert.equal(result.stderr, "");
    });
  });

  test(
    "trace show keeps consent-denied native provider-connect traces inspectable without connector leakage",
    async () => {
      await withNativeHarness(async ({ asUrl, nativeManifest }) => {
        const initiate = await startGrantRequest(asUrl, {
          access_mode: "continuous",
          client_id: "longview",
          purpose_code: "https://pdpp.dev/purpose/financial_planning",
          purpose_description: "Support compensation planning and verification",
          source: { id: nativeManifest.provider_id, kind: "provider_native" },
          streams: [{ fields: ["*"], name: "pay_statements" }],
        });
        assert.equal(initiate.status, 201);
        const stagedTrace = await readPendingConsentTraceContext(requireRequestUri(initiate.body));
        const requestId = stagedTrace.request_id;
        const traceId = stagedTrace.trace_id;
        assert.ok(requestId, "expected Request-Id header");
        assert.ok(traceId, "expected PDPP-Reference-Trace-Id header");
        assert.ok(requestId.startsWith("req_"));
        assert.ok(traceId.startsWith("trc_"));

        const denyResp = await denyGrantRequest(asUrl, requireRequestUri(initiate.body));
        assert.equal(denyResp.status, 200);
        assert.equal(denyResp.headers["request-id"], requestId);
        assert.equal(denyResp.headers["pdpp-reference-trace-id"], traceId);
        assert.match(denyResp.body, TOP_LEVEL_REGEX_43);

        const result = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
        assert.ok(result.json, "expected CLI --format json output to parse");

        assert.equal(result.json.object, "trace");
        assert.equal(result.json.trace_id, traceId);

        const denied = (result.json.data || []).find(
          (event) => event.event_type === "consent.denied" && event.request_id === requestId
        );
        assert.ok(denied, "trace show should include consent.denied for staged native provider-connect denial");
        assert.equal(denied.client_id, "longview");
        assert.equal(denied.object_type, "pending_consent");
        assert.equal(denied.status, "denied");
        assert.equal(asRecord(denied.data?.source).kind, "provider_native");
        assert.equal(asRecord(denied.data?.source).id, nativeManifest.provider_id);
        assert.ok(!("connector_id" in (denied.data || {})));
        assert.ok(!("storage_connector_id" in (denied.data || {})));
        assert.equal(result.stderr, "");
      });
    }
  );

  test("grant start stages a PDPP request through /oauth/par", async () => {
    await withHarness(async ({ rsUrl, spotifyManifest }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-grant-"));
      const requestPath = join(tmpDir, "request.json");
      writeFileSync(
        requestPath,
        JSON.stringify(
          {
            authorization_details: [
              {
                access_mode: "single_use",
                purpose_code: "https://pdpp.dev/purpose/compensation_planning",
                purpose_description: "Compare pay, equity, and benefits data",
                source: { id: spotifyManifest.connector_id, kind: "connector" },
                streams: [{ fields: ["id", "name"], name: "saved_tracks" }],
                type: "https://pdpp.dev/data-access",
              },
            ],
            client_display: { name: "Longview", verified: true },
            client_id: "cli_longview",
          },
          null,
          2
        )
      );

      const result = await runCli(["grant", "start", requestPath, "--rs-url", rsUrl, "--format", "json"]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.ok(
        typeof result.json.request_uri === "string" && result.json.request_uri.startsWith("urn:pdpp:pending-consent:")
      );
      assert.ok(
        typeof result.json.authorization_url === "string" &&
          result.json.authorization_url.includes("/consent?request_uri=")
      );
      assert.equal(typeof result.json.expires_in, "number");
      assert.ok(typeof result.json.request_id === "string" && result.json.request_id.startsWith("req_"));
      assert.ok(
        typeof result.json.reference_trace_id === "string" && result.json.reference_trace_id.startsWith("trc_")
      );

      const trace = await runCli([
        "trace",
        "show",
        result.json.reference_trace_id,
        "--rs-url",
        rsUrl,
        "--format",
        "json",
      ]);
      assert.ok(trace.json, "expected CLI --format json output to parse");
      const submittedEvent = (trace.json.data || []).find((event) => event.event_type === "request.submitted");
      assert.ok(submittedEvent, "trace show should include request.submitted after CLI grant start");
      assert.equal(submittedEvent.request_id, result.json.request_id);
      assert.equal(submittedEvent.trace_id, result.json.reference_trace_id);
      assert.equal(result.stderr, "");
    });
  });

  test("grant start can discover the AS from PDPP_RS_URL", async () => {
    await withHarness(async ({ rsUrl, spotifyManifest }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-grant-env-rs-"));
      const requestPath = join(tmpDir, "request.json");
      writeFileSync(
        requestPath,
        JSON.stringify(
          {
            authorization_details: [
              {
                access_mode: "single_use",
                purpose_code: "https://pdpp.dev/purpose/compensation_planning",
                purpose_description: "Compare pay, equity, and benefits data",
                source: { id: spotifyManifest.connector_id, kind: "connector" },
                streams: [{ fields: ["id", "name"], name: "saved_tracks" }],
                type: "https://pdpp.dev/data-access",
              },
            ],
            client_display: { name: "Longview", verified: true },
            client_id: "cli_longview",
          },
          null,
          2
        )
      );

      const result = await runCli(["grant", "start", requestPath, "--format", "json"], { PDPP_RS_URL: rsUrl });
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.ok(
        typeof result.json.request_uri === "string" && result.json.request_uri.startsWith("urn:pdpp:pending-consent:")
      );
      assert.ok(
        typeof result.json.reference_trace_id === "string" && result.json.reference_trace_id.startsWith("trc_")
      );

      const trace = await runCli(["trace", "show", result.json.reference_trace_id, "--format", "json"], {
        PDPP_RS_URL: rsUrl,
      });
      assert.ok(trace.json, "expected CLI --format json output to parse");
      const submittedEvent = (trace.json.data || []).find((event) => event.event_type === "request.submitted");
      assert.ok(submittedEvent, "trace show should still inspect grant-start traces when only PDPP_RS_URL is set");
      assert.equal(submittedEvent.trace_id, result.json.reference_trace_id);
      assert.equal(result.stderr, "");
    });
  });

  test("grant start stages a native-provider PDPP request through /oauth/par", async () => {
    await withNativeHarness(async ({ asUrl, nativeManifest }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-native-grant-"));
      const requestPath = join(tmpDir, "request.json");
      writeFileSync(
        requestPath,
        JSON.stringify(
          {
            authorization_details: [
              {
                access_mode: "single_use",
                purpose_code: "https://pdpp.dev/purpose/financial_planning",
                purpose_description: "Compare pay, equity, and benefits data",
                source: { id: nativeManifest.provider_id, kind: "provider_native" },
                streams: [{ name: "pay_statements", view: "summary" }],
                type: "https://pdpp.dev/data-access",
              },
            ],
            client_display: { name: "Longview", verified: true },
            client_id: "cli_longview",
          },
          null,
          2
        )
      );

      const result = await runCli(["grant", "start", requestPath, "--as-url", asUrl, "--format", "json"]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.ok(
        typeof result.json.request_uri === "string" && result.json.request_uri.startsWith("urn:pdpp:pending-consent:")
      );
      assert.ok(
        typeof result.json.authorization_url === "string" &&
          result.json.authorization_url.includes("/consent?request_uri=")
      );
      assert.equal(typeof result.json.expires_in, "number");
      assert.equal(result.stderr, "");
    });
  });

  test("grant start fails honestly for unsupported broader OAuth request fields", async () => {
    await withHarness(async ({ asUrl, spotifyManifest }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-grant-unsupported-request-fields-"));
      const requestPath = join(tmpDir, "request.json");
      writeFileSync(
        requestPath,
        JSON.stringify(
          {
            authorization_details: [
              {
                access_mode: "single_use",
                purpose_code: "https://pdpp.dev/purpose/compensation_planning",
                purpose_description: "Compare pay, equity, and benefits data",
                source: { id: spotifyManifest.connector_id, kind: "connector" },
                streams: [{ fields: ["id", "name"], name: "saved_tracks" }],
                type: "https://pdpp.dev/data-access",
              },
            ],
            client_id: "cli_longview",
            redirect_uri: "https://client.example/callback",
            response_type: "code",
          },
          null,
          2
        )
      );

      const result = await runCliExpectFailureSpawned(["grant", "start", requestPath, "--as-url", asUrl, "--format", "json"]);

      assert.notEqual(result.code, 0);
      assert.match(result.stderr, TOP_LEVEL_REGEX_44);
    });
  });

  test("grant start fails honestly for contradictory stream selections", async () => {
    await withHarness(async ({ asUrl, spotifyManifest }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-grant-contradictory-stream-selection-"));
      const requestPath = join(tmpDir, "request.json");
      writeFileSync(
        requestPath,
        JSON.stringify(
          {
            authorization_details: [
              {
                access_mode: "single_use",
                purpose_code: "https://pdpp.dev/purpose/compensation_planning",
                purpose_description: "Compare pay, equity, and benefits data",
                source: { id: spotifyManifest.connector_id, kind: "connector" },
                streams: [{ fields: ["id", "name"], name: "saved_tracks", view: "basic" }],
                type: "https://pdpp.dev/data-access",
              },
            ],
            client_id: "cli_longview",
          },
          null,
          2
        )
      );

      const result = await runCliExpectFailureSpawned(["grant", "start", requestPath, "--as-url", asUrl, "--format", "json"]);

      assert.notEqual(result.code, 0);
      assert.match(result.stderr, TOP_LEVEL_REGEX_45);
    });
  });

  test("grant revoke surfaces correlation metadata in CLI output and timeline artifacts", async () => {
    await withNativeHarness(async ({ asUrl, rsUrl, nativeManifest }) => {
      await seedNorthstar(nativeManifest);
      const approved = await issueNorthstarClientGrant(asUrl, nativeManifest);

      const result = await runCli(["grant", "revoke", approved.grant.grant_id, "--rs-url", rsUrl, "--format", "json"], {
        PDPP_CLIENT_TOKEN: approved.token,
        PDPP_OWNER_TOKEN: "definitely-invalid-owner-token",
      });
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.revoked, true);
      assert.ok(typeof result.json.request_id === "string" && result.json.request_id.startsWith("req_"));
      assert.ok(
        typeof result.json.reference_trace_id === "string" && result.json.reference_trace_id.startsWith("trc_")
      );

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
      const revokedEvent = (timeline.json.data || []).find((event) => event.event_type === "grant.revoked");
      assert.ok(revokedEvent, "grant timeline should include grant.revoked after CLI revocation");
      assert.equal(revokedEvent.request_id, result.json.request_id);
      assert.equal(revokedEvent.trace_id, result.json.reference_trace_id);
    });
  });

  test(
    "malformed grant revocation surfaces correlation ids in timeline and trace readers",
    async () => {
      await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
        const ownerToken = await issueOwnerToken(asUrl, "u1");
        await seedSpotify(rsUrl, spotifyManifest, ownerToken, "u1");
        const approved = await approveGrant(asUrl, "u1", {
          access_mode: "continuous",
          client_id: "longview",
          purpose_code: "https://pdpp.dev/purpose/personalization",
          purpose_description: "Maintain a concert-recommendation profile over time",
          source: { id: spotifyManifest.connector_id, kind: "connector" },
          streams: [{ name: "top_artists", view: "basic" }],
        });

        const malformedGrant = JSON.parse(JSON.stringify(approved.grant));
        malformedGrant.source = {
          ...malformedGrant.source,
          debug_context: "should_not_escape",
          storage_connector_id: "leaky_storage_connector",
        };

        getDb()
          .prepare(`
        UPDATE grants
        SET grant_digest = NULL, grant_json = ?,
            storage_binding_json = ?
        WHERE grant_id = ?
      `)
          .run(
            JSON.stringify(malformedGrant),
            JSON.stringify({
              debug_context: "should_not_escape",
              source: { id: spotifyManifest.connector_id, kind: "connector" },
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
        const revokedFromTimeline = (timeline.json.data || []).find(
          (event) => event.event_type === "grant.revoked" && event.object_id === approved.grant.grant_id
        );
        assert.ok(
          revokedFromTimeline,
          "grant timeline should include grant.revoked for malformed grant revocation"
        );
        assert.equal(revokedFromTimeline.request_id, requestId);
        assert.equal(revokedFromTimeline.trace_id, traceId);

        const trace = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
        assert.ok(trace.json, "expected CLI --format json output to parse");
        const revokedFromTrace = (trace.json.data || []).find(
          (event) => event.event_type === "grant.revoked" && event.object_id === approved.grant.grant_id
        );
        assert.ok(revokedFromTrace, "trace show should include grant.revoked for malformed grant revocation");
        assert.equal(revokedFromTrace.request_id, requestId);
        assert.equal(revokedFromTrace.trace_id, traceId);
      }, undefined, "u1");
    }
  );

  test("removed helper routes stay removed", async () => {
    await withHarness(async ({ asUrl }) => {
      const ownerTokenResp = await fetch(`${asUrl}/owner-token`, {
        body: JSON.stringify({ subject_id: "u1" }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(ownerTokenResp.status, 404);

      const helperTokenResp = await fetch(`${asUrl}/grants/grt_fake/tokens`, {
        method: "POST",
      });
      assert.equal(helperTokenResp.status, 404);
    });
  });

  test("provider register rejects an invalid initial access token", async () => {
    await withHarness(async ({ rsUrl }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-register-fail-"));
      const requestPath = join(tmpDir, "client.json");
      writeFileSync(
        requestPath,
        JSON.stringify(
          {
            client_name: "Rejected Client",
            token_endpoint_auth_method: "none",
          },
          null,
          2
        )
      );

      const result = await runCliExpectFailureSpawned([
        "provider",
        "register",
        requestPath,
        "--rs-url",
        rsUrl,
        "--initial-access-token",
        "wrong-token",
        "--format",
        "json",
      ]);

      assert.notEqual(result.code, 0);
      assert.match(result.stderr, TOP_LEVEL_REGEX_49);
    });
  });

  test("a request with the wrong Source kind reaches review and cannot be approved from connector storage", async () => {
    await withHarness(async ({ asUrl, spotifyManifest }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-bad-grant-"));
      const requestPath = join(tmpDir, "request.json");
      writeFileSync(
        requestPath,
        JSON.stringify(
          {
            authorization_details: [
              {
                access_mode: "single_use",
                purpose_code: "https://pdpp.dev/purpose/financial_planning",
                purpose_description: "Compare pay, equity, and benefits data",
                source: { id: spotifyManifest.connector_id, kind: "provider_native" },
                streams: [{ fields: ["gross_pay", "net_pay"], name: "pay_statements" }],
                type: "https://pdpp.dev/data-access",
              },
            ],
            client_display: { name: "Longview", verified: true },
            client_id: "cli_longview",
          },
          null,
          2
        )
      );

      const result = await runCli(["grant", "start", requestPath, "--as-url", asUrl, "--format", "json"]);

      // The app gets the usual receipt. The owner's review names the problem and can't approve it.
      const review = await fetchJson(`${asUrl}/consent/review`, {
        body: JSON.stringify({ request_uri: JSON.parse(result.stdout).request_uri }),
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(review.status, 400);
      assert.match(JSON.stringify(review.body), TOP_LEVEL_REGEX_50);
    });
  });

  test("a native provider request that names an unknown provider_id reaches review and cannot be approved", async () => {
    await withNativeHarness(async ({ asUrl }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-native-provider-id-mismatch-"));
      const requestPath = join(tmpDir, "request.json");
      writeFileSync(
        requestPath,
        JSON.stringify(
          {
            authorization_details: [
              {
                access_mode: "single_use",
                purpose_code: "https://pdpp.dev/purpose/financial_planning",
                purpose_description: "Compare pay, equity, and benefits data",
                source: { id: "https://unknown.example/pdpp", kind: "provider_native" },
                streams: [{ fields: ["gross_pay", "net_pay"], name: "pay_statements" }],
                type: "https://pdpp.dev/data-access",
              },
            ],
            client_display: { name: "Longview", verified: true },
            client_id: "cli_longview",
          },
          null,
          2
        )
      );

      const result = await runCli(["grant", "start", requestPath, "--as-url", asUrl, "--format", "json"]);

      // The app gets the usual receipt. The owner's review names the problem and can't approve it.
      const review = await fetchJson(`${asUrl}/consent/review`, {
        body: JSON.stringify({ request_uri: JSON.parse(result.stdout).request_uri }),
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(review.status, 400);
      assert.match(JSON.stringify(review.body), TOP_LEVEL_REGEX_51);
    });
  });

  test(
    "grant start fails honestly when a native provider request mixes a legacy source scalar with a source object",
    async () => {
      await withNativeHarness(async ({ asUrl }) => {
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-native-binding-conflict-"));
        const requestPath = join(tmpDir, "request.json");
        writeFileSync(
          requestPath,
          JSON.stringify(
            {
              authorization_details: [
                {
                  access_mode: "single_use",
                  connector_id: "spotify",
                  purpose_code: "https://pdpp.dev/purpose/financial_planning",
                  purpose_description: "Compare pay, equity, and benefits data",
                  source: {
                    id: "northstar_hr",
                    kind: "provider_native",
                  },
                  streams: [{ fields: ["gross_pay", "net_pay"], name: "pay_statements" }],
                  type: "https://pdpp.dev/data-access",
                },
              ],
              client_display: { name: "Longview", verified: true },
              client_id: "cli_longview",
            },
            null,
            2
          )
        );

        const result = await runCliExpectFailureSpawned([
          "grant",
          "start",
          requestPath,
          "--as-url",
          asUrl,
          "--format",
          "json",
        ]);

        assert.notEqual(result.code, 0);
        assert.match(result.stderr, TOP_LEVEL_REGEX_52);
      });
    }
  );

  test("provider show exposes native provider naming from RS metadata", async () => {
    await withNativeHarness(async ({ rsUrl }) => {
      const result = await runCli(["provider", "show", "--rs-url", rsUrl, "--format", "json"]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "provider_metadata");
      assert.equal(result.json.resource_name, "Northstar HR Resource Server");
      assert.equal(result.stderr, "");
    });
  });

  test("agent bootstrap uses the reference-local DCR default without an explicit token", async () => {
    const server = await startServer({
      asPort: 0,
      dbPath: ":memory:",
      preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
      quiet: true,
      rsPort: 0,
      ...TEST_INTROSPECTION_SERVER_OPTS,
    });
    const asUrl = `http://localhost:${server.asPort}`;
    const rsUrl = `http://localhost:${server.rsPort}`;
    const cacheRoot = mkdtempSync(join(tmpdir(), "pdpp-agent-bootstrap-"));

    try {
      const result = await runCliSpawned([
        "agent",
        "bootstrap",
        "--as-url",
        asUrl,
        "--rs-url",
        rsUrl,
        "--cache-root",
        cacheRoot,
        "--format",
        "json",
      ]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.bootstrapped, true);
      assert.equal(result.json.as_url, asUrl);
      assert.equal(result.json.rs_url, rsUrl);
      assert.equal(typeof result.json.client_id, "string");
      assert.match(result.stderr, TOP_LEVEL_REGEX_53);
    } finally {
      rmSync(cacheRoot, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test("discovery-based login can immediately export owner data", async () => {
    await withHarness(async ({ asUrl, rsUrl, spotifyManifest }) => {
      const bootstrapOwnerToken = await issueOwnerToken(asUrl, "cli_owner");
      await seedSpotify(rsUrl, spotifyManifest, bootstrapOwnerToken);

      const proc = spawn(
        process.execPath,
        [
          CLI_PATH,
          "auth",
          "login",
          "--rs-url",
          rsUrl,
          "--client-id",
          "cli_longview",
          "--timeout-seconds",
          "15",
          "--format",
          "json",
        ],
        {
          cwd: REFERENCE_IMPL_DIR,
          env: { ...process.env, AS_URL: "", PDPP_AS_URL: "", PDPP_RS_URL: "", RS_URL: "" },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );

      let stdout = "";
      let stderr = "";
      proc.stdout.setEncoding("utf8");
      proc.stderr.setEncoding("utf8");
      proc.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      proc.stderr.on("data", (chunk) => {
        stderr += chunk;
      });

      const codeMatch = await waitForRegex(() => stderr, TOP_LEVEL_REGEX_54);
      const [, userCode] = codeMatch;
      assert.ok(userCode, "expected a captured user code group");

      const approveResp = await fetch(`${asUrl}/device/approve`, {
        body: new URLSearchParams({
          subject_id: "cli_owner",
          user_code: userCode,
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(approveResp.status, 200);

      const exitCode = await new Promise((resolve, reject) => {
        proc.on("error", reject);
        proc.on("close", resolve);
      });

      assert.equal(exitCode, 0, stderr);
      const loginResult = JSON.parse(stdout);
      assert.ok(loginResult.access_token);

      const exportResult = await runCli(
        [
          "owner",
          "export",
          "top_artists",
          "--connector-id",
          spotifyManifest.connector_id,
          "--rs-url",
          rsUrl,
          "--format",
          "jsonl",
        ],
        { PDPP_OWNER_TOKEN: loginResult.access_token }
      );

      const lines = exportResult.stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.ok(lines.length > 0);
      assert.ok(lines.some((row) => row.data?.name === "Radiohead"));
      assert.equal(exportResult.stderr, "");
    });
  });
});
