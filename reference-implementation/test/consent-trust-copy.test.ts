// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as registry from "../server/client-trust-registry.ts";

import type { ConsentUiRenderer } from "../server/routes/as-consent-ui-helpers.ts";
const config = registry.resolveOperatorTrustConfig({ trustedClients: [{ client_id: "registered-app" }] });
mock.module("../server/client-trust-registry.ts", { namedExports: { ...registry,
  resolveClientTrust: (client: Parameters<typeof registry.resolveClientTrust>[0]) => registry.resolveClientTrust(client, config),
} });
const { escapeHtml, renderKeyValueList } = await import("../server/hosted-ui.ts");
const { renderPendingGrantConsentHtml, renderHostedMcpSourceSelection } = await import("../server/routes/as-consent-ui-helpers.ts");
const ui: ConsentUiRenderer = {
  escapeHtml, renderKeyValueList,
  renderActionRow: () => "", renderHostedDocument: ({ body }) => body,
  renderPageIntro: ({ title }) => `<h1>${escapeHtml(title)}</h1>`,
  renderResultState: ({ title }) => title, renderSurface: ({ children }) => children,
};
for (const [client, label] of [
  [{ client_id: "registered-app", registration_mode: "pre_registered", client_display: { name: "Registered app" } }, "Verified by this server"],
  [{ client_id: "https://example.com/client.json", registration_mode: "client_id_metadata_document", client_display: { name: "Example" } }, "Verified domain"],
] as const) {
  test(`approval screens say ${label}`, async () => {
    const pending = { request: { client, selection: { streams: [{ name: "records" }] }, source_binding: { id: "example", kind: "connector" } } };
    const single = renderPendingGrantConsentHtml(pending as never, "request", null, "csrf", "DataConnect", ui);
    const picker = await renderHostedMcpSourceSelection("owner", {}, "csrf", "DataConnect", {
      listRegisteredConnectorIds: async () => [], listActiveBindingsForGrant: async () => [],
    } as never, ui, { client });
    for (const html of [single, picker]) assert.ok(html.includes(label), html);
  });
}
