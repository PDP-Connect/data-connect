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
    // Only the app whose address DataConnect verified is named in the headline; the other says "An app".
    assert.ok(html.includes(base === domainClient ? `<h1><bdi>${shortened}</bdi> wants to read` : "<h1>An app wants to read"));
    assert.match(html, /<p data-approval-claim><bdi>/);
    assert.match(html, new RegExp(`<bdi data-approval-claimed-name>${shortened}</bdi>(?: · verified at example.com|\\.)</bdi></p>`));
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
        assert.match(html, /· verified at example\.com/);
      } else {
        assert.equal(html.split(unverifiedAppWarning).length, 2);
        assert.doesNotMatch(html, /data-approval-address><bdi>[^<]*not verified/i);
        const identity = single.match(/<section class="hosted-ui-surface hosted-ui-consent-identity">[\s\S]*?<\/section>/)?.[0];
        assert.ok(identity, "the approval contains an app identity section");
        assert.match(identity, /After you approve, you go back to client\.example\./);
        assert.equal(identity.split(unverifiedAppWarning).length - 1, 1, "the identity keeps exactly one verification warning beside the return host");
      }
      assert.doesNotMatch(html, /set up on this server/);
    }
  });
}

test("a metadata-document app without its own name keeps the missing-name notice when an operator name is not displayed", () => {
  const client = { client_id: "https://example.com/client.json", registration_mode: "client_id_metadata_document" };
  const config = resolveOperatorTrustConfig({ trustedClients: [{ client_id: client.client_id, client_name: "Operator-approved name" }] });
  const display = buildConsentClientDisplay(client, ui, config);
  assert.notEqual(display.displayName, "Operator-approved name");
  assert.equal(display.nameNotice, "This app did not provide a name.");
});

test("operator approval does not verify a client's displayed domain", () => {
  const registered = { ...operatorClient, client_id: "https://operator.example/client" };
  const config = resolveOperatorTrustConfig({ trustedClients: [{ client_id: registered.client_id }] });
  const client = buildConsentClientDisplay(registered, ui, config);
  assert.equal(client.domainLabel, "operator.example");
  assert.equal(client.verifiedDomain, null);
  const html = renderSingleConsentIdentity(client, ui, "");
  assert.match(html, /set up on this server/);
  assert.doesNotMatch(html, /· verified at example\.com/);
});

test("a client ID URL does not stand in for an unknown callback", () => {
  const client = { ...operatorClient, client_id: "https://unverified.example/client" };
  const pending = { request: { client, selection: { streams: [{ name: "records" }] }, source_binding: { id: "example", kind: "connector" } } };
  const html = renderPendingGrantConsentHtml(pending as never, "request", null, "csrf", "DataConnect", ui);
  assert.match(html, /data-approval-address><bdi>No address given\.<\/bdi>/);
  assert.doesNotMatch(html, /verified at|set up on this server|unverified\.example/);
});


test("a return place that cannot be read: the identity says DataConnect can’t tell, and the text as sent is only under Technical details", () => {
  const client = { ...operatorClient, client_id: "https://unverified.example/client" };
  const raw = "exa mple.com";
  const pending = { request: { client, selection: { streams: [{ name: "records" }] }, source_binding: { id: "example", kind: "connector" } }, returnHost: raw };
  const html = renderPendingGrantConsentHtml(pending as never, "request", null, "csrf", "DataConnect", ui, undefined, true);
  const identity = html.slice(html.indexOf("hosted-ui-consent-identity"), html.indexOf("</section>", html.indexOf("hosted-ui-consent-identity")));
  assert.match(identity, /data-approval-address><bdi>DataConnect can’t tell where you go after you approve\.<\/bdi>/);
  assert.ok(!identity.includes(raw), "the text as sent is not in the Who is asking lines");
  assert.doesNotMatch(identity, /No address given/, "an unreadable place is not told as no place");
  const technical = html.slice(html.indexOf("Technical details"));
  assert.match(technical, /<dt>Return host as sent<\/dt><dd>exa mple\.com<\/dd>/, "under Technical details, as plain text");
  assert.equal(html.split(raw).length - 1, 1, "and nowhere else");
  assert.doesNotMatch(html, /href="[^"]*exa mple/, "never a link");
});

test("the hosted approval names the selected return host, including loopback, and distinguishes server setup", async () => {
  const caps = { listRegisteredConnectorIds: async () => [], listActiveBindingsForGrant: async () => [] } as never;
  const redirects = ["https://unused.example/callback", "https://chosen.example/callback", "http://127.0.0.1:9000/callback"];
  const render = (redirect_uri: string, client: typeof operatorClient | typeof domainClient) =>
    renderHostedMcpSourceSelection("owner", { redirect_uri }, "csrf", "DataConnect", caps, ui, { client, registeredRedirectUris: redirects });
  const publicHtml = await render(redirects[1]!, operatorClient);
  assert.match(publicHtml, /Says it is <bdi data-approval-claimed-name>Self-reported name<\/bdi>\./);
  assert.match(publicHtml, /After you approve, you go back to chosen\.example\./);
  assert.doesNotMatch(publicHtml, /unused\.example/);
  const local = await render(redirects[2]!, operatorClient);
  assert.match(local, /After you approve, you come back to this computer\./);
  assert.match(local, /Approve only if you started this yourself a moment ago\./);
  const localDocument = { ...domainClient, set_up_on_server: true };
  const configured = await render(redirects[1]!, localDocument);
  assert.match(configured, /<bdi data-approval-claimed-name>Example<\/bdi> · set up on this server/);
  assert.doesNotMatch(configured, /Approve only if/);
});

test("the hosted approval keeps a return address's port whenever it is not the usual one for its scheme, and never its path", async () => {
  const caps = { listRegisteredConnectorIds: async () => [], listActiveBindingsForGrant: async () => [] } as never;
  const cases = [
    ["https://notes.example:80/private/callback?hint=secret", "notes.example:80"],
    ["http://notes.example:443/private/callback?hint=secret", "notes.example:443"],
    ["https://notes.example:443/private/callback?hint=secret", "notes.example"],
    ["http://notes.example:80/private/callback?hint=secret", "notes.example"],
    ["https://notes.example:8443/private/callback?hint=secret", "notes.example:8443"],
  ] as const;
  for (const [redirect_uri, said] of cases) {
    const html = await renderHostedMcpSourceSelection("owner", { redirect_uri }, "csrf", "DataConnect", caps, ui, {
      client: operatorClient,
      registeredRedirectUris: [redirect_uri],
    });
    const shown = html.match(/After you approve, you go back to ([^<]*)\./u)?.[1];
    assert.equal(shown, said, redirect_uri);
    assert.doesNotMatch(html.replace(/value="[^"]*"/gu, ""), /private\/callback|hint=secret/u, "the path and query stay off the page");
  }
});
