// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { isClientCall } from "../server/routes/as-consent.ts";
import {
  hostedMcpPickerSummaryShown,
  renderHostedMcpDecisionReview,
  renderHostedMcpPickerReason,
  type ConsentUiRenderer,
} from "../server/routes/as-consent-ui-helpers.ts";
import { APPROVAL_SECTION_ORDER, approvalCopies, approvalDateFacts, approvalLabels, approvalPickerNeedsSource, approvalSummaryLine } from "../vendor/display/src/identity/approval-words.ts";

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

test("the confirmation page of an assistant states the date facts, who wrote the purpose, and when it must ask again", () => {
  const app = "Example App";
  const page = (over: { cannotRenew?: boolean; renewal?: string }) => renderHostedMcpDecisionReview({
    client: { displayName: app, titleName: app, selfDescribedName: null, domainLabel: null, verifiedDomain: null,
      isUnverified: true, monogram: "EA", clientFacts: [], protocolFacts: [], policyLinks: [] },
    duration: "Until you remove it",
    keep: approvalCopies(app),
    ...(over.renewal ? { renewal: over.renewal } : {}),
    sources: [{
      continuous: true,
      display: { allStreamsCount: null, sourceName: null, streamLabels: {}, timeTerms: { messages: { contentMayExceed: true, undatedPossible: true } } },
      name: "Mail",
      streams: [{ name: "messages", time_constraint: { field: "sent_at", since: "2026-01-05T00:00:00Z" } }],
    }],
    hidden: [],
    returnTo: "https://app.example",
  }, "Example", ui);
  const html = page({ renewal: "It must ask you again." });
  for (const fact of approvalDateFacts({ contentMayExceed: true, continuous: true, undatedPossible: true })) {
    assert.ok(html.includes(fact), fact);
  }
  assert.match(html, /onward, with new records as they arrive\./);
  assert.match(html, /did not say what it wants your data for\. DataConnect recorded this purpose: /);
  assert.doesNotMatch(html, /says: “|says it wants your data/);
  assert.match(html, /<p data-approval-renewal>It must ask you again\.<\/p>/);
  assert.doesNotMatch(page({}), /data-approval-renewal/);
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
  // One list on the batch page: "Choose data sources" carries the types under each
  // source card, so there is no second "What it can read" list or heading.
  const at = [approvalLabels.identity, approvalLabels.duration, approvalLabels.after].map(text => html.indexOf(`>${text}</h2>`));
  assert.ok(at.every(index => index >= 0), `all four sections appear: ${at}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.ok(html.includes(">Choose data sources</h2>"));
  assert.ok(!html.includes(`>${approvalLabels.read}</h2>`), "no second list heading");
  assert.ok(!html.includes("hosted-ui-consent-kinds"), "no second list");
  assert.equal([...html.matchAll(/data-approval-type=/g)].length, 1, "the type is named once, under its source card");
});

test("a browser form uses the form branch without consulting response preferences", () => {
  assert.equal(
    isClientCall({
      accepts: () => assert.fail("form classification must not depend on a response preference"),
      is: type => type === "application/x-www-form-urlencoded",
    }),
    false,
  );
});

test("an empty hosted batch disables Allow even after the confirmation is ticked", async () => {
  const { renderPendingGrantConsentHtml } = await import("../server/routes/as-consent-ui-helpers.ts");
  const pending = {
    batch: true,
    request: { client: { client_id: "fixture-client", client_display: { name: "Example App" } }, selection: {} },
    cards: [{ index: 0, resolvedStreams: [{ name: "saved_tracks" }], source: { id: "source-a", kind: "connector" } }],
  } as unknown as Parameters<typeof renderPendingGrantConsentHtml>[0];
  const html = renderPendingGrantConsentHtml(pending, "fixture-request", null, "csrf", "Example", ui, ["Source A"]);
  interface Control {
    checked: boolean;
    disabled: boolean;
    hidden: boolean;
    textContent: string | null;
    dispatchEvent(event: unknown): void;
  }
  const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
    JSDOM: new (html: string, options: { runScripts: "dangerously" }) => {
      window: {
        Event: new (type: string, options: { bubbles: boolean }) => unknown;
        close(): void;
        document: { querySelector(selector: string): Control | null };
      };
    };
  };
  const { window } = new JSDOM(html, { runScripts: "dangerously" });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    const get = (selector: string) => {
      const element = window.document.querySelector(selector);
      assert.ok(element, selector);
      return element;
    };
    const tick = get('[data-approval-foot="confirmation"] input');
    const source = get('input[name="approved_source_indexes"]');
    const allow = get('button[form="hosted-ui-batch-per-source-form"]');
    const reason = get('[data-approval-foot="reason"]');
    const change = (element: Control, checked: boolean) => {
      element.checked = checked;
      element.dispatchEvent(new window.Event("change", { bubbles: true }));
    };
    change(tick, true);
    assert.equal(allow.disabled, false);
    change(source, false);
    assert.equal(allow.disabled, true);
    assert.equal(reason.hidden, false);
    assert.equal(reason.textContent, approvalPickerNeedsSource);
    change(source, true);
    assert.equal(allow.disabled, false);
    assert.equal(reason.hidden, true);
  } finally {
    window.close();
  }
});

test("the hosted picker does not render a stale no-script reason", () => {
  const html = renderHostedMcpPickerReason();
  assert.ok(!html.includes(approvalPickerNeedsSource));
  // The only thing drawn without scripts is the chosen length, inside noscript.
  assert.match(html, /^<p [^>]*data-hosted-mcp-picker-reason><noscript>Access lasts (<span data-length-for="[^"]+" hidden>[^<]+<\/span>)+\.<\/noscript><\/p>$/u);
});

test("the hosted picker hides the summary for either kind of invalid date", () => {
  const pick = "choose a day";
  const range = "check the range";
  assert.equal(hostedMcpPickerSummaryShown(true, pick, pick, range), false);
  assert.equal(hostedMcpPickerSummaryShown(true, range, pick, range), false);
  assert.equal(hostedMcpPickerSummaryShown(true, "confirmation is still needed", pick, range), true);
});

test("the hosted script can use server-rendered words with the shared summary function", () => {
  const copy = { sources: "2 example sources", separator: " · ", pending: "pending", unknown: "unknown" };
  const text = runInNewContext(`(${approvalSummaryLine.toString()})(2, "Until May 1.", copy)`, { copy });
  assert.equal(text, "2 example sources · until May 1");
});
