// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import {
  REFERENCE_IMPL_DIR,
  TEST_DCR_INITIAL_ACCESS_TOKEN,
  asRecord,
  runCli,
  runCliSpawned,
  runCliExpectFailureSpawned,
  withHarness,
} from "./cli.fixture.ts";

const TOP_LEVEL_REGEX_1 = /Reference trace ID: (trc_[A-Za-z0-9]+)/;
const TOP_LEVEL_REGEX_16 = /Invalid initial access token/;
const TOP_LEVEL_REGEX_17 = /Request ID: (req_[A-Za-z0-9]+)/;
const TOP_LEVEL_REGEX_18 = /redirect_uris must be a valid absolute URI/;
const TOP_LEVEL_REGEX_19 = /Request ID: (req_[A-Za-z0-9]+)/;
const TOP_LEVEL_REGEX_20 = /Reference trace ID: (trc_[A-Za-z0-9]+)/;
const TOP_LEVEL_REGEX_21 = /redirect_uris must be a valid absolute URI/;
const TOP_LEVEL_REGEX_22 = /Unsupported token_endpoint_auth_method: client_secret_basic/;
const TOP_LEVEL_REGEX_23 = /Unsupported application_type/i;
const TOP_LEVEL_REGEX_24 = /Unsupported grant_types/i;
const TOP_LEVEL_REGEX_25 = /Unsupported response_types/i;
const TOP_LEVEL_REGEX_26 = /Unsupported client metadata fields: jwks_uri, scope/;
const TOP_LEVEL_REGEX_27 = /redirect_uris must be a valid absolute URI/;
const TOP_LEVEL_REGEX_28 = /client_uri must be a valid absolute URI/;
const TOP_LEVEL_REGEX_29 = /manifest\.storage_binding must include only connector_id/;
const TOP_LEVEL_REGEX_30 = /connector manifests must not include storage_binding/;
const TOP_LEVEL_REGEX_31 = /request\.storage_binding must include only connector_id/;
const TOP_LEVEL_REGEX_32 = /request\.source_binding\.id must match request\.storage_binding\.connector_id/;
const TOP_LEVEL_REGEX_33 = /grant\.source must include only kind and id/;
const TOP_LEVEL_REGEX_34 = /grant\.grant_storage_binding must include only connector_id/;
const TOP_LEVEL_REGEX_35 = /grant\.source\.id must match grant\.grant_storage_binding\.connector_id/;
const TOP_LEVEL_REGEX_136 = /request\.source_binding must include only kind and id/;

describe("PDPP CLI smoke", () => {
  test("provider show summarizes discovery metadata from the RS", async () => {
    await withHarness(async ({ asUrl, rsUrl }) => {
      const advertisedAsUrl = asUrl.replace("http://localhost:", "http://127.0.0.1:");
      const result = await runCli(["provider", "show", "--rs-url", rsUrl, "--format", "json"]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "provider_metadata");
      assert.equal(result.json.resource_server, rsUrl);
      assert.equal(result.json.authorization_server, advertisedAsUrl);
      assert.deepEqual(result.json.authorization_servers_advertised, [advertisedAsUrl]);
      assert.equal(result.json.authorization_server_advertised, true);
      assert.equal(result.json.resource_name, "DataConnect Resource Server");
      assert.equal(result.json.pdpp_self_export_supported, true);
      assert.equal(result.json.device_authorization_supported, true);
      assert.equal(result.json.pushed_authorization_request_supported, true);
      assert.equal(result.json.pushed_authorization_request_endpoint, `${advertisedAsUrl}/oauth/par`);
      assert.equal(result.json.registration_endpoint, `${advertisedAsUrl}/oauth/register`);
      assert.equal(result.json.authorization_endpoint, `${advertisedAsUrl}/oauth/authorize`);
      assert.deepEqual(result.json.response_types_supported, ["code"]);
      assert.deepEqual(result.json.code_challenge_methods_supported, ["S256"]);
      assert.deepEqual(result.json.token_endpoint_auth_methods_supported, ["none", "private_key_jwt"]);
      assert.deepEqual(result.json.token_endpoint_auth_signing_alg_values_supported, ["RS256"]);
      const providerConnectCapabilities = result.json.pdpp_provider_connect_capabilities;
      assert.ok(Array.isArray(providerConnectCapabilities));
      assert.ok(providerConnectCapabilities.includes("owner_self_export"));
      assert.ok(providerConnectCapabilities.includes("third_party_client_connect"));
      assert.deepEqual(result.json.pdpp_registration_modes_supported, [
        "dynamic",
        "pre_registered_public",
        "client_id_metadata_document",
      ]);
      assert.equal(result.json.client_id_metadata_document_supported, true);
      assert.equal(result.stderr, "");
    });
  });

  test(
    "provider register creates a public dynamic client registration without an initial access token",
    async () => {
      await withHarness(async ({ asUrl, rsUrl }) => {
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-register-"));
        const requestPath = join(tmpDir, "client.json");
        writeFileSync(
          requestPath,
          JSON.stringify(
            {
              client_name: "Dynamic Longview",
              client_uri: "https://longview.example",
              policy_uri: "https://longview.example/privacy",
              redirect_uris: ["https://longview.example/callback"],
              token_endpoint_auth_method: "none",
              tos_uri: "https://longview.example/terms",
            },
            null,
            2
          )
        );

        const result = await runCli(["provider", "register", requestPath, "--rs-url", rsUrl, "--format", "json"]);
        assert.ok(result.json, "expected CLI --format json output to parse");

        assert.ok(typeof result.json.client_id === "string" && result.json.client_id.startsWith("cli_"));
        assert.equal(result.json.client_name, "Dynamic Longview");
        assert.equal(result.json.policy_uri, "https://longview.example/privacy");
        assert.equal(result.json.tos_uri, "https://longview.example/terms");
        assert.equal(result.json.token_endpoint_auth_method, "none");
        assert.deepEqual(result.json.redirect_uris, ["https://longview.example/callback"]);
        assert.ok(typeof result.json.request_id === "string" && result.json.request_id.startsWith("req_"));
        assert.ok(
          typeof result.json.reference_trace_id === "string" && result.json.reference_trace_id.startsWith("trc_")
        );

        const trace = await runCli([
          "trace",
          "show",
          result.json.reference_trace_id,
          "--as-url",
          asUrl,
          "--format",
          "json",
        ]);
        assert.ok(trace.json, "expected CLI --format json output to parse");
        const registeredEvent = (trace.json.data || []).find((event) => event.event_type === "client.registered");
        assert.ok(registeredEvent, "trace show should include client.registered after provider register");
        assert.equal(registeredEvent.request_id, result.json.request_id);
        assert.equal(registeredEvent.trace_id, result.json.reference_trace_id);
        assert.equal(registeredEvent.object_id, result.json.client_id);
        assert.equal(registeredEvent.data?.client_name, "Dynamic Longview");
        assert.equal(registeredEvent.data?.registration_access, "public");
        assert.equal(result.stderr, "");
      });
    }
  );

  test(
    "provider register failures preserve correlation ids and stay inspectable through trace show",
    async () => {
      await withHarness(async ({ asUrl, rsUrl }) => {
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-register-invalid-token-"));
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
        assert.match(result.stderr, TOP_LEVEL_REGEX_16);
        const requestId = result.stderr.match(TOP_LEVEL_REGEX_17)?.[1] || null;
        const traceId = result.stderr.match(TOP_LEVEL_REGEX_1)?.[1] || null;
        assert.ok(requestId, "provider register failure should surface a request id on stderr");
        assert.ok(traceId, "provider register failure should surface a reference trace id on stderr");

        const trace = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
        assert.ok(trace.json, "expected CLI --format json output to parse");
        const rejectedEvent = (trace.json.data || []).find((event) => event.event_type === "client.register_rejected");
        assert.ok(rejectedEvent, "trace show should include client.register_rejected for provider register failures");
        assert.equal(rejectedEvent.request_id, requestId);
        assert.equal(rejectedEvent.trace_id, traceId);
        assert.equal(rejectedEvent.data?.requested_client_name, "Rejected Client");
        assert.equal(rejectedEvent.data?.requested_token_endpoint_auth_method, "none");
        assert.equal(asRecord(rejectedEvent.data?.error).code, "invalid_client");
      });
    }
  );

  test(
    "provider register malformed URI failures preserve correlation ids and stay inspectable through trace show",
    async () => {
      await withHarness(async ({ asUrl, rsUrl }) => {
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-register-invalid-uri-trace-"));
        try {
          const requestPath = join(tmpDir, "client.json");
          writeFileSync(
            requestPath,
            JSON.stringify(
              {
                client_name: "Rejected URI Client",
                redirect_uris: ["not a uri"],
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
            TEST_DCR_INITIAL_ACCESS_TOKEN,
            "--format",
            "json",
          ]);

          assert.notEqual(result.code, 0);
          assert.match(result.stderr, TOP_LEVEL_REGEX_18);
          const requestId = result.stderr.match(TOP_LEVEL_REGEX_19)?.[1] || null;
          const traceId = result.stderr.match(TOP_LEVEL_REGEX_20)?.[1] || null;
          assert.ok(requestId, "malformed URI registration failure should surface a request id on stderr");
          assert.ok(traceId, "malformed URI registration failure should surface a reference trace id on stderr");

          const trace = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
          assert.ok(trace.json, "expected CLI --format json output to parse");
          const rejectedEvent = (trace.json.data || []).find(
            (event) => event.event_type === "client.register_rejected"
          );
          assert.ok(
            rejectedEvent,
            "trace show should include client.register_rejected for malformed URI registration failures"
          );
          assert.equal(rejectedEvent.request_id, requestId);
          assert.equal(rejectedEvent.trace_id, traceId);
          assert.equal(rejectedEvent.data?.requested_client_name, "Rejected URI Client");
          assert.equal(rejectedEvent.data?.requested_token_endpoint_auth_method, "none");
          assert.equal(asRecord(rejectedEvent.data?.error).code, "invalid_client_metadata");
          assert.match(String(asRecord(rejectedEvent.data?.error).message ?? ""), TOP_LEVEL_REGEX_21);
        } finally {
          rmSync(tmpDir, { force: true, recursive: true });
        }
      });
    }
  );

  test("provider register fails honestly for unsupported token_endpoint_auth_method values", async () => {
    await withHarness(async ({ rsUrl }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-register-unsupported-auth-method-"));
      const requestPath = join(tmpDir, "client.json");
      writeFileSync(
        requestPath,
        JSON.stringify(
          {
            client_name: "Too Broad Longview",
            token_endpoint_auth_method: "client_secret_basic",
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
        TEST_DCR_INITIAL_ACCESS_TOKEN,
        "--format",
        "json",
      ]);

      assert.notEqual(result.code, 0);
      assert.match(result.stderr, TOP_LEVEL_REGEX_22);
    });
  });

  test(
    "provider register fails honestly for unsupported launch-profile metadata like application_type",
    async () => {
      await withHarness(async ({ rsUrl }) => {
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-register-unsupported-profile-metadata-"));
        const requestPath = join(tmpDir, "client.json");
        writeFileSync(
          requestPath,
          JSON.stringify(
            {
              application_type: "browser",
              client_name: "Native Longview",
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
          TEST_DCR_INITIAL_ACCESS_TOKEN,
          "--format",
          "json",
        ]);

        assert.notEqual(result.code, 0);
        assert.match(result.stderr, TOP_LEVEL_REGEX_23);
      });
    }
  );

  test(
    "provider register fails honestly for unsupported launch-profile grant_types and response_types metadata",
    async () => {
      await withHarness(async ({ rsUrl }) => {
        const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-register-unsupported-flow-metadata-"));
        try {
          const unsupportedGrantTypesPath = join(tmpDir, "unsupported-grant-types.json");
          writeFileSync(
            unsupportedGrantTypesPath,
            JSON.stringify(
              {
                client_name: "Grant Types Longview",
                grant_types: ["client_credentials"],
                token_endpoint_auth_method: "none",
              },
              null,
              2
            )
          );

          const unsupportedGrantTypesResult = await runCliExpectFailureSpawned([
            "provider",
            "register",
            unsupportedGrantTypesPath,
            "--rs-url",
            rsUrl,
            "--initial-access-token",
            TEST_DCR_INITIAL_ACCESS_TOKEN,
            "--format",
            "json",
          ]);

          assert.notEqual(unsupportedGrantTypesResult.code, 0);
          assert.match(unsupportedGrantTypesResult.stderr, TOP_LEVEL_REGEX_24);

          const unsupportedResponseTypesPath = join(tmpDir, "unsupported-response-types.json");
          writeFileSync(
            unsupportedResponseTypesPath,
            JSON.stringify(
              {
                client_name: "Response Types Longview",
                response_types: ["token"],
                token_endpoint_auth_method: "none",
              },
              null,
              2
            )
          );

          const unsupportedResponseTypesResult = await runCliExpectFailureSpawned([
            "provider",
            "register",
            unsupportedResponseTypesPath,
            "--rs-url",
            rsUrl,
            "--initial-access-token",
            TEST_DCR_INITIAL_ACCESS_TOKEN,
            "--format",
            "json",
          ]);

          assert.notEqual(unsupportedResponseTypesResult.code, 0);
          assert.match(unsupportedResponseTypesResult.stderr, TOP_LEVEL_REGEX_25);
        } finally {
          rmSync(tmpDir, { force: true, recursive: true });
        }
      });
    }
  );

  test("provider register fails honestly for unsupported client metadata extension fields", async () => {
    await withHarness(async ({ rsUrl }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-register-unsupported-metadata-"));
      const requestPath = join(tmpDir, "client.json");
      writeFileSync(
        requestPath,
        JSON.stringify(
          {
            client_name: "Extension Longview",
            jwks_uri: "https://client.example/jwks.json",
            scope: "openid profile",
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
        TEST_DCR_INITIAL_ACCESS_TOKEN,
        "--format",
        "json",
      ]);

      assert.notEqual(result.code, 0);
      assert.match(result.stderr, TOP_LEVEL_REGEX_26);
    });
  });

  test("provider register fails honestly for malformed URI metadata fields", async () => {
    await withHarness(async ({ rsUrl }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-register-invalid-uri-metadata-"));
      try {
        const invalidRedirectUrisPath = join(tmpDir, "invalid-redirect-uris.json");
        writeFileSync(
          invalidRedirectUrisPath,
          JSON.stringify(
            {
              client_name: "Broken Redirect Client",
              redirect_uris: ["not a uri"],
              token_endpoint_auth_method: "none",
            },
            null,
            2
          )
        );

        const invalidRedirectUrisResult = await runCliExpectFailureSpawned([
          "provider",
          "register",
          invalidRedirectUrisPath,
          "--rs-url",
          rsUrl,
          "--initial-access-token",
          TEST_DCR_INITIAL_ACCESS_TOKEN,
          "--format",
          "json",
        ]);

        assert.notEqual(invalidRedirectUrisResult.code, 0);
        assert.match(invalidRedirectUrisResult.stderr, TOP_LEVEL_REGEX_27);

        const invalidClientUriPath = join(tmpDir, "invalid-client-uri.json");
        writeFileSync(
          invalidClientUriPath,
          JSON.stringify(
            {
              client_name: "Broken Client URI",
              client_uri: "still not a uri",
              token_endpoint_auth_method: "none",
            },
            null,
            2
          )
        );

        const invalidClientUriResult = await runCliExpectFailureSpawned([
          "provider",
          "register",
          invalidClientUriPath,
          "--rs-url",
          rsUrl,
          "--initial-access-token",
          TEST_DCR_INITIAL_ACCESS_TOKEN,
          "--format",
          "json",
        ]);

        assert.notEqual(invalidClientUriResult.code, 0);
        assert.match(invalidClientUriResult.stderr, TOP_LEVEL_REGEX_28);
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
      }
    });
  });

  test("inspect manifest handles native provider manifests and normalizes primary_key display", async () => {
    const manifestPath = join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/northstar-hr.json");
    const result = await runCliSpawned(["inspect", "manifest", manifestPath, "--format", "json"]);
    assert.ok(result.json, "expected CLI --format json output to parse");

    assert.ok(Array.isArray(result.json));
    const payStatements = result.json.find((stream) => stream.stream === "pay_statements");
    assert.equal(payStatements.source_kind, "provider_native");
    assert.equal(payStatements.source_id, "https://northstar.example/pdpp");
    assert.equal(payStatements.primary_key, "statement_id");
    assert.equal(result.stderr, "");
  });

  test("inspect manifest rejects malformed native storage_binding instead of masking it", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-manifest-invalid-native-storage-"));
    const manifestPath = join(tmpDir, "manifest.json");
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          name: "Northstar HR",
          provider_id: "northstar_hr",
          storage_binding: {
            connector_id: "northstar_hr_native",
            debug_context: "should_not_be_accepted",
          },
          streams: [
            {
              name: "pay_statements",
              primary_key: "statement_id",
              schema: {
                properties: {
                  statement_id: { type: "string" },
                },
                type: "object",
              },
              semantics: "urn:pdpp:stream:pay_statements",
            },
          ],
          version: "0.1.0",
        },
        null,
        2
      )
    );

    const result = await runCliExpectFailureSpawned(["inspect", "manifest", manifestPath, "--format", "json"]);

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, TOP_LEVEL_REGEX_29);
  });

  test("inspect manifest rejects connector manifests that include native-only storage_binding", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-manifest-connector-storage-binding-"));
    const manifestPath = join(tmpDir, "manifest.json");
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          connector_id: "https://registry.pdpp.dev/connectors/spotify",
          display_name: "Spotify",
          storage_binding: {
            connector_id: "spotify_native_storage",
          },
          streams: [
            {
              name: "top_artists",
              primary_key: "id",
              schema: {
                properties: {
                  id: { type: "string" },
                },
                type: "object",
              },
              semantics: "mutable_state",
            },
          ],
          version: "1.0.0",
        },
        null,
        2
      )
    );

    const result = await runCliExpectFailureSpawned(["inspect", "manifest", manifestPath, "--format", "json"]);

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, TOP_LEVEL_REGEX_30);
  });

  test("inspect request renders the current normalized request shape", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-request-"));
    const requestPath = join(tmpDir, "normalized-request.json");
    writeFileSync(
      requestPath,
      JSON.stringify(
        {
          client: {
            client_display: { name: "Longview" },
            client_id: "longview",
          },
          request_kind: "pdpp_selection_request",
          request_version: "reference.v1",
          selection: {
            access_mode: "continuous",
            purpose_code: "https://pdpp.dev/purpose/financial_planning",
            purpose_description: "Use this data for financial planning.",
            streams: [{ name: "pay_statements" }, { name: "equity_grants" }],
            type: "https://pdpp.dev/data-access",
          },
          source_binding: { id: "northstar_hr", kind: "provider_native" },
          storage_binding: {
            connector_id: "northstar_hr_native",
          },
        },
        null,
        2
      )
    );

    const result = await runCli(["inspect", "request", requestPath, "--format", "json"]);
    assert.ok(result.json, "expected CLI --format json output to parse");

    assert.equal(result.json.client_display, "Longview");
    assert.equal(result.json.purpose_code, "https://pdpp.dev/purpose/financial_planning");
    assert.equal(result.json.access_mode, "continuous");
    assert.equal(result.json.source_kind, "provider_native");
    assert.equal(result.json.source_id, "northstar_hr");
    assert.equal(result.json.streams, "pay_statements, equity_grants");
    assert.equal(result.stderr, "");
  });

  test("inspect request rejects malformed source_binding instead of masking it", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-request-invalid-"));
    const requestPath = join(tmpDir, "malformed-request.json");
    writeFileSync(
      requestPath,
      JSON.stringify(
        {
          client: {
            client_display: { name: "Longview" },
            client_id: "longview",
          },
          request_kind: "pdpp_selection_request",
          request_version: "reference.v1",
          selection: {
            access_mode: "continuous",
            purpose_code: "https://pdpp.dev/purpose/financial_planning",
            purpose_description: "Use this data for financial planning.",
            streams: [{ name: "pay_statements" }],
            type: "https://pdpp.dev/data-access",
          },
          source_binding: {
            connector_id: "northstar_hr_native",
          },
          storage_binding: {
            connector_id: "northstar_hr_native",
          },
        },
        null,
        2
      )
    );

    const result = await runCliExpectFailureSpawned(["inspect", "request", requestPath, "--format", "json"]);

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, TOP_LEVEL_REGEX_136);
  });

  test("inspect request rejects malformed storage_binding instead of masking it", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-request-invalid-storage-"));
    const requestPath = join(tmpDir, "malformed-request.json");
    writeFileSync(
      requestPath,
      JSON.stringify(
        {
          client: {
            client_display: { name: "Longview" },
            client_id: "longview",
          },
          request_kind: "pdpp_selection_request",
          request_version: "reference.v1",
          selection: {
            access_mode: "continuous",
            purpose_code: "https://pdpp.dev/purpose/financial_planning",
            purpose_description: "Use this data for financial planning.",
            streams: [{ name: "pay_statements" }],
            type: "https://pdpp.dev/data-access",
          },
          source_binding: { id: "northstar_hr_native", kind: "connector" },
          storage_binding: {
            connector_id: "northstar_hr_native",
            debug_context: "should_not_be_accepted",
          },
        },
        null,
        2
      )
    );

    const result = await runCliExpectFailureSpawned(["inspect", "request", requestPath, "--format", "json"]);

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, TOP_LEVEL_REGEX_31);
  });

  test("inspect request rejects connector and storage binding mismatches instead of masking them", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-request-mismatched-storage-"));
    const requestPath = join(tmpDir, "mismatched-request.json");
    writeFileSync(
      requestPath,
      JSON.stringify(
        {
          client: {
            client_display: { name: "Longview" },
            client_id: "longview",
          },
          request_kind: "pdpp_selection_request",
          request_version: "reference.v1",
          selection: {
            access_mode: "continuous",
            purpose_code: "https://pdpp.dev/purpose/financial_planning",
            purpose_description: "Use this data for financial planning.",
            streams: [{ name: "pay_statements" }],
            type: "https://pdpp.dev/data-access",
          },
          source_binding: { id: "northstar_hr_native", kind: "connector" },
          storage_binding: {
            connector_id: "other_storage_connector",
          },
        },
        null,
        2
      )
    );

    const result = await runCliExpectFailureSpawned(["inspect", "request", requestPath, "--format", "json"]);

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, TOP_LEVEL_REGEX_32);
  });

  test("inspect grant renders current grant source and client display fields", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-grant-"));
    const grantPath = join(tmpDir, "grant.json");
    writeFileSync(
      grantPath,
      JSON.stringify(
        {
          access_mode: "continuous",
          client: {
            client_display: { name: "Longview" },
            client_id: "longview",
          },
          expires_at: null,
          grant_id: "grt_test",
          purpose_code: "https://pdpp.dev/purpose/financial_planning",
          purpose_description: "Use this data for financial planning.",
          source: { id: "northstar_hr", kind: "provider_native" },
          streams: [{ name: "pay_statements" }, { name: "equity_grants" }],
          subject: { id: "employee_1" },
        },
        null,
        2
      )
    );

    const result = await runCli(["inspect", "grant", grantPath, "--format", "json"]);
    assert.ok(result.json, "expected CLI --format json output to parse");

    assert.equal(result.json.grant_id, "grt_test");
    assert.equal(result.json.client_id, "longview");
    assert.equal(result.json.client_display, "Longview");
    assert.equal(result.json.subject_id, "employee_1");
    assert.equal(result.json.access_mode, "continuous");
    assert.equal(result.json.purpose_code, "https://pdpp.dev/purpose/financial_planning");
    assert.equal(result.json.source_kind, "provider_native");
    assert.equal(result.json.source_id, "northstar_hr");
    assert.equal(result.json.streams, "pay_statements, equity_grants");
    assert.equal(result.stderr, "");
  });

  test("inspect grant rejects malformed source instead of masking it", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-grant-invalid-"));
    const grantPath = join(tmpDir, "malformed-grant.json");
    writeFileSync(
      grantPath,
      JSON.stringify(
        {
          access_mode: "continuous",
          client: {
            client_display: { name: "Longview" },
            client_id: "longview",
          },
          expires_at: null,
          grant_id: "grt_test",
          purpose_code: "https://pdpp.dev/purpose/financial_planning",
          purpose_description: "Use this data for financial planning.",
          source: {
            connector_id: "northstar_hr_native",
          },
          streams: [{ name: "pay_statements" }],
          subject: { id: "employee_1" },
        },
        null,
        2
      )
    );

    const result = await runCliExpectFailureSpawned(["inspect", "grant", grantPath, "--format", "json"]);

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, TOP_LEVEL_REGEX_33);
  });

  test("inspect grant rejects malformed optional grant_storage_binding instead of masking it", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-grant-invalid-storage-"));
    const grantPath = join(tmpDir, "malformed-grant.json");
    writeFileSync(
      grantPath,
      JSON.stringify(
        {
          access_mode: "continuous",
          client: {
            client_display: { name: "Longview" },
            client_id: "longview",
          },
          expires_at: null,
          grant_id: "grt_test",
          grant_storage_binding: {
            connector_id: "northstar_hr_native",
            debug_context: "should_not_be_accepted",
          },
          purpose_code: "https://pdpp.dev/purpose/financial_planning",
          purpose_description: "Use this data for financial planning.",
          source: { id: "northstar_hr_native", kind: "connector" },
          streams: [{ name: "pay_statements" }],
          subject: { id: "employee_1" },
        },
        null,
        2
      )
    );

    const result = await runCliExpectFailureSpawned(["inspect", "grant", grantPath, "--format", "json"]);

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, TOP_LEVEL_REGEX_34);
  });

  test(
    "inspect grant rejects connector and grant_storage_binding mismatches instead of masking them",
    async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-cli-grant-mismatched-storage-"));
      const grantPath = join(tmpDir, "mismatched-grant.json");
      writeFileSync(
        grantPath,
        JSON.stringify(
          {
            access_mode: "continuous",
            client: {
              client_display: { name: "Longview" },
              client_id: "longview",
            },
            expires_at: null,
            grant_id: "grt_test",
            grant_storage_binding: {
              connector_id: "other_storage_connector",
            },
            purpose_code: "https://pdpp.dev/purpose/financial_planning",
            purpose_description: "Use this data for financial planning.",
            source: { id: "northstar_hr_native", kind: "connector" },
            streams: [{ name: "pay_statements" }],
            subject: { id: "employee_1" },
          },
          null,
          2
        )
      );

      const result = await runCliExpectFailureSpawned(["inspect", "grant", grantPath, "--format", "json"]);

      assert.notEqual(result.code, 0);
      assert.match(result.stderr, TOP_LEVEL_REGEX_35);
    }
  );
});
