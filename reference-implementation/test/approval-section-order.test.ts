// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { renderHostedMcpDecisionReview, type ConsentUiRenderer } from "../server/routes/as-consent-ui-helpers.ts";
import { APPROVAL_FOOT_ORDER, APPROVAL_SECTION_ORDER, approvalCopies, approvalLabels } from "../vendor/display/src/identity/approval-words.ts";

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

/** The parts of a server-drawn page's foot in page order, named as `APPROVAL_FOOT_ORDER` names them. */
function footParts(html: string): string[] {
  const marks = [...html.matchAll(/data-approval-foot="(\w+)"/g)].map(match => ({ at: match.index ?? 0, part: match[1] ?? "" }));
  const lastMark = Math.max(...marks.map(mark => mark.at));
  const actions = html.indexOf("<button", lastMark);
  return [...marks, ...(actions >= 0 ? [{ at: actions, part: "actions" }] : [])].sort((a, b) => a.at - b.at).map(mark => mark.part);
}

test("every server-drawn approval page ends in the one foot order", async () => {
  const { renderPendingGrantConsentHtml } = await import("../server/routes/as-consent-ui-helpers.ts");
  const cards = [{ index: 0, resolvedStreams: [{ name: "saved_tracks" }], source: { id: "source-a", kind: "connector" } }];
  const request = { client: { client_id: "example-client", client_display: { name: "Example App" } }, selection: {} };
  const batchRequest = renderPendingGrantConsentHtml({ batch: true, cards, request } as never, "request-uri", null, "csrf", "Example", ui, ["Source A"]);
  const decision = renderHostedMcpDecisionReview({
    client: { displayName: "Example App", titleName: "Example App", selfDescribedName: null, domainLabel: null, verifiedDomain: null,
      isUnverified: true, monogram: "EA", clientFacts: [], protocolFacts: [], policyLinks: [] },
    duration: "Until you remove it",
    keep: approvalCopies("Example App"),
    sources: [{ name: "Gmail", streams: [{ name: "messages" }] }],
    hidden: [],
    returnTo: "https://app.example",
  }, "Example", ui);
  for (const [page, html] of [["the request page", batchRequest], ["the decision page", decision]] as const) {
    assert.deepEqual(footParts(html), [...APPROVAL_FOOT_ORDER], page);
  }
});
