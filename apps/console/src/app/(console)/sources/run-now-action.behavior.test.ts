// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `runConnectorNowAction` maps a `connector_not_installed` refusal to its own
 * result, keyed on the reference's error code (never its prose), so the UI can
 * offer "Install <name>" instead of echoing the server sentence.
 */

import assert from "node:assert/strict";
import { mock, test } from "node:test";

class FakeUnreachableError extends Error {}

let nextError: Error | null = null;
let saved: { credential_kind?: string; source_binding_kind?: string } = {};

const actions = (async () => {
  mock.module("next/cache", { namedExports: { revalidatePath: () => {} } });
  mock.module(new URL("../lib/owner-token.ts", import.meta.url).href, {
    namedExports: { referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init), ReferenceServerUnreachableError: FakeUnreachableError },
  });
  mock.module(new URL("../lib/operator-runs.ts", import.meta.url).href, {
    namedExports: {
      runConnectionNow: async () => {
        if (nextError) throw nextError;
        return { run_id: "run_1", trace_id: "trace_1" };
      },
      runConnectorNow: async () => ({ run_id: "run_1", trace_id: "trace_1" }),
    },
  });
  mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, {
    namedExports: { listConnectorSummaries: async () => ({ data: [saved] }) },
  });
  return await import("./actions.ts");
})();

function rejection(message: string, code: string | null, connectorId: string | null = null): Error {
  return Object.assign(new Error(message), { code, connectorId, status: 409 });
}

test("a connector_not_installed refusal becomes a typed result with the install key", async () => {
  const { runConnectorNowAction } = await actions;
  nextError = rejection(
    "No runnable connector implementation is available for chase: no verified install is active, and its manifest is not a reference fixture",
    "connector_not_installed",
    "chase"
  );
  assert.deepEqual(await runConnectorNowAction("chase", "cin_chase"), {
    connector_id: "chase",
    message: "This data source isn’t installed on this server yet, so it can’t sync.",
    ok: false,
    reason: "connector_not_installed",
  });
});

test("the refusal falls back to the caller's connector id when the envelope omits connector_id", async () => {
  const { runConnectorNowAction } = await actions;
  nextError = rejection("No runnable connector implementation", "connector_not_installed");
  const result = await runConnectorNowAction("chase", "cin_chase");
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.reason, "connector_not_installed");
  assert.equal(result.ok === false && result.reason === "connector_not_installed" && result.connector_id, "chase");
});

test("other refusals keep the generic after-server error, even when the prose mentions installs", async () => {
  const { runConnectorNowAction } = await actions;
  nextError = rejection("Active connector install is invalid for chase: hash mismatch", null);
  assert.deepEqual(await runConnectorNowAction("chase", "cin_chase"), {
    message: "Active connector install is invalid for chase: hash mismatch",
    ok: false,
    phase: "after_server",
    reached_server: true,
    reason: "error",
  });
});

test("a managed install verification failure returns a repair action for that connector", async () => {
  const { runConnectorNowAction } = await actions;
  nextError = rejection("Active connector install is invalid for chase: hash mismatch", "connector_install_invalid");
  const result = await runConnectorNowAction("chase", "cin_chase");
  assert.equal(!result.ok && result.reason, "connector_install_invalid");
  assert.equal(!result.ok && "connector_id" in result && result.connector_id, "chase");
});

test("a developer-local verification failure does not offer catalog reinstall", async () => {
  const { runConnectorNowAction } = await actions;
  nextError = rejection("Active developer-local connector source is invalid for chase: hash mismatch", "connector_install_invalid");
  const result = await runConnectorNowAction("chase", "cin_chase");
  assert.equal(!result.ok && result.reason, "error");
});

test("a refused saved key is said in the page's own words", async () => {
  const { runConnectorNowAction } = await actions;
  saved = { credential_kind: "api_key" };
  for (const code of ["credential_not_found", "credential_rejected", "credential_revoked"]) {
    nextError = rejection("The static-secret credential for connection 'cin_github' was rejected by the provider", code);
    // biome-ignore lint/performance/noAwaitInLoops: one press after another
    assert.deepEqual(await runConnectorNowAction("github", "cin_github"), {
      message: "DataConnect can’t sync until you enter the key again.",
      ok: false,
      reason: "saved_key",
    });
  }
});

test("a refused start never shows a connection's internal id", async () => {
  const { runConnectorNowAction } = await actions;
  nextError = rejection("Connection 'cin_Ab-9_x' cannot be written now.", "some_refusal");
  const result = await runConnectorNowAction("github", "cin_Ab-9_x");
  assert.equal(!result.ok && result.message, "Connection this data source cannot be written now.");
});

test("a refused saved sign-in is not called a key", async () => {
  const { runConnectorNowAction } = await actions;
  nextError = rejection("refused", "credential_rejected");
  for (const [source, words] of [
    [{ credential_kind: "username_password" }, "DataConnect can’t sync until you enter your sign-in details again."],
    [{ source_binding_kind: "provider_auth_account" }, "DataConnect can’t sync until you sign in again."],
  ] as const) {
    saved = source;
    // biome-ignore lint/performance/noAwaitInLoops: one press after another
    assert.deepEqual(await runConnectorNowAction("github", "cin_github"), { message: words, ok: false, reason: "saved_key" });
  }
});
