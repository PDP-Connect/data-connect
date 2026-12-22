// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { buildCimdRegisteredClient } from "../server/cimd.ts";
import { escapeHtml } from "../server/hosted-ui.ts";
import {
  buildConsentClientDisplay,
  renderSingleConsentIdentity,
  type ConsentUiRenderer,
} from "../server/routes/as-consent-ui-helpers.ts";

const ui = { escapeHtml } as ConsentUiRenderer;
const policy_uri = "https://app.example/privacy?lang=en&notice=1";
const tos_uri = "https://app.example/terms";

function render(client_display: { policy_uri?: string | null; tos_uri?: string | null }, fromMetadata = false) {
  return renderSingleConsentIdentity(buildConsentClientDisplay({
    client_id: fromMetadata ? "https://app.example/metadata" : "fixture-app",
    client_display: { name: "Example & App", ...client_display },
    registration_mode: fromMetadata ? "client_id_metadata_document" : "pre_registered",
  }, ui), ui, "");
}

test("approval identity shows both, one or no app-authored policy links", () => {
  const both = render({ policy_uri, tos_uri });
  assert.match(both, /data-approval-identity[^>]*>[\s\S]*data-authorship="client" aria-label="What the app says"/u);
  assert.match(both, /href="https:\/\/app\.example\/privacy\?lang=en&amp;notice=1" target="_blank" rel="noopener noreferrer nofollow" data-approval-app-link="policy"><bdi>Privacy policy/u);
  assert.match(both, /data-approval-app-link="terms"><bdi>Terms/u);
  assert.equal(render({ tos_uri }).match(/data-approval-app-link=/gu)?.length, 1);
  assert.doesNotMatch(render({}), /data-approval-client-policy-links/u);
});

test("approval shows no link with an unsupported scheme", () => {
  for (const bad of ["javascript:void(0)", "data:text/plain,example", "http://app.example/privacy"]) {
    assert.doesNotMatch(render({ policy_uri: bad, tos_uri: bad }), /data-approval-app-link/u);
  }
});

test("policy and terms from a synthetic CIMD client are visible", () => {
  const client = buildCimdRegisteredClient("https://app.example/metadata", {
    client_id: "https://app.example/metadata",
    client_name: "Example app",
    redirect_uris: ["https://app.example/callback"],
    policy_uri,
    tos_uri,
  });
  assert.equal(client.metadata.policy_uri, policy_uri);
  assert.equal(client.metadata.tos_uri, tos_uri);
  const html = render({
    policy_uri: String(client.metadata.policy_uri),
    tos_uri: String(client.metadata.tos_uri),
  }, true);
  assert.match(html, /data-approval-app-link="policy"[\s\S]*data-approval-app-link="terms"/u);
});
