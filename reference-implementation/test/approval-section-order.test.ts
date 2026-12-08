// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { renderHostedMcpDecisionReview, type ConsentUiRenderer } from "../server/routes/as-consent-ui-helpers.ts";
import { APPROVAL_SECTION_ORDER, approvalCopies, approvalLabels } from "../vendor/display/src/identity/approval-words.ts";

const escapeHtml = (input: unknown): string => String(input ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const ui: ConsentUiRenderer = {
  escapeHtml,
  renderActionRow: actions => actions.map(({ label }) => `<button>${escapeHtml(label)}</button>`).join(""),
  renderHostedDocument: ({ body }) => body,
  renderKeyValueList: () => "",
  renderPageIntro: ({ title }) => `<h1>${escapeHtml(title)}</h1>`,
  renderResultState: ({ body }) => body,
  renderSurface: ({ children }) => children,
};

test("hosted review of a shipped manifest shows the shared section order before decision buttons", async () => {
  const manifest: { display_name?: string; streams: { name: string }[] } = JSON.parse(await readFile(
    new URL("./fixtures/shipped-manifests/connectors/gmail/manifest.json", import.meta.url), "utf8",
  ));
  const app = "Example App";
  const html = renderHostedMcpDecisionReview({
    client: { displayName: app, titleName: app, selfDescribedName: null, domainLabel: null, verifiedDomain: null,
      isUnverified: true, monogram: "EA", clientFacts: [], protocolFacts: [], policyLinks: [] },
    duration: "Until you remove it",
    keep: approvalCopies(app),
    sources: [{ name: manifest.display_name ?? "Gmail", streams: manifest.streams.slice(0, 1).map(({ name }) => ({ name })) }],
    hidden: [],
    returnTo: "https://app.example",
  }, "Example", ui);
  const headings = Array.from(html.matchAll(/<h2[^>]*>([^<]+)<\/h2>/g), ([, heading]) => heading);
  assert.deepEqual(headings, APPROVAL_SECTION_ORDER.map(section => approvalLabels[section]));
  assert.ok(html.indexOf(approvalLabels.read) < html.indexOf(`>${approvalLabels.allow}</button>`));
});
