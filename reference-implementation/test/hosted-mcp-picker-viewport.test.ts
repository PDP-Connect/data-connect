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
  approvalBarPinned,
  approvalDurationChoiceLabels,
  approvalDurationChoiceLength,
  approvalCopies,
  approvalEnd,
  approvalEndSentence,
  approvalLabels,
  approvalPickerNeedsSource,
  approvalSummaryWords,
  approvalTypeCount,
} from "@pdpp/display";

import { canonicalConnectorKey } from "../server/connector-key.ts";
import { HOSTED_UI_FONTS } from "../server/hosted-ui-fonts.ts";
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
  renderHostedMcpDecisionReview,
  renderHostedMcpSourceSelection,
  renderPendingGrantConsentHtml,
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
  listKnownEmptyStreams: async () => [],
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

/** The most the pinned decision bar, and everything inside it, may take of the screen: a third of a 390x420 window. */
const PINNED_MAX_HEIGHT = 140;

let browser: Browser;
let html = "";
before(async () => {
  const page = await renderHostedMcpSourceSelection("owner_local", QUERY, "csrf-token", "DataConnect", caps, ui, {
    client: { cannot_renew: true, client_display: { name: "Scene Assistant" }, client_id: "client_demo", registration_mode: "pre_registered_public" },
    registeredRedirectUris: [QUERY.redirect_uri],
  });
  // The server serves the stylesheet from a path; the test puts the same sheet in the page.
  html = page.replace(/<link rel="stylesheet"[^>]*>/u, `<style>${HOSTED_UI_CSS}</style>`);
  browser = await chromium.launch();
});
after(() => browser.close());

test("the phone picker remains usable before the enhancement script runs", async () => {
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { height: 844, width: 390 } });
  try {
    const page = await context.newPage();
    await page.route("https://picker.test/**", (route) => route.fulfill({ body: html, contentType: "text/html" }));
    await page.goto("https://picker.test/oauth/authorize/mcp-package");
    const row = page.locator("[data-hosted-mcp-source]").first();
    const offered = await row.locator("[data-hosted-mcp-stream-checkbox]").count();
    assert.equal(await row.locator("[data-hosted-mcp-type-count]").innerText(), approvalTypeCount(0, offered), "nothing is ticked before the script runs, and the count says so");
    const source = row.locator("[data-hosted-mcp-source-checkbox]");
    assert.equal(await source.isEnabled(), true);
    assert.equal(await source.isChecked(), false);
    assert.equal(await row.locator("[data-hosted-mcp-disclosure]").isVisible(), false);
    const disclosure = row.locator("[data-hosted-mcp-native-details]");
    assert.equal(await disclosure.isVisible(), true);
    await disclosure.click();
    await source.check();
    const stream = row.locator("[data-hosted-mcp-stream-checkbox]").first();
    await stream.check();
    assert.equal(await stream.isChecked(), true);
    assert.equal(await page.locator("[data-length-for]:visible").count(), 1, "chosen access duration is still shown");
  } finally {
    await context.close();
  }
});

/** The moment the page believes it is, and the person's time zone, so a date in the bar can be checked. */
const NOW = Date.parse("2026-12-03T12:00:00Z");

async function open(size: (typeof SIZES)[number], options: { locale?: string; now?: number; timeZone?: string; unreadableZone?: boolean } = {}): Promise<Page> {
  const context = await browser.newContext({
    locale: options.locale ?? "en-US",
    timezoneId: options.timeZone ?? "UTC",
    viewport: { height: size.height, width: size.width },
  });
  const page = await context.newPage();
  await page.clock.setFixedTime(options.now ?? NOW);
  await page.route("https://picker.test/**", (route) => route.fulfill({ body: html, contentType: "text/html" }));
  // The page's own font: another one wraps the text elsewhere, so what fits on the first screen would differ.
  for (const { bytes, url } of HOSTED_UI_FONTS) {
    await page.route(`https://picker.test${url}`, (route) => route.fulfill({ body: bytes, contentType: "font/ttf" }));
  }
  await page.goto("https://picker.test/oauth/authorize/mcp-package");
  await page.evaluate("document.fonts.ready.then(() => undefined)");
  return page;
}

async function close(page: Page) {
  await page.context().close();
}

async function settleViewport(page: Page) {
  await page.waitForTimeout(32);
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

const footLayoutInPage = readFileSync(new URL("./helpers/hosted-foot-layout.browser.js", import.meta.url), "utf8")
  .split("\n")
  .filter((line) => !line.startsWith("//"))
  .join("\n");

/** What is wrong with where the foot's parts are on screen: out of order, overlapping, or the two buttons split over two rows. */
async function footProblems(page: Page): Promise<string[]> {
  return (await page.evaluate(`(${footLayoutInPage})(${JSON.stringify({ allow: approvalLabels.allow, deny: approvalLabels.deny })})`)) as string[];
}

/** Which of the summary line, the tick and the reason the bar shows now. */
async function footPartsShown(page: Page): Promise<string[]> {
  return (await page.evaluate(`["summary", "confirmation", "reason"].filter((name) => {
    const element = document.querySelector('.hosted-ui-consent-pair [data-approval-foot="' + name + '"]');
    return Boolean(element && element.getClientRects().length > 0);
  })`)) as string[];
}

async function measure(page: Page, options: { reach: boolean; top: boolean }): Promise<Facts> {
  return (await page.evaluate(`(${measureInPage})(${JSON.stringify(options)})`)) as Facts;
}

/** Ticks a source and "This is what I want to share.", as a person does before Allow can be pressed. */
async function tickASource(page: Page) {
  await page.locator("[data-hosted-mcp-source-checkbox]").first().check();
  await page.locator('input[name="confirm_reviewed_decision"]').check();
  await barSettled(page);
}

/** Chooses a length. A changed choice unticks "This is what I want to share.", so the person ticks it again. */
async function chooseLength(page: Page, choice: string) {
  await page.locator(`input[name="grant_duration"][value="${choice}"]`).check();
  await page.locator('input[name="confirm_reviewed_decision"]').check();
  await barSettled(page);
}

/**
 * Each tick changes the bar's line, and the page re-measures the bar after it resizes. Wait, frame by frame, until
 * its pinned or flow state is the one the shared rule gives for its current height.
 */
async function barSettled(page: Page) {
  await page.waitForFunction(`(() => {
    const approvalBarPinned = ${approvalBarPinned.toString()};
    const bar = document.querySelector(".hosted-ui-consent-pair");
    return bar.dataset.approvalBar === (approvalBarPinned(bar.getBoundingClientRect().height, innerHeight) ? "pinned" : "flow");
  })()`, undefined, { polling: "raf" });
}

test("the desktop confirmation checkbox uses the same style as the source and type checkboxes", async () => {
  const page = await open(SIZES[2]);
  try {
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(`document.documentElement.dataset.theme = "${theme}"`);
      const shapes = await page.evaluate(`[
        "[data-hosted-mcp-source-checkbox]",
        "[data-hosted-mcp-stream-checkbox]",
        'input[name="confirm_reviewed_decision"]',
      ].map(selector => {
        const style = getComputedStyle(document.querySelector(selector));
        return [style.width, style.height, style.appearance, style.accentColor];
      })`) as string[][];
      assert.equal(shapes[0]?.[0], "18px", theme);
      assert.deepEqual(shapes[1], shapes[0], theme);
      assert.deepEqual(shapes[2], shapes[0], theme);
    }
  } finally {
    await close(page);
  }
});

test("an app that cannot renew: the yearly note stands only beside access longer than a year", async () => {
  const page = await open(SIZES[0]);
  try {
    const note = page.locator("[data-approval-renewal]");
    const day = page.locator("input.hosted-ui-end-date");
    assert.equal(await note.isVisible(), false, "90 days");
    await page.locator(".hosted-ui-custom-length input[type=radio]").check({ force: true });
    await day.fill("2027-03-26");
    assert.equal(await note.isVisible(), false, "a day within the year");
    await day.fill("2028-03-26");
    assert.equal(await note.isVisible(), true, "a day after the year");
    await page.locator('input[data-grant-expiry="never"][data-access-mode="continuous"]').check({ force: true });
    assert.equal(await note.isVisible(), true, "no end");
  } finally {
    await close(page);
  }
});

test("the yearly note counts the picked day in the person's own time zone", async () => {
  for (const { now, timeZone, year, beyond } of [
    { beyond: "2027-12-25", now: "2026-12-26T00:30:00Z", timeZone: "America/Chicago", year: "2027-12-24" },
    { beyond: "2027-12-26", now: "2026-12-25T20:00:00Z", timeZone: "Asia/Tokyo", year: "2027-12-25" },
  ]) {
    const page = await open(SIZES[0], { now: Date.parse(now), timeZone });
    try {
      const note = page.locator("[data-approval-renewal]");
      await page.locator(".hosted-ui-custom-length input[type=radio]").check({ force: true });
      for (const [picked, shown] of [[year, false], [beyond, true]] as const) {
        await page.locator("input.hosted-ui-end-date").fill(picked);
        assert.equal(await note.isVisible(), shown, `${timeZone}, ${picked}`);
      }
    } finally {
      await close(page);
    }
  }
});

for (const size of SIZES.filter(({ height }) => height >= 800)) {
  test(`the hosted picker at ${size.width}x${size.height} (${size.name}): with a date field, the first screen still shows all of the keep sentence`, async () => {
    const page = await open(size);
    try {
      await tickASource(page);
      await chooseLength(page, "custom");
      const room = await page.evaluate(`(() => {
        for (const scroller of [document.scrollingElement, document.querySelector(".hosted-ui-picker-scroll")]) if (scroller) scroller.scrollTop = 0;
        const keep = document.querySelector(".hosted-ui-approval-copies p:first-child").getBoundingClientRect();
        return document.querySelector(".hosted-ui-consent-pair").getBoundingClientRect().top - keep.bottom;
      })()`) as number;
      assert.ok(room >= 0, `the decision bar covers ${-room}px of the keep sentence`);
    } finally {
      await close(page);
    }
  });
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
        await chooseLength(page, choice);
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

// ── One bar: pinned only while it takes at most a third of the window ────────

/** Facts about the bar and the page, read in the page: where the bar is, whether anything is fixed, and what can be reached. */
async function barFacts(page: Page) {
  return (await page.evaluate(`(() => {
    const visible = (element) => element.getClientRects().length > 0;
    const bar = document.querySelector(".hosted-ui-consent-pair");
    const allow = document.querySelector('button[name="decision"][value="allow"]');
    const deny = document.querySelector('button[name="decision"][value="cancel"]');
    const fixed = [...document.querySelectorAll("body *")].filter((element) => visible(element) && ["fixed", "sticky"].includes(getComputedStyle(element).position)).map((element) => element.className || element.tagName);
    const box = bar.getBoundingClientRect();
    const whole = (element) => { const b = element.getBoundingClientRect(); return b.top >= 0 && b.bottom <= innerHeight && b.left >= 0 && b.right <= innerWidth; };
    return {
      state: bar.dataset.approvalBar,
      height: Math.round(box.height),
      innerHeight,
      fixed,
      barAtWindowBottom: Math.abs(box.bottom - innerHeight) <= 1,
      // Where each part of the page sits, so a failure says what pushed the bar off the bottom.
      layout: [...bar.parentElement.children].map((part) => { const b = part.getBoundingClientRect(); return \`\${part.className || part.tagName} \${Math.round(b.top)}..\${Math.round(b.bottom)}\`; }).concat(\`scroll \${document.documentElement.scrollHeight} at \${Math.round(scrollY)}\`),
      wholePage: document.documentElement.scrollHeight > innerHeight,
      summary: bar.querySelector("[data-approval-summary]").textContent.trim(),
      reached: (() => {
        window.scrollTo(0, document.documentElement.scrollHeight);
        for (const scroller of document.querySelectorAll(".hosted-ui-picker-scroll")) scroller.scrollTop = scroller.scrollHeight;
        return { allow: whole(allow), deny: whole(deny), summary: whole(bar.querySelector("[data-approval-summary]")) };
      })(),
    };
  })()`)) as {
    barAtWindowBottom: boolean;
    fixed: string[];
    height: number;
    innerHeight: number;
    layout: string[];
    reached: { allow: boolean; deny: boolean; summary: boolean };
    state: string;
    summary: string;
    wholePage: boolean;
  };
}

for (const size of SIZES) {
  test(`one bar at ${size.width}x${size.height}: pinned while it takes a third of the window or less`, async () => {
    const page = await open(size);
    try {
      await tickASource(page);
      const facts = await barFacts(page);
      assert.ok(facts.height * 3 <= facts.innerHeight, `the bar is ${facts.height}px of a ${facts.innerHeight}px window`);
      assert.equal(facts.state, "pinned");
      assert.equal(facts.barAtWindowBottom, true, `a pinned bar sits at the bottom of the window: ${facts.layout.join("; ")}`);
      assert.deepEqual(facts.reached, { allow: true, deny: true, summary: true });
    } finally {
      await close(page);
    }
  });
}

for (const size of [
  { height: 300, name: "a short window", width: 390 },
  { height: 240, name: "a phone at 200% zoom on its side", width: 320 },
]) {
  test(`one bar in ${size.name} (${size.width}x${size.height}): too tall to pin, so it ends the page, with nothing fixed`, async () => {
    const page = await open({ ...size, name: size.name } as (typeof SIZES)[number]);
    try {
      await tickASource(page);
      const facts = await barFacts(page);
      assert.ok(facts.height * 3 > facts.innerHeight, `the bar is ${facts.height}px of a ${facts.innerHeight}px window: it is not too tall here`);
      assert.equal(facts.state, "flow");
      assert.deepEqual(facts.fixed, [], "nothing is fixed to the window, so nothing covers a terms sentence");
      assert.equal(facts.wholePage, true, "the page scrolls whole");
      // Scrolled to the end, the summary and both buttons are whole in the window.
      assert.deepEqual(facts.reached, { allow: true, deny: true, summary: true });
      assert.match(facts.summary, /^1 data source · if you allow now, access ends [A-Z][a-z]{2}\s\d/u, "the same summary, with the term, sits beside the buttons");
      const facts2 = await measure(page, { reach: false, top: false });
      assert.deepEqual(facts2.covered, [], "scrolled to, the terms sentences are in view");
    } finally {
      await close(page);
    }
  });
}

// ── The foot, as drawn: summary, tick, reason, then the two buttons as one pair ──────────────────

for (const size of SIZES) {
  test(`the picker's foot at ${size.width}x${size.height} (${size.name}): its parts stack in order and the two buttons share one row, in each state`, async () => {
    const page = await open(size);
    try {
      assert.deepEqual(await footPartsShown(page), ["confirmation", "reason"], "nothing chosen: the tick and why Allow is off");
      assert.deepEqual(await footProblems(page), [], "nothing chosen");
      await page.locator("[data-hosted-mcp-source-checkbox]").first().check();
      await barSettled(page);
      assert.deepEqual(await footPartsShown(page), ["summary", "confirmation", "reason"], "a source chosen, the tick not yet set");
      assert.deepEqual(await footProblems(page), [], "a source chosen, the tick not yet set");
      await page.locator('input[name="confirm_reviewed_decision"]').check();
      await barSettled(page);
      assert.deepEqual(await footPartsShown(page), ["summary", "confirmation"], "ticked: Allow is on, so there is no reason");
      assert.deepEqual(await footProblems(page), [], "ticked");
    } finally {
      await close(page);
    }
  });
}

/** The pages the server draws without a picker: the request an app opens, one source or several, and the reviewed decision. */
function serverDrawnPages(): Array<[string, string]> {
  const cards = [{ index: 0, resolvedStreams: [{ name: "saved_tracks" }], source: { id: "source-a", kind: "connector" } }];
  const request = { client: { client_display: { name: "Example App" }, client_id: "example-client" }, selection: {} };
  const single = {
    request: {
      client: { client_display: { name: "Example App" }, client_id: "example-client", registration_mode: "pre_registered" },
      selection: { streams: [{ name: "records" }] },
      source_binding: { id: "example", kind: "connector" },
    },
    returnHost: "client.example",
  };
  const decision = renderHostedMcpDecisionReview(
    {
      client: {
        clientFacts: [], displayName: "Example App", domainLabel: null, isUnverified: true, monogram: "EA", policyLinks: [],
        protocolFacts: [], selfDescribedName: null, titleName: "Example App", verifiedDomain: null,
      },
      duration: "Until you remove it",
      hidden: [],
      keep: approvalCopies("Example App"),
      returnTo: "https://app.example",
      sources: [{ name: "Gmail", streams: [{ name: "messages" }] }],
    },
    "Example",
    ui
  );
  return [
    ["the request page for several data sources", renderPendingGrantConsentHtml({ batch: true, cards, request } as never, "request-uri", null, "csrf", "Example", ui, ["Source A"])],
    ["the request page for one data source", renderPendingGrantConsentHtml(single as never, "request-uri", null, "csrf", "Example", ui)],
    ["the reviewed decision page", decision],
  ];
}

for (const size of SIZES.filter((candidate) => candidate.width < 600)) {
  test(`the server-drawn approval pages' foot at ${size.width}x${size.height} (${size.name}): its parts stack in order and the two buttons share one row`, async () => {
    const context = await browser.newContext({ viewport: { height: size.height, width: size.width } });
    try {
      for (const [name, page] of serverDrawnPages()) {
        const tab = await context.newPage();
        await tab.setContent(page.replace(/<link rel="stylesheet"[^>]*>/u, `<style>${HOSTED_UI_CSS}</style>`));
        assert.deepEqual(await footPartsShown(tab), ["summary", "confirmation", "reason"], `${name}: the tick and why Allow is off`);
        assert.deepEqual(await footProblems(tab), [], name);
        await tab.locator('input[name="confirm_reviewed_decision"]').check();
        assert.deepEqual(await footPartsShown(tab), ["summary", "confirmation"], `${name}: ticked, there is no reason`);
        assert.deepEqual(await footProblems(tab), [], `${name}, ticked`);
        await tab.close();
      }
    } finally {
      await context.close();
    }
  });
}

test("the bar follows the window: it is pinned, then ends the page when the window gets short, then pins again", async () => {
  const page = await open(SIZES[0]);
  try {
    await tickASource(page);
    const summary = (await barFacts(page)).summary;
    assert.equal((await barFacts(page)).state, "pinned");
    await page.setViewportSize({ height: 300, width: 390 });
    await settleViewport(page);
    const short = await barFacts(page);
    assert.equal(short.state, "flow");
    assert.equal(short.summary, summary, "the same summary in either place");
    await page.setViewportSize({ height: 844, width: 390 });
    await settleViewport(page);
    assert.equal((await barFacts(page)).state, "pinned");
  } finally {
    await close(page);
  }
});

test("an approval error is said in the page, above the bar, and brought into view, never inside the bar", async () => {
  const page = await open(SIZES[0]);
  try {
    await tickASource(page);
    // Leave the source ticked with nothing under it, as a form built by hand could, and press Allow.
    await page.evaluate(`for (const box of document.querySelectorAll("[data-hosted-mcp-stream-checkbox]")) box.checked = false`);
    await page.locator('button[name="decision"][value="allow"]').click();
    const where = (await page.evaluate(`(() => {
      const error = document.querySelector("[data-hosted-mcp-picker-error]");
      const bar = document.querySelector(".hosted-ui-consent-pair");
      const a = error.getBoundingClientRect();
      const b = bar.getBoundingClientRect();
      return { hidden: error.hidden, insideBar: bar.contains(error), above: a.bottom <= b.top + 1, inView: a.top >= 0 && a.bottom <= innerHeight, text: error.textContent.trim() };
    })()`)) as { above: boolean; hidden: boolean; inView: boolean; insideBar: boolean; text: string };
    assert.equal(where.hidden, false, "the error is shown");
    assert.ok(where.text.length > 0);
    assert.equal(where.insideBar, false);
    assert.equal(where.above, true, "the error is above the bar");
    assert.equal(where.inView, true, "the error is in view");
  } finally {
    await close(page);
  }
});

const CLOCKS = [
  { name: "UTC", now: NOW, timeZone: "UTC" },
  { name: "a person using a British English clock", locale: "en-GB", now: NOW, timeZone: "Europe/London" },
  { name: "a person ahead of UTC, late in the UTC day", now: Date.parse("2026-12-03T23:30:00Z"), timeZone: "Pacific/Auckland" },
  { name: "a person behind UTC, early in the UTC day", now: Date.parse("2026-12-03T01:00:00Z"), timeZone: "America/Chicago" },
];
const TTL_MS = { "24h": 24 * 60 * 60 * 1000, "90d": 90 * 24 * 60 * 60 * 1000, "1y": 365 * 24 * 60 * 60 * 1000, never: null } as const;

for (const clock of CLOCKS) {
  test(`the bar and the sentence under the lengths say when access ends, in the person's time (${clock.name})`, async () => {
    const page = await open(SIZES[0], clock);
    try {
      const summary = page.locator("[data-approval-summary]");
      const reason = page.locator('[data-approval-foot="reason"]');
      const sentence = page.locator("[data-hosted-approval-duration]");
      assert.equal((await reason.textContent())?.trim(), approvalPickerNeedsSource, "nothing chosen: the reason says so");
      assert.equal(await summary.isVisible(), false, "and the summary waits for a choice");
      const sources = page.locator("[data-hosted-mcp-source-checkbox]");
      await tickASource(page);
      for (const [choice, ttl] of Object.entries(TTL_MS)) {
        await chooseLength(page, choice);
        const end = ttl === null ? null : clock.now + ttl;
        const person = { language: clock.locale ?? "en-US", now: clock.now, timeZone: clock.timeZone };
        const savedSentence = approvalEndSentence(end, person);
        const expectedSentence = ttl === null
          ? savedSentence
          : savedSentence.replace(/^Until /u, "If you allow now, access ends ");
        const expectedSummary = expectedSentence.slice(0, -1).replace(/^./u, letter => letter.toLowerCase());
        assert.equal(
          (await summary.textContent())?.trim(),
          `1 ${approvalSummaryWords.source.one}${approvalSummaryWords.separator}${expectedSummary}`,
          `bar, choice ${choice}`
        );
        assert.equal((await sentence.textContent())?.trim(), expectedSentence, `sentence, choice ${choice}`);
        assert.equal(await sentence.isVisible(), true);
      }
      await sources.nth(1).check();
      await page.locator('input[name="confirm_reviewed_decision"]').check();
      assert.equal(
        (await summary.textContent())?.trim(),
        `2 ${approvalSummaryWords.source.other}${approvalSummaryWords.separator}until you remove it`
      );
      await sources.nth(0).uncheck();
      await sources.nth(1).uncheck();
      assert.equal(await summary.isVisible(), false, "nothing chosen again: no summary");
      assert.equal((await reason.textContent())?.trim(), approvalPickerNeedsSource, "and the reason is back");
    } finally {
      await close(page);
    }
  });
}

test("each case says what it should: a fixed end, no end, under two days, and the person's own day", async () => {
  const page = await open(SIZES[0], { now: Date.parse("2026-12-03T23:30:00Z"), timeZone: "Pacific/Auckland" });
  try {
    await tickASource(page);
    const summary = page.locator("[data-approval-summary]");
    const say = async (choice: string) => {
      await chooseLength(page, choice);
      return ((await summary.textContent()) ?? "").split(approvalSummaryWords.separator)[1];
    };
    // 12:30 on 4 Dec in Auckland: one day ahead of the UTC date, so the date and time are the person's.
    assert.equal(await say("24h"), "if you allow now, access ends Dec\u00a05,\u00a012:30\u00a0PM");
    assert.equal(await say("90d"), "if you allow now, access ends Mar\u00a04,\u00a02027");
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
    // Without scripts the summary line stays hidden; the reason line carries the length the person chose.
    const reason = page.locator('[data-approval-foot="reason"]');
    for (const [choice, length] of Object.entries(approvalDurationChoiceLength)) {
      await page.locator(`input[name="grant_duration"][value="${choice}"]`).check();
      assert.match((await reason.innerText()).replace(/\s+/gu, " "), new RegExp(`Access lasts ${length.replace(/[()]/gu, "\\$&")}\\.$`, "u"), choice);
    }
  } finally {
    await context.close();
  }
});

test("with scripting off in a short window, the hosted decision controls stay in page flow", async () => {
  const viewport = { height: 210, width: 195 };
  const context = await browser.newContext({ javaScriptEnabled: false, viewport });
  try {
    const page = await context.newPage();
    await page.setContent(html);
    const bar = page.locator(".hosted-ui-decision-actions");
    const cdp = await context.newCDPSession(page);
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument");
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: ".hosted-ui-decision-actions" });
    const { computedStyle } = await cdp.send("CSS.getComputedStyleForNode", { nodeId });
    assert.equal(computedStyle.find(({ name }) => name === "position")?.value, "static");
    for (const decision of ["allow", "cancel"]) {
      const button = bar.locator(`button[name="decision"][value="${decision}"]`);
      await button.scrollIntoViewIfNeeded();
      const box = await button.boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= viewport.height, `${decision} is reachable`);
    }
  } finally {
    await context.close();
  }
});

test("the phrase the page's script uses is the shared function's source, with no build helper in it", () => {
  for (const shared of [approvalEnd, approvalEndSentence, approvalBarPinned]) {
    assert.equal(shared.toString().includes("__name"), false);
  }
});
