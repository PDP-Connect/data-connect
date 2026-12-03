// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The hosted approval page, in a real browser at three screen sizes.
 *
 * An outside app sends a person to this page to pick data sources. The owner's rule: nobody
 * presses Allow before they can see how long the access lasts, and nothing pinned to the screen
 * covers a sentence about the terms. The scene check `approval-order-picker-large` found the
 * pinned decision bar over the "keep" sentence on this page; this test is that finding as an
 * assertion, at a phone, a phone in landscape and a desktop.
 *
 * It renders the real page (the real renderer and the real stylesheet, 34 data sources) and
 * drives it as a person would: tick a source, choose a length, scroll. Needs Chromium, as the
 * browser test beside it does (`patchright install chromium`).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test, { after, before } from "node:test";
import { approvalDurationChoiceLabels, approvalDurationChoiceSummary, approvalPickerNeedsSource, approvalSummaryWords } from "@pdpp/display";

import { canonicalConnectorKey } from "../server/connector-key.ts";
import { encodeHostedMcpSelection, encodeHostedMcpStreamSelection, hostedMcpSourceKey } from "../server/hosted-mcp-selection.ts";
import {
  HOSTED_UI_CSS,
  escapeHtml,
  renderActionRow,
  renderHostedDocument,
  renderKeyValueList,
  renderPageIntro,
  renderResultState,
  renderSurface,
} from "../server/hosted-ui.ts";
import {
  type ConsentPickerBinding,
  type ConsentPickerCapabilities,
  type ConsentUiRenderer,
  renderHostedMcpSourceSelection,
} from "../server/routes/as-consent-ui-helpers.ts";

const require = createRequire(import.meta.url);
const { chromium } = require("patchright") as typeof import("patchright");
type Browser = Awaited<ReturnType<typeof chromium.launch>>;
type Page = Awaited<ReturnType<Browser["newPage"]>>;

const STEAM_ID = "https://registry.pdpp.dev/connectors/steam";
const SOURCES = 34;

const ui: ConsentUiRenderer = {
  escapeHtml,
  renderActionRow,
  renderHostedDocument,
  renderKeyValueList,
  renderPageIntro,
  renderResultState: (options) => renderResultState({ title: options.title, body: options.body }),
  renderSurface,
};

interface Binding extends ConsentPickerBinding {
  _display: string;
  connectorInstanceId: string;
}
const bindings: Binding[] = Array.from({ length: SOURCES }, (_, index) => ({
  _display: `Library ${index + 1}`,
  connectorInstanceId: `cin_steam_${index + 1}`,
}));

const caps: ConsentPickerCapabilities = {
  canonicalConnectorKey,
  encodeHostedMcpSelection,
  encodeHostedMcpStreamSelection,
  getConnectorManifest: async () => ({
    display_name: "Steam",
    source_declaration: { source: { id: STEAM_ID, kind: "connector" } },
    streams: [
      { description: "Your owned games", name: "owned_games" },
      { description: "Your recently played games", name: "recent_games" },
    ],
  }),
  hostedMcpSourceKey,
  isInternalConnectorId: () => false,
  listActiveBindingsForGrant: async () => bindings,
  listRegisteredConnectorIds: async () => [STEAM_ID],
  listStreamsWithRecords: async () => ["owned_games", "recent_games"],
  projectBindingForWire: (binding) => ({
    connection_id: binding.connectorInstanceId ?? null,
    display_name: (binding as Binding)._display,
  }),
};

const QUERY = {
  client_id: "client_demo",
  code_challenge: "a".repeat(43),
  code_challenge_method: "S256",
  redirect_uri: "https://client.example/callback",
  response_type: "code",
  scope: "mcp",
  state: "viewport-test",
};

const SIZES = [
  { height: 844, name: "phone", width: 390 },
  { height: 420, name: "phone on its side", width: 390 },
  { height: 900, name: "desktop", width: 1440 },
] as const;

/** The most the pinned decision bar, and everything inside it, may take of the screen. */
const PINNED_MAX_HEIGHT = 132;

let browser: Browser;
let html = "";
before(async () => {
  const page = await renderHostedMcpSourceSelection("owner_local", QUERY, "csrf-token", "DataConnect", caps, ui, {
    registeredRedirectUris: [QUERY.redirect_uri],
  });
  // The server serves the stylesheet from a path; the test puts the same sheet in the page.
  html = page.replace(/<link rel="stylesheet"[^>]*>/u, `<style>${HOSTED_UI_CSS}</style>`);
  browser = await chromium.launch();
});
after(() => browser.close());

async function open(size: (typeof SIZES)[number]): Promise<Page> {
  const page = await browser.newPage({ viewport: { height: size.height, width: size.width } });
  await page.setContent(html);
  return page;
}

interface Facts {
  /** Terms sentences that something pinned covers, or that sit outside the screen, after being scrolled to. */
  covered: string[];
  /** For each scroll position where Allow can be pressed: whether the length is in view, and where. */
  noLength: string[];
  pinnedHeight: number;
  pinnedOverflow: boolean;
  /** At the top of the page, the length heading and the keep sentence, if the owner cannot see them. */
  hiddenAtTop: string[];
}

const measureInPage = readFileSync(new URL("./helpers/hosted-picker-measure.browser.js", import.meta.url), "utf8")
  .split("\n")
  .filter((line) => !line.startsWith("//"))
  .join("\n");

async function measure(page: Page, options: { reach: boolean; top: boolean }): Promise<Facts> {
  return (await page.evaluate(`(${measureInPage})(${JSON.stringify(options)})`)) as Facts;
}

async function tickASource(page: Page) {
  await page.locator("[data-hosted-mcp-source-checkbox]").first().check();
}

for (const size of SIZES) {
  test(`the hosted picker at ${size.width}x${size.height} (${size.name}): nothing pinned covers a terms sentence`, async () => {
    const page = await open(size);
    try {
      const facts = await measure(page, { reach: false, top: size.height >= 800 });
      assert.deepEqual(facts.covered, [], "scrolled to, these terms sentences are covered or off screen");
      assert.deepEqual(facts.hiddenAtTop, [], "the first screen hides these terms sentences");
    } finally {
      await page.close();
    }
  });

  test(`the hosted picker at ${size.width}x${size.height} (${size.name}): the length is in view whenever Allow is in reach`, async () => {
    const choices = Object.keys(approvalDurationChoiceLabels);
    const page = await open(size);
    try {
      await tickASource(page);
      for (const choice of choices) {
        await page.locator(`input[name="grant_duration"][value="${choice}"]`).check();
        const facts = await measure(page, { reach: true, top: false });
        assert.deepEqual(facts.noLength, [], `choice ${choice}`);
        assert.ok(facts.pinnedHeight <= PINNED_MAX_HEIGHT, `the pinned bar is ${facts.pinnedHeight}px, over ${PINNED_MAX_HEIGHT}px`);
        assert.equal(facts.pinnedOverflow, false, "something inside the pinned bar overflows it");
      }
    } finally {
      await page.close();
    }
  });
}

test("the bar's summary says how many data sources and how long, in the words of the length list", async () => {
  const page = await open(SIZES[0]);
  try {
    const summary = page.locator("[data-approval-summary]");
    assert.equal((await summary.textContent())?.trim(), approvalPickerNeedsSource);
    const sources = page.locator("[data-hosted-mcp-source-checkbox]");
    await sources.nth(0).check();
    for (const [choice, words] of Object.entries(approvalDurationChoiceSummary)) {
      await page.locator(`input[name="grant_duration"][value="${choice}"]`).check();
      assert.equal(
        (await summary.textContent())?.trim(),
        `1 ${approvalSummaryWords.source.one}${approvalSummaryWords.separator}${words}`,
        `choice ${choice}`
      );
    }
    await sources.nth(1).check();
    assert.equal((await summary.textContent())?.trim(), `2 ${approvalSummaryWords.source.other}${approvalSummaryWords.separator}${approvalDurationChoiceSummary.never}`);
    await sources.nth(0).uncheck();
    await sources.nth(1).uncheck();
    assert.equal((await summary.textContent())?.trim(), approvalPickerNeedsSource);
  } finally {
    await page.close();
  }
});
