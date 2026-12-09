// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { unverifiedAppWarning } from "@pdpp/display";
import { resolveOperatorTrustConfig } from "../server/client-trust-registry.ts";
import { escapeHtml, renderKeyValueList } from "../server/hosted-ui.ts";
import { buildConsentClientDisplay, renderPendingGrantConsentHtml, renderHostedMcpSourceSelection, renderSingleConsentIdentity, type ConsentUiRenderer } from "../server/routes/as-consent-ui-helpers.ts";
const ui: ConsentUiRenderer = {
  escapeHtml, renderKeyValueList,
  renderActionRow: () => "", renderHostedDocument: ({ body }) => body,
  renderPageIntro: ({ title }) => `<h1>${escapeHtml(title)}</h1>`,
  renderResultState: ({ title }) => title, renderSurface: ({ children }) => children,
};
const operatorClient = { client_id: "registered-app", registration_mode: "pre_registered", client_display: { name: "Self-reported name" } };
const domainClient = { client_id: "https://example.com/client.json", registration_mode: "client_id_metadata_document", client_display: { name: "Example" } };

test("server approval headings and identity shorten a 500-character app name", () => {
  const name = "W".repeat(500);
  const shortened = `${"W".repeat(59)}…`;
  for (const base of [operatorClient, domainClient]) {
    const client = { ...base, client_display: { name } };
    const pending = { request: { client, selection: { streams: [{ name: "records" }] }, source_binding: { id: "example", kind: "connector" } } };
    const html = renderPendingGrantConsentHtml(pending as never, "request", null, "csrf", "DataConnect", ui);
    assert.ok(html.includes(`<h1><bdi>${shortened}</bdi> wants to read`));
    assert.ok(html.includes(`<p><bdi>${shortened}</bdi></p>`));
    assert.ok(!html.includes("W".repeat(60)));
  }
});

test("an explicit operator trust list vouches for the matching client's display", () => {
  const config = resolveOperatorTrustConfig({ trustedClients: [{ client_id: "registered-app", client_name: "Operator-approved name" }] });
  const vouched = buildConsentClientDisplay(operatorClient, ui, config);
  assert.equal(vouched.isUnverified, false);
  assert.equal(vouched.verifiedDomain, null);
  assert.equal(vouched.displayName, "Operator-approved name");
  const domain = buildConsentClientDisplay(domainClient, ui, config);
  assert.equal(domain.isUnverified, false);
  assert.equal(domain.verifiedDomain, "example.com");
  const unconfigured = buildConsentClientDisplay(operatorClient, ui);
  assert.equal(unconfigured.isUnverified, true);
  assert.equal(unconfigured.displayName, "Self-reported name");
});

for (const [client, verified] of [[domainClient, true], [operatorClient, false]] as const) {
  test(`production approval screens render ${verified ? "the verified domain" : "one unverified app warning"}`, async () => {
    const pending = { returnHost: "client.example", request: { client, selection: { streams: [{ name: "records" }] }, source_binding: { id: "example", kind: "connector" } } };
    const single = renderPendingGrantConsentHtml(pending as never, "request", null, "csrf", "DataConnect", ui);
    const picker = await renderHostedMcpSourceSelection("owner", {}, "csrf", "DataConnect", {
      listRegisteredConnectorIds: async () => [], listActiveBindingsForGrant: async () => [],
    } as never, ui, { client });
    for (const html of [single, picker]) {
      if (verified) {
        assert.match(html, /Verified(<\/span>)? at /);
      } else {
        assert.equal(html.split(unverifiedAppWarning).length, 2);
        assert.doesNotMatch(html, /class="hosted-ui-client-trust"><bdi>[^<]*not verified/i);
        const identity = single.match(/<section class="hosted-ui-surface hosted-ui-consent-identity">[\s\S]*?<\/section>/)?.[0];
        assert.ok(identity, "the approval contains an app identity section");
        assert.match(identity, /Says it is [^<]*\. After you approve, you go back to client\.example\./);
        assert.equal(identity.split(unverifiedAppWarning).length - 1, 1, "the identity keeps exactly one verification warning beside the return host");
      }
      assert.doesNotMatch(html, /Set up on this server/);
    }
  });
}

test("a return to this computer says where the browser goes, not where the app runs", () => {
  const html = renderPendingGrantConsentHtml({ returnHost: "127.0.0.1:17912", request: { client: operatorClient, selection: { streams: [{ name: "records" }] }, source_binding: { id: "example", kind: "connector" } } } as never, "request", null, "csrf", "DataConnect", ui);
  assert.match(html, /After you approve, you come back to this computer\./);
  assert.doesNotMatch(html, /runs on this computer/);
});

test("a metadata-document app without its own name keeps the missing-name notice when an operator name is not displayed", () => {
  const client = { client_id: "https://example.com/client.json", registration_mode: "client_id_metadata_document" };
  const config = resolveOperatorTrustConfig({ trustedClients: [{ client_id: client.client_id, client_name: "Operator-approved name" }] });
  const display = buildConsentClientDisplay(client, ui, config);
  assert.notEqual(display.displayName, "Operator-approved name");
  assert.equal(display.nameNotice, "An app that gave no name.");
});

test("operator approval does not verify a client's displayed domain", () => {
  const registered = { ...operatorClient, client_id: "https://operator.example/client" };
  const config = resolveOperatorTrustConfig({ trustedClients: [{ client_id: registered.client_id }] });
  const client = buildConsentClientDisplay(registered, ui, config);
  assert.equal(client.domainLabel, "operator.example");
  assert.equal(client.verifiedDomain, null);
  const html = renderSingleConsentIdentity(client, ui, "");
  assert.match(html, /Set up on this server/);
  assert.doesNotMatch(html, /Verified at /);
});

test("a URL client that has no domain verification is not described as verified", () => {
  const client = { ...operatorClient, client_id: "https://unverified.example/client" };
  const pending = { request: { client, selection: { streams: [{ name: "records" }] }, source_binding: { id: "example", kind: "connector" } } };
  const html = renderPendingGrantConsentHtml(pending as never, "request", null, "csrf", "DataConnect", ui);
  assert.match(html, /class="hosted-ui-client-trust"><bdi>(Says it is|An app that gave no name\.)/);
  assert.doesNotMatch(html, /Verified at |Set up on this server/);
});
