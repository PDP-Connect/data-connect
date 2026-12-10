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
  // The hosted decision page carries the person's own tick beside Allow, and no third action.
  assert.match(html, /<input form="hosted-ui-final-review" type="checkbox" name="confirm_reviewed_decision" value="1" required \/> This is what I want to share\./);
  assert.deepEqual([...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(([, label]) => label), [approvalLabels.allow, approvalLabels.deny]);
  // The foot is the Allow bar the picker has: it follows the page until a script finds it fits, then stays in the window.
  const bar = /<div class="hosted-ui-consent-pair" data-approval-bar="flow">[\s\S]*?<\/div>\s*<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(bar, "the foot is one bar that starts in flow, with the script that measures it right after it");
  assert.match(bar[1] ?? "", /function approvalBarPinned\(/);
  assert.match(bar[1] ?? "", /dataset\.approvalBar = approvalBarPinned\(/);
});

test("the request page of an unreviewed batch shows the shared section order and offers no approve-all", async () => {
  const { renderPendingGrantConsentHtml } = await import("../server/routes/as-consent-ui-helpers.ts");
  const pending = {
    batch: true,
    request: { client: { client_id: "example-client", client_display: { name: "Example App" } }, selection: {} },
    cards: [{ index: 0, resolvedStreams: [{ name: "saved_tracks" }], source: { id: "source-a", kind: "connector" } }],
  } as unknown as Parameters<typeof renderPendingGrantConsentHtml>[0];
  const html = renderPendingGrantConsentHtml(pending, "request-uri", null, "csrf", "Example", ui, ["Source A"]);
  assert.doesNotMatch(html, /Allow every data source/);
  const at = [approvalLabels.identity, approvalLabels.duration, approvalLabels.after, approvalLabels.read].map(text => html.indexOf(`>${text}</h2>`));
  assert.ok(at.every(index => index >= 0), `all four sections appear: ${at}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at);
});
