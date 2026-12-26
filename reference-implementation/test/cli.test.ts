// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { accessTokenIdOf } from "../lib/access-token-id.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { seedableConnectorsFromManifests } from "../cli/commands/seed.ts";
import { SUPPORTED_SEED_CONNECTOR_KEYS } from "../connectors/seed/index.ts";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { TEST_INTROSPECTION_SERVER_OPTS, TEST_RS_INTROSPECTION_CREDENTIALS } from "./helpers/introspection-test-credentials.ts";
import { loopbackPort } from "./helpers/loopback-port.ts";
import {
  CLI_PATH,
  REFERENCE_IMPL_DIR,
  __dirname,
  asRecord,
  closeServer,
  createTempDbPath,
  execFile,
  fetchJson,
  issueNorthstarClientGrant,
  issueOwnerToken,
  runCli,
  runCliSpawned,
  runCliExpectFailureSpawned,
  seedNorthstar,
  type GenericJsonBody,
  updateRegisteredClientRow,
  waitForRegex,
  withHarness,
  withNativeHarness,
} from "./cli.fixture.ts";

const TOP_LEVEL_REGEX_2 = /^warning: "pdpp trace show" is deprecated; use "pdpp ref trace show" instead\.$/m;
const TOP_LEVEL_REGEX_4 = /User code: ([A-Z0-9]+)/;
const TOP_LEVEL_REGEX_5 = /Verification URI:/;
const TOP_LEVEL_REGEX_6 = /User code: ([A-Z0-9]+)/;
const TOP_LEVEL_REGEX_7 = /Verification URI:/;
const TOP_LEVEL_REGEX_8 = /The resource owner denied the request/;
const TOP_LEVEL_REGEX_9 = /Request ID: req_/;
const TOP_LEVEL_REGEX_10 = /Reference trace ID: trc_/;
const TOP_LEVEL_REGEX_11 = /Registered client cli_longview is malformed or no longer valid/;
const TOP_LEVEL_REGEX_12 = /Request ID: req_/;
const TOP_LEVEL_REGEX_13 = /Reference trace ID: trc_/;
const TOP_LEVEL_REGEX_14 = /denied the request/;
const TOP_LEVEL_REGEX_15 = /malformed or no longer valid/;
const TOP_LEVEL_REGEX_137 =
  /Missing introspection caller credentials: set PDPP_RS_INTROSPECTION_CLIENT_ID and PDPP_RS_INTROSPECTION_CLIENT_SECRET/;

test("PDPP CLI smoke", async (t) => {
  await t.test("auth introspect returns owner token metadata", async () => {
    await withHarness(async ({ asUrl, rsUrl }) => {
      const ownerToken = await issueOwnerToken(asUrl, "cli_owner");
      const result = await runCliSpawned(["auth", "introspect", "--rs-url", rsUrl, "--token", ownerToken, "--format", "json"]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.active, true);
      assert.equal(result.json.pdpp_token_kind, "owner");
      assert.equal(result.json.subject_id, "cli_owner");
      assert.equal(result.stderr, "");
    });
  });

  await t.test(
    "auth introspect exposes native client authorization details without storage-binding leakage",
    async () => {
      await withNativeHarness(async ({ asUrl, rsUrl, nativeManifest }) => {
        await seedNorthstar(nativeManifest);
        const approved = await issueNorthstarClientGrant(asUrl, nativeManifest);

        const result = await runCli([
          "auth",
          "introspect",
          "--rs-url",
          rsUrl,
          "--token",
          approved.token,
          "--format",
          "json",
        ]);
        assert.ok(result.json, "expected CLI --format json output to parse");

        assert.equal(result.json.active, true);
        assert.equal(result.json.pdpp_token_kind, "client");
        assert.equal(result.json.grant_id, approved.grant.grant_id);
        assert.equal(result.json.client_id, asRecord(approved.grant.client).client_id);
        assert.equal(result.json.subject_id, "cli_owner");
        assert.ok(typeof result.json.trace_id === "string" && result.json.trace_id.startsWith("trc_"));
        assert.ok(typeof result.json.scenario_id === "string" && result.json.scenario_id.startsWith("scn_"));
        const resultAuthorizationDetails = asRecord(
          (result.json.authorization_details as readonly unknown[] | undefined)?.[0]
        );
        const resultGrantSource = asRecord(resultAuthorizationDetails.source);
        assert.equal(resultGrantSource.kind, "provider_native");
        assert.equal(resultGrantSource.id, nativeManifest.provider_id);
        assert.equal("grant_storage_binding" in resultAuthorizationDetails, false);
        assert.equal(result.stderr, "");

        const recordsResponse = await fetch(`${rsUrl}/v1/streams/pay_statements/records`, {
          headers: { Authorization: `Bearer ${approved.token}` },
        });
        assert.equal(recordsResponse.status, 200, "issued native grant reads the serving binding");
        const recordsBody = (await recordsResponse.json()) as { data?: unknown[] };
        assert.ok(recordsBody.data?.length, "native serving binding returns the seeded pay statement");
      });
    }
  );

  await t.test("auth introspect requires caller credentials from the environment", async () => {
    const result = await runCliExpectFailureSpawned(
      ["auth", "introspect", "--rs-url", "http://localhost:1", "--token", "token"],
      {
        PDPP_RS_INTROSPECTION_CLIENT_ID: "",
        PDPP_RS_INTROSPECTION_CLIENT_SECRET: "",
      }
    );

    assert.equal(result.code, 2);
    assert.match(result.stderr, TOP_LEVEL_REGEX_137);
  });

  await t.test("auth introspect preserves grant_invalid client context", async () => {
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
        ownerAuthSubjectId: "cli_owner",
        asPort: server.asPort,
        dbPath,
        nativeManifest,
        preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
        quiet: true,
        rsPort: server.rsPort,
        ...TEST_INTROSPECTION_SERVER_OPTS,
      });

      const result = await runCli([
        "auth",
        "introspect",
        "--rs-url",
        rsUrl,
        "--token",
        approved.token,
        "--format",
        "json",
      ]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.active, false);
      assert.equal(result.json.inactive_reason, "authorization_state.unsupported_legacy_shape");
      assert.equal(result.json.grant_id, approved.grant.grant_id);
      assert.equal(result.json.client_id, asRecord(approved.grant.client).client_id);
      assert.equal(result.json.subject_id, "cli_owner");
      assert.ok(typeof result.json.trace_id === "string" && result.json.trace_id.startsWith("trc_"));
      assert.ok(typeof result.json.scenario_id === "string" && result.json.scenario_id.startsWith("scn_"));
      assert.equal(result.stderr, "");
    } finally {
      await closeServer(server);
      cleanup();
    }
  });

  await t.test("auth introspect preserves grant_revoked client context", async () => {
    await withNativeHarness(async ({ asUrl, rsUrl, nativeManifest }) => {
      await seedNorthstar(nativeManifest);
      const approved = await issueNorthstarClientGrant(asUrl, nativeManifest);

      await fetchJson(`${asUrl}/grants/${approved.grant.grant_id}/revoke`, {
        headers: {
          Authorization: `Bearer ${approved.token}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      });

      const result = await runCli([
        "auth",
        "introspect",
        "--rs-url",
        rsUrl,
        "--token",
        approved.token,
        "--format",
        "json",
      ]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.active, false);
      assert.equal(result.json.inactive_reason, "grant_revoked");
      assert.equal(result.json.grant_id, approved.grant.grant_id);
      assert.equal(result.json.client_id, asRecord(approved.grant.client).client_id);
      assert.equal(result.json.subject_id, "cli_owner");
      assert.ok(typeof result.json.trace_id === "string" && result.json.trace_id.startsWith("trc_"));
      assert.ok(typeof result.json.scenario_id === "string" && result.json.scenario_id.startsWith("scn_"));
      assert.equal(result.stderr, "");
    });
  });

  await t.test("auth introspect preserves grant_expired client context", async () => {
    await withNativeHarness(async ({ asUrl, rsUrl, nativeManifest }) => {
      await seedNorthstar(nativeManifest);
      const approved = await issueNorthstarClientGrant(asUrl, nativeManifest);

      const end = new Date(Date.now() - 60_000).toISOString();
      getDb().prepare("UPDATE grants SET expires_at = ? WHERE grant_id = ?").run(end, approved.grant.grant_id);
      getDb().prepare("UPDATE tokens SET expires_at = ? WHERE token_id = ?").run(end, accessTokenIdOf(approved.token));

      const result = await runCli([
        "auth",
        "introspect",
        "--rs-url",
        rsUrl,
        "--token",
        approved.token,
        "--format",
        "json",
      ]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.active, false);
      assert.equal(result.json.inactive_reason, "grant_expired");
      assert.equal(result.json.grant_id, approved.grant.grant_id);
      assert.equal(result.json.client_id, asRecord(approved.grant.client).client_id);
      assert.equal(result.json.subject_id, "cli_owner");
      assert.ok(typeof result.json.trace_id === "string" && result.json.trace_id.startsWith("trc_"));
      assert.ok(typeof result.json.scenario_id === "string" && result.json.scenario_id.startsWith("scn_"));
      assert.equal(result.stderr, "");
    });
  });

  await t.test("auth login completes a real owner device flow", async () => {
    await withHarness(async ({ asUrl, rsUrl }) => {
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
          env: {
            ...process.env,
            AS_URL: "",
            PDPP_AS_URL: "",
            PDPP_RS_INTROSPECTION_CLIENT_ID: TEST_RS_INTROSPECTION_CREDENTIALS.clientId,
            PDPP_RS_INTROSPECTION_CLIENT_SECRET: TEST_RS_INTROSPECTION_CREDENTIALS.clientSecret,
            PDPP_RS_URL: "",
            RS_URL: "",
          },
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

      const codeMatch = await waitForRegex(() => stderr, TOP_LEVEL_REGEX_4);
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
      assert.equal(loginResult.token_type, "Bearer");
      assert.ok(loginResult.access_token);

      const introspection = await runCli([
        "auth",
        "introspect",
        "--as-url",
        asUrl,
        "--token",
        loginResult.access_token,
        "--format",
        "json",
      ]);
      assert.ok(introspection.json, "expected CLI --format json output to parse");
      assert.equal(introspection.json.active, true);
      assert.equal(introspection.json.pdpp_token_kind, "owner");
      assert.equal(introspection.json.subject_id, "cli_owner");
      assert.ok(loginResult.request_id?.startsWith("req_"));
      assert.ok(loginResult.reference_trace_id?.startsWith("trc_"));
      assert.match(stderr, TOP_LEVEL_REGEX_5);
    });
  });

  await t.test("auth login fails honestly when the owner denies the device flow", async () => {
    await withHarness(async ({ asUrl, rsUrl }) => {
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

      const codeMatch = await waitForRegex(() => stderr, TOP_LEVEL_REGEX_6);
      const [, userCode] = codeMatch;
      assert.ok(userCode, "expected a captured user code group");

      const denyResp = await fetch(`${asUrl}/device/deny`, {
        body: new URLSearchParams({
          subject_id: "cli_owner",
          user_code: userCode,
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(denyResp.status, 200);

      const exitCode = await new Promise((resolve, reject) => {
        proc.on("error", reject);
        proc.on("close", resolve);
      });

      assert.notEqual(exitCode, 0);
      assert.equal(stdout, "");
      assert.match(stderr, TOP_LEVEL_REGEX_7);
      assert.match(stderr, TOP_LEVEL_REGEX_8);
      assert.match(stderr, TOP_LEVEL_REGEX_9);
      assert.match(stderr, TOP_LEVEL_REGEX_10);
    });
  });

  await t.test("auth login fails honestly when the owner device client row is malformed", async () => {
    await withHarness(async ({ rsUrl }) => {
      await updateRegisteredClientRow("cli_longview", {
        metadata_json: "{",
      });

      const result = await runCliExpectFailureSpawned([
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
      ]);

      assert.notEqual(result.code, 0);
      assert.match(result.stderr, TOP_LEVEL_REGEX_11);
      assert.match(result.stderr, TOP_LEVEL_REGEX_12);
      assert.match(result.stderr, TOP_LEVEL_REGEX_13);
    });
  });

  await t.test("trace show keeps owner device artifacts inspectable", async () => {
    await withHarness(async ({ asUrl, rsUrl }) => {
      const deviceResp = await fetch(`${asUrl}/oauth/device_authorization`, {
        body: new URLSearchParams({ client_id: "cli_longview" }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(deviceResp.status, 200);
      const requestId = deviceResp.headers.get("Request-Id");
      const traceId = deviceResp.headers.get("PDPP-Reference-Trace-Id");
      assert.ok(requestId, "expected Request-Id header");
      assert.ok(traceId, "expected PDPP-Reference-Trace-Id header");
      assert.ok(requestId.startsWith("req_"));
      assert.ok(traceId.startsWith("trc_"));
      const device = (await deviceResp.json()) as GenericJsonBody;
      assert.ok(device.user_code, "expected user_code from device authorization");
      assert.ok(device.device_code, "expected device_code from device authorization");

      const approveResp = await fetch(`${asUrl}/device/approve`, {
        body: new URLSearchParams({
          subject_id: "cli_owner",
          user_code: device.user_code,
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(approveResp.status, 200);

      const exchangeResp = await fetch(`${asUrl}/oauth/token`, {
        body: new URLSearchParams({
          client_id: "cli_longview",
          device_code: device.device_code,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(exchangeResp.status, 200);

      const result = await runCli(["trace", "show", traceId, "--rs-url", rsUrl, "--format", "json"]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "trace");
      assert.equal(result.json.trace_id, traceId);

      const requestSubmitted = (result.json.data || []).find(
        (event) => event.event_type === "request.submitted" && event.data?.issuance_path === "owner_device_flow"
      );
      assert.ok(requestSubmitted, "trace show should include owner-device request.submitted");
      assert.equal(requestSubmitted.request_id, requestId);
      assert.equal(requestSubmitted.client_id, "cli_longview");
      // Public _ref redacts the device-code object id on owner_device_auth
      // (harden-reference-auth-surfaces §7); user_code is dropped at ingress.
      assert.equal(requestSubmitted.object_id, "<redacted-device-code>");
      assert.equal(requestSubmitted.data?.user_code, undefined);

      const approved = (result.json.data || []).find(
        (event) => event.event_type === "consent.approved" && event.object_type === "owner_device_auth"
      );
      assert.ok(approved, "trace show should include owner-device consent.approved");
      assert.equal(approved.request_id, requestId);
      assert.equal(approved.client_id, "cli_longview");
      assert.equal(approved.object_id, "<redacted-device-code>");
      assert.equal(approved.data?.user_code, undefined);

      const tokenIssued = (result.json.data || []).find(
        (event) => event.event_type === "token.issued" && event.data?.issuance_path === "owner_device_flow"
      );
      assert.ok(tokenIssued, "trace show should include owner-device token.issued");
      assert.equal(tokenIssued.request_id, requestId);
      assert.equal(tokenIssued.client_id, "cli_longview");
      assert.equal(tokenIssued.data?.user_code, undefined);
      assert.equal(result.stderr, "");
    });
  });

  await t.test("trace show keeps denied owner device artifacts inspectable", async () => {
    await withHarness(async ({ asUrl }) => {
      const deviceResp = await fetch(`${asUrl}/oauth/device_authorization`, {
        body: new URLSearchParams({ client_id: "cli_longview" }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(deviceResp.status, 200);
      const requestId = deviceResp.headers.get("Request-Id");
      const traceId = deviceResp.headers.get("PDPP-Reference-Trace-Id");
      assert.ok(requestId, "expected Request-Id header");
      assert.ok(traceId, "expected PDPP-Reference-Trace-Id header");
      assert.ok(requestId.startsWith("req_"));
      assert.ok(traceId.startsWith("trc_"));
      const device = (await deviceResp.json()) as GenericJsonBody;
      assert.ok(device.user_code, "expected user_code from device authorization");
      assert.ok(device.device_code, "expected device_code from device authorization");

      const denyResp = await fetch(`${asUrl}/device/deny`, {
        body: new URLSearchParams({
          subject_id: "cli_owner",
          user_code: device.user_code,
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(denyResp.status, 200);

      const exchangeResp = await fetch(`${asUrl}/oauth/token`, {
        body: new URLSearchParams({
          client_id: "cli_longview",
          device_code: device.device_code,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(exchangeResp.status, 400);

      const result = await runCli(["trace", "show", traceId, "--as-url", asUrl, "--format", "json"]);
      assert.ok(result.json, "expected CLI --format json output to parse");

      assert.equal(result.json.object, "trace");
      assert.equal(result.json.trace_id, traceId);

      const rejected = (result.json.data || []).find(
        (event) => event.event_type === "request.rejected" && event.request_id === requestId
      );
      assert.ok(rejected, "trace show should include request.rejected for owner-device denial");
      assert.equal(rejected.client_id, "cli_longview");
      assert.equal(rejected.object_id, "<redacted-device-code>");
      assert.equal(rejected.data?.issuance_path, "owner_device_flow");
      assert.equal(rejected.data?.user_code, undefined);
      assert.equal(asRecord(rejected.data?.error).code, "access_denied");
      assert.match(String(asRecord(rejected.data?.error).message ?? ""), TOP_LEVEL_REGEX_14);
      assert.equal(result.stderr, "");
    });
  });

  await t.test("trace show keeps rejected owner device start artifacts inspectable", async () => {
    await withHarness(async ({ asUrl }) => {
      await updateRegisteredClientRow("cli_longview", {
        metadata_json: "{",
      });

      const deviceResp = await fetch(`${asUrl}/oauth/device_authorization`, {
        body: new URLSearchParams({ client_id: "cli_longview" }).toString(),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
      assert.equal(deviceResp.status, 400);
      const requestId = deviceResp.headers.get("Request-Id");
      const traceId = deviceResp.headers.get("PDPP-Reference-Trace-Id");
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
      assert.ok(rejected, "trace show should include request.rejected for owner-device start failures");
      assert.equal(rejected.client_id, "cli_longview");
      assert.equal(rejected.data?.issuance_path, "owner_device_flow");
      assert.equal(asRecord(rejected.data?.error).code, "invalid_client");
      assert.match(String(asRecord(rejected.data?.error).message ?? ""), TOP_LEVEL_REGEX_15);
      assert.equal(result.stderr, "");
    });
  });
});

// Explicit coverage for the `pdpp ref` migration deprecation hint emitted
// by cli/index.ts when legacy operator aliases are invoked. The
// CLI smoke tests scrub this warning via
// `scrubLegacyAliasWarning`; this test pins the warning behavior itself
// so a future change to the alias surface still trips a test rather than
// silently being masked.
test("legacy operator aliases emit a deprecation hint pointing at `pdpp ref ...`", async () => {
  await withHarness(async ({ asUrl }) => {
    // Use a bogus identifier so the handler returns quickly; we only
    // need to observe the stderr deprecation line, not a successful
    // round-trip.
    const { stderr } = await execFile(
      process.execPath,
      [CLI_PATH, "trace", "show", "trc_nope", "--as-url", asUrl, "--format", "json"],
      {
        cwd: REFERENCE_IMPL_DIR,
        env: {
          ...process.env,
          AS_URL: "",
          PDPP_AS_URL: "",
          PDPP_RS_URL: "",
          RS_URL: "",
        },
      }
    ).catch((error) => ({ stderr: error.stderr || "" }));
    assert.match(
      stderr,
      TOP_LEVEL_REGEX_2,
      "legacy `pdpp trace show` alias should emit a single deprecation hint on stderr"
    );
  });
});

test("agent unknown subcommands return a usage exit code through the CLI process", async () => {
  const result = await runCliExpectFailureSpawned(["agent", "not-a-command"]);

  assert.equal(result.code, 2);
  assert.match(result.stderr, /Unknown agent subcommand: not-a-command/);
  assert.equal(result.stdout, "");
});

test("run and trace usage errors return process exit codes", async (t) => {
  await t.test("run", async () => {
    const result = await runCliExpectFailureSpawned(["run", "not-a-command"]);

    assert.equal(result.code, 2);
    assert.match(result.stderr, /Usage: pdpp run timeline/);
    assert.equal(result.stdout, "");
  });

  await t.test("trace", async () => {
    const result = await runCliExpectFailureSpawned(["trace", "not-a-command"]);

    assert.equal(result.code, 2);
    assert.match(result.stderr, /Usage: pdpp trace show/);
    assert.equal(result.stdout, "");
  });
});

test("seed succeeds and rejects unsupported connectors through the CLI process", async (t) => {
  await t.test("seed successful connector run", async () => {
    const { dbPath, cleanup } = createTempDbPath();

    try {
      await withHarness(async ({ asUrl, rsUrl }) => {
        const result = await runCliSpawned(
          ["seed", "--connector", "spotify", "--as-url", asUrl, "--rs-url", rsUrl],
          { PDPP_DB_PATH: dbPath }
        );

        assert.match(result.stdout, /Seeding 1 connector\(s\)/);
        assert.match(result.stdout, /spotify … ok/);
        assert.match(result.stdout, /records:/);
      }, dbPath, "owner_local");
    } finally {
      cleanup();
    }
  });

  await t.test("seed unsupported connector", async () => {
    const result = await runCliExpectFailureSpawned(["seed", "--connector", "not-a-connector"]);

    assert.equal(result.code, 2);
    assert.match(result.stderr, /Unknown seed connector: not-a-connector/);
    assert.equal(result.stdout, "");
  });
});

test("cli/commands/seed.ts: seedableConnectorsFromManifests intersects manifest presence with the seed connector's own SUPPORTED_SEED_CONNECTOR_KEYS export, not manifest presence alone", () => {
  const manifests = [
    { connector_id: "https://registry.pdpp.dev/connectors/acme", connector_key: "acme" },
    // connector_key present, no top-level connector_id — the shape a custom
    // manifest without a registry URL can declare.
    { connector_key: "bravo" },
    // provider_id-shaped fixtures (no connector_id/connector_key) are
    // correctly excluded — same rule northstar-hr.json exercises for real.
    { provider_id: "charlie" },
    // delta declares a real connector_key but has no fixture logic in
    // connectors/seed/index.ts — a manifest declaring connector_id/connector_key
    // is necessary but not sufficient for seedability. If
    // seedableConnectorsFromManifests fell back to manifest-presence alone
    // (the over-claim this closes), "delta" would appear here and later fail
    // at runtime with zero records emitted instead of being excluded up front.
    { connector_key: "delta" },
  ];

  assert.deepEqual(seedableConnectorsFromManifests(manifests, ["acme", "bravo"]), ["acme", "bravo"]);
});

test("cli/commands/seed.ts: seedableConnectorsFromManifests against the real fixtures/seed-manifests/ and the real seed connector export reproduces the historical [github, reddit, spotify] set", () => {
  const manifestsDir = join(__dirname, "..", "fixtures", "seed-manifests");
  const manifests = readdirSync(manifestsDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => JSON.parse(readFileSync(join(manifestsDir, file), "utf8")));

  assert.deepEqual(seedableConnectorsFromManifests(manifests, SUPPORTED_SEED_CONNECTOR_KEYS), [
    "github",
    "reddit",
    "spotify",
  ]);
});
