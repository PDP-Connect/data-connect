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
import {
  approvalDurationChoiceLabels,
  approvalDurationChoiceLength,
  approvalEnd,
  approvalEndSentence,
  approvalPickerNeedsSource,
  approvalSummaryWords,
} from "@pdpp/display";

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
    client: { client_display: { name: "Scene Assistant" }, client_id: "client_demo", registration_mode: "pre_registered_public" },
    registeredRedirectUris: [QUERY.redirect_uri],
  });
  // The server serves the stylesheet from a path; the test puts the same sheet in the page.
  html = page.replace(/<link rel="stylesheet"[^>]*>/u, `<style>${HOSTED_UI_CSS}</style>`);
  browser = await chromium.launch();
});
after(() => browser.close());

/** The moment the page believes it is, and the person's time zone, so a date in the bar can be checked. */
const NOW = Date.parse("2026-12-03T12:00:00Z");

async function open(size: (typeof SIZES)[number], options: { now?: number; timeZone?: string; unreadableZone?: boolean } = {}): Promise<Page> {
  const context = await browser.newContext({
    timezoneId: options.timeZone ?? "UTC",
    viewport: { height: size.height, width: size.width },
  });
  const page = await context.newPage();
  await page.clock.setFixedTime(options.now ?? NOW);
  await page.route("https://picker.test/**", (route) => route.fulfill({ body: html, contentType: "text/html" }));
  await page.goto("https://picker.test/oauth/authorize/mcp-package");
  return page;
}

async function close(page: Page) {
  await page.context().close();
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
      await close(page);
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
      await close(page);
    }
  });
}

const CLOCKS = [
  { name: "UTC", now: NOW, timeZone: "UTC" },
  { name: "a person ahead of UTC, late in the UTC day", now: Date.parse("2026-12-03T23:30:00Z"), timeZone: "Pacific/Auckland" },
  { name: "a person behind UTC, early in the UTC day", now: Date.parse("2026-12-03T01:00:00Z"), timeZone: "America/Chicago" },
];
const TTL_MS = { "24h": 24 * 60 * 60 * 1000, "90d": 90 * 24 * 60 * 60 * 1000, "1y": 365 * 24 * 60 * 60 * 1000, never: null } as const;

for (const clock of CLOCKS) {
  test(`the bar and the sentence under the lengths say when access ends, in the person's time (${clock.name})`, async () => {
    const page = await open(SIZES[0], clock);
    try {
      const summary = page.locator("[data-approval-summary]");
      const sentence = page.locator("[data-hosted-approval-duration]");
      assert.equal((await summary.textContent())?.trim(), approvalPickerNeedsSource);
      const sources = page.locator("[data-hosted-mcp-source-checkbox]");
      await sources.nth(0).check();
      for (const [choice, ttl] of Object.entries(TTL_MS)) {
        await page.locator(`input[name="grant_duration"][value="${choice}"]`).check();
        const end = ttl === null ? null : clock.now + ttl;
        const person = { now: clock.now, timeZone: clock.timeZone };
        assert.equal(
          (await summary.textContent())?.trim(),
          `1 ${approvalSummaryWords.source.one}${approvalSummaryWords.separator}${approvalEnd(end, person)}`,
          `bar, choice ${choice}`
        );
        assert.equal((await sentence.textContent())?.trim(), approvalEndSentence(end, person), `sentence, choice ${choice}`);
        assert.equal(await sentence.isVisible(), true);
      }
      await sources.nth(1).check();
      assert.equal(
        (await summary.textContent())?.trim(),
        `2 ${approvalSummaryWords.source.other}${approvalSummaryWords.separator}until you remove it`
      );
      await sources.nth(0).uncheck();
      await sources.nth(1).uncheck();
      assert.equal((await summary.textContent())?.trim(), approvalPickerNeedsSource);
    } finally {
      await close(page);
    }
  });
}

test("each case says what it should: a fixed end, no end, under two days, and the person's own day", async () => {
  const page = await open(SIZES[0], { now: Date.parse("2026-12-03T23:30:00Z"), timeZone: "Pacific/Auckland" });
  try {
    await page.locator("[data-hosted-mcp-source-checkbox]").first().check();
    const summary = page.locator("[data-approval-summary]");
    const say = async (choice: string) => {
      await page.locator(`input[name="grant_duration"][value="${choice}"]`).check();
      return ((await summary.textContent()) ?? "").split(approvalSummaryWords.separator)[1];
    };
    // 12:30 on 4 Dec in Auckland: one day ahead of the UTC date, so the date and time are the person's.
    assert.equal(await say("24h"), "until 5 Dec, 12:30");
    assert.equal(await say("90d"), "until 4 Mar 2027");
    assert.equal(await say("never"), "until you remove it");
  } finally {
    await close(page);
  }
});

test("with scripting off, Allow can still be pressed and the bar says the length of the chosen choice", async () => {
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { height: 844, width: 390 } });
  const page = await context.newPage();
  try {
    await page.setContent(html);
    const allow = page.locator('button[name="decision"][value="allow"]');
    assert.equal(await allow.isDisabled(), false, "Allow is pressable before any script runs");
    const summary = page.locator("[data-approval-summary]");
    for (const [choice, length] of Object.entries(approvalDurationChoiceLength)) {
      await page.locator(`input[name="grant_duration"][value="${choice}"]`).check();
      assert.match((await summary.innerText()).replace(/\s+/gu, " "), new RegExp(`Access lasts ${length}\\.$`, "u"), choice);
    }
  } finally {
    await context.close();
  }
});

test("the phrase the page's script uses is the shared function's source, with no build helper in it", () => {
  for (const shared of [approvalEnd, approvalEndSentence]) {
    assert.equal(shared.toString().includes("__name"), false);
  }
});
