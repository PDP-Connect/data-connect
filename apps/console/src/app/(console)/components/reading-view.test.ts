// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { buildRecordPreview, classifyRecordKind, parseFieldRole, type FieldRole } from "@pdpp/display";
import { StreamRecordRow } from "../data-sources/[connector]/[stream]/record-row.tsx";
import { RecordRow } from "./record-row.tsx";
import { renderToStaticMarkup } from "react-dom/server";
import { type ReadingItem, type ReadingStream, readingEntries, readingViewEdge } from "../sources/lib/reading-view.ts";
import { ReadingView } from "./reading-view.tsx";
import { closeBrowser, launchBrowser, openShippedPage } from "../explore/compiled-console-css.harness.ts";
import { RecordBodyText } from "./record-body-text.tsx";
import { RowGroup } from "./row.tsx";
Object.assign(globalThis, { React });

const items: ReadingItem[] = [
  { by: { who: "self" }, id: "c:2", kind: "message", text: "Which whey isolate is cheapest per gram?" },
  { id: "c:4", kind: "steps", steps: [{ id: "c:4", text: "search(whey isolate)" }, { id: "c:5", text: "results: 14 pages" }] },
  { by: { who: "service" }, id: "c:6", kind: "message", text: "Bulk powders are usually cheapest." },
  { id: "c:7", kind: "steps", steps: [{ id: "c:7", text: "one more lookup" }] },
  { by: null, id: "c:8", kind: "message", text: "A line with no author" },
  { by: { name: "critic", who: "other" }, id: "c:9", kind: "message", text: "Said by another" },
];
const render = (props: Record<string, unknown> = {}) =>
  renderToStaticMarkup(React.createElement(ReadingView, { items, kind: "messages", kindSingular: "message", language: "en-US", now: Date.parse("2026-12-10T12:00:00Z"), sourceName: "ChatGPT", ...props } as never));
const at = (html: string, needle: string) => {
  const index = html.indexOf(needle);
  assert.ok(index >= 0, `${needle} is on the page`);
  return index;
};

test("the owner is You, the service is the source’s name, another is shown as written, and an undeclared author is not named", () => {
  const html = render();
  const order = ["You", "Which whey isolate", "ChatGPT", "Bulk powders", "A line with no author", "critic", "Said by another"].map((needle) => at(html, needle));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  for (const word of ["User", "Assistant", "null", "undefined"]) assert.ok(!html.includes(word), `${word} is not printed`);
  // The unauthored message has no author line before its text.
  assert.ok(!/rr-g-reading__who[^>]*>[^<]*<\/p><p[^>]*>A line with no author/.test(html));
});

test("with no declared kinds, no author is printed at all", () => {
  const html = render({ items: items.filter((item) => item.kind === "message").map((item) => ({ ...item, by: null })) });
  assert.ok(!html.includes("rr-g-reading__who") && !html.includes("You") && !html.includes("ChatGPT"));
});

test("steps between messages are one quiet line that opens them in place", () => {
  const html = render();
  assert.equal(html.match(/<details/g)?.length, 2);
  assert.ok(at(html, "Which whey isolate") < at(html, "2 steps not shown") && at(html, "2 steps not shown") < at(html, "Bulk powders"));
  assert.ok(html.includes("1 step not shown") && !html.includes("1 steps"));
  // The steps are inside their fold, closed, and in order.
  assert.ok(at(html, "<details") < at(html, "search(whey isolate)") && at(html, "search(whey isolate)") < at(html, "results: 14 pages") && at(html, "results: 14 pages") < at(html, "</details>"));
  assert.ok(!/<details[^>]* open/.test(html));
});

test("a step that is the opened record opens its fold and is the marked one", () => {
  const html = render({ focusId: "c:5" });
  assert.ok(/<details[^>]* open/.test(html));
  assert.equal(html.match(/data-focus/g)?.length, 1);
});

test("the opened message is marked and addressable, and the others are not", () => {
  const html = render({ focusId: "c:6" });
  assert.equal(html.match(/data-focus/g)?.length, 1);
  assert.ok(at(html, 'id="record-c:6"') < at(html, "data-focus") + 200);
  assert.ok(!render().includes("data-focus"));
});

test("earlier and later pages are links around the messages, only when there are more", () => {
  const html = render({ earlierHref: "/x?around=c%3A2", laterHref: "/x?cursor=40" });
  assert.ok(at(html, "Earlier messages") < at(html, "Which whey"));
  assert.ok(at(html, "A line with no author") < at(html, "Later messages"));
  assert.ok(html.includes('href="/x?around=c%3A2"') && html.includes('href="/x?cursor=40"'));
  const plain = render();
  assert.ok(!plain.includes("Earlier messages") && !plain.includes("Later messages"));
});

test("a long unbroken string wraps inside the page", () => {
  assert.ok(render().includes("rr-g-record-text"));
});

test("a message past what the page could reach is shown, then one line and a link to read from the start", () => {
  const html = render({ fromStartHref: "/c", items: [items[0]], focusId: "c:2", parentKind: "conversation" });
  assert.ok(at(html, "Which whey") < at(html, "This message is far into a long conversation."));
  assert.ok(at(html, "far into a long conversation") < at(html, "Read the conversation from the start"));
  assert.ok(html.includes('href="/c"'));
  assert.equal(html.match(/data-focus/g)?.length, 1);
  assert.ok(!render().includes("far into") && !render().includes("from the start"));
});

test("record messages render authored emphasis and unlabeled fenced code", () => {
  const text = [
    "An *important* and **strong** point.",
    "",
    "```unknown",
    "print(a * b)",
    "```",
    "",
    "```",
    "plain code",
    "```",
  ].join("\n");
  const html = render({ items: [{ by: { who: "service" }, id: "conversation:message", kind: "message", markdown: true, text }] });
  assert.match(html, /<em>important<\/em>/);
  assert.match(html, /<strong>strong<\/strong>/);
  assert.match(html, /<pre tabindex="0"><code>print\(a \* b\)/);
  assert.match(html, /<pre tabindex="0"><code>plain code/);
  assert.doesNotMatch(html, /```|language-unknown|\*important\*/);
});

test("record formatting does not create markup or remote image elements from authored text", () => {
  const text = ["**Heading**", "", "<aside>literal HTML</aside>", "", "![diagram](https://example.invalid/diagram.png)"].join("\n");
  const html = render({ items: [{ by: null, id: "conversation:message", kind: "message", markdown: true, text }] });
  assert.match(html, /<strong>Heading<\/strong>/);
  assert.match(html, /&lt;aside&gt;literal HTML&lt;\/aside&gt;/);
  assert.doesNotMatch(html, /<aside|<img|https:\/\/example.invalid/);
});

test("undeclared record prose preserves literal Markdown punctuation", () => {
  const text = "An *important* and **strong** point.";
  const html = render({ items: [{ by: null, id: "conversation:message", kind: "message", text }] });
  assert.ok(html.includes(text));
  assert.doesNotMatch(html, /<em>|<strong>/);
});

const whatsappManifest = JSON.parse(readFileSync(new URL("../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/whatsapp/manifest.json", import.meta.url), "utf8")) as { streams: ReadingStream[] };
const sentAt = "2026-06-05T02:15:22.000Z";
const whatsappMessage = { id: "msg-1", chat_id: "chat-1", author: "Practice Example", content: "Awesome!", has_attachment: false, sent_at: sentAt };
// The year is left out of the current year (the clocks here read December 2026), as on every other date of the page.
const localSentTime = /<time datetime="2026-06-05T02:15:22\.000Z">4\u00a0Jun,? 21:15<\/time>/i;

test("shipped WhatsApp exports show the sender’s own name and local sent times in message rows", () => {
  const manifest = whatsappManifest;
  const edge = readingViewEdge(manifest.streams, "chats");
  assert.ok(edge);
  assert.equal(edge.actorField, "author");
  assert.equal(manifest.streams.find(stream => stream.name === "messages")?.schema?.properties?.sent_at?.x_pdpp_role, "event-time");
  const shown = readingEntries([
    { id: "msg-1", data: whatsappMessage },
    { id: "msg-2", data: { id: "msg-2", chat_id: "chat-1", author: null, content: "System event", has_attachment: false, sent_at: "invalid" } },
  ], edge);
  const html = render({ items: shown, language: "en-GB", sourceName: "WhatsApp", zone: "America/Chicago" });
  const message = html.match(/<li[^>]+id="record-msg-1"[^>]*>[\s\S]*?<\/li>/)?.[0] ?? "";
  assert.match(message, /rr-g-reading__who">Practice Example · /);
  assert.match(message, localSentTime);
  assert.match(message, /Awesome!/);
  const system = html.match(/<li[^>]+id="record-msg-2"[^>]*>[\s\S]*?<\/li>/)?.[0] ?? "";
  assert.match(system, /System event/);
  assert.doesNotMatch(system, /<time|rr-g-reading__who/);
});

test("ordinary WhatsApp rows use sent time rather than import time", () => {
  const messageStream = whatsappManifest.streams.find(stream => stream.name === "messages");
  assert.ok(messageStream);
  const roles: Record<string, FieldRole> = {};
  for (const [field, property] of Object.entries(messageStream.schema?.properties ?? {})) {
    const role = parseFieldRole(property?.x_pdpp_role);
    if (role) roles[field] = role;
  }
  const stream = messageStream.name;
  const kind = classifyRecordKind(stream, whatsappMessage, undefined, undefined, roles).kind;
  const preview = buildRecordPreview(kind, whatsappMessage, {}, roles) ?? undefined;
  const now = Date.parse("2026-12-07T12:00:00Z");
  const zone = "America/Chicago";
  const displayAt = "2026-12-07T01:00:00Z";
  const rows = [
    renderToStaticMarkup(React.createElement(StreamRecordRow, { connectionDisplayName: "WhatsApp", displayAt, href: "/msg-1", language: "en-GB", now, preview, stream, zone })),
    renderToStaticMarkup(React.createElement(RecordRow, { language: "en-GB", entry: { connectionId: "cin_whatsapp", connectorId: "whatsapp", connectionDisplayName: "WhatsApp", displayAt, displayIsSemantic: false, emittedAt: displayAt, preview, recordId: "msg-1", stream }, now, zone })),
  ];
  for (const row of rows) {
    assert.match(row, /Awesome!/);
    assert.match(row, localSentTime);
    assert.doesNotMatch(row, /Dec 2026|From today/i);
  }
});

test("the shipped ChatGPT manifest shows its undeclared role field’s own values as written, tidied, and never as You or the source", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/chatgpt/manifest.json", import.meta.url), "utf8")) as { streams: ReadingStream[] };
  const edge = readingViewEdge(manifest.streams, "conversations");
  assert.ok(edge);
  assert.equal(edge.actorField, "role");
  const items = readingEntries(["user", "assistant", "tool"].map((role, i) => ({ id: `m${i}`, data: { id: `m${i}`, conversation_id: "c1", role, content: `Text ${role}` } })), edge);
  assert.deepEqual(items.map(item => item.kind === "message" ? item.by : "not a message"), ["User", "Assistant", "Tool"].map(name => ({ name, who: "other" })));
  const html = render({ items, sourceName: "ChatGPT" });
  assert.equal(html.match(/rr-g-reading__who">(User|Assistant|Tool)</g)?.length, 3);
  assert.doesNotMatch(html, />assistant<|>user<|>tool<|>You<|>ChatGPT<|rr-g-reading__who">(?:ChatGPT|You)/);
});

test("rows from the shipped ChatGPT manifest show no role as a second line", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/chatgpt/manifest.json", import.meta.url), "utf8")) as { streams: ReadingStream[] };
  const messageStream = manifest.streams.find(stream => stream.name === "messages");
  assert.ok(messageStream);
  const roles: Record<string, FieldRole> = {};
  for (const [field, property] of Object.entries(messageStream.schema?.properties ?? {})) {
    const role = parseFieldRole(property?.x_pdpp_role);
    if (role) roles[field] = role;
  }
  const data = { id: "m1", conversation_id: "c1", role: "assistant", content: "Here is the plan for the trip" };
  const stream = messageStream.name;
  const kind = classifyRecordKind(stream, data, undefined, undefined, roles).kind;
  const preview = buildRecordPreview(kind, data, {}, roles) ?? undefined;
  const now = Date.parse("2026-12-07T12:00:00Z");
  const displayAt = "2026-12-07T01:00:00Z";
  const rows = [
    renderToStaticMarkup(React.createElement(StreamRecordRow, { connectionDisplayName: "ChatGPT", displayAt, href: "/m1", now, preview, stream, zone: "America/Chicago" })),
    renderToStaticMarkup(React.createElement(RecordRow, { language: "en-US", entry: { connectionId: "cin_chatgpt", connectorId: "chatgpt", connectionDisplayName: "ChatGPT", displayAt, displayIsSemantic: false, emittedAt: displayAt, preview, recordId: "m1", stream }, now, zone: "America/Chicago" })),
  ];
  for (const row of rows) {
    assert.match(row, /Here is the plan for the trip/);
    assert.doesNotMatch(row, /assistant/);
  }
});

test("the reading view and record rows both name a declared self sender You", () => {
  const properties = {
    author: { x_pdpp_role: "actor", x_pdpp_actor_values: { self: ["account-owner"] } },
    text: { x_pdpp_role: "primary-title" },
    parent_id: {},
    sent_at: {},
  };
  const edge = readingViewEdge([{
    name: "messages",
    cursor_field: "sent_at",
    query: { range_filters: { sent_at: ["gte", "lt"] } },
    relationships: [{ cardinality: "has_one", foreign_key: "parent_id", stream: "threads" }],
    schema: { properties },
  }], "threads");
  assert.ok(edge);
  const data = { author: "account-owner", text: "See you Saturday" };
  const sourceName = "Workshop Mail";
  const html = render({ items: readingEntries([{ id: "m1", data }], edge), sourceName });
  assert.match(html, /rr-g-reading__who">You</);

  const preview = buildRecordPreview("message", data, undefined, { author: "actor", text: "primary-title" }, [], "en-US", properties) ?? undefined;
  const row = renderToStaticMarkup(React.createElement(RecordRow, {
    entry: { connectionId: "workshop", connectorId: "mail", connectionDisplayName: sourceName, displayAt: "", displayIsSemantic: false, emittedAt: "", preview, recordId: "m1", stream: "messages" },
    language: "en-US",
    now: Date.parse("2026-12-07T12:00:00Z"),
    zone: 0,
  }));
  assert.match(row, />You · Messages · Workshop Mail</);
  assert.doesNotMatch(row, /account-owner/);
});

test("untitled rows use the declared sender or body text without showing actor values", () => {
  const properties = { author: { x_pdpp_actor_values: { self: ["account-owner"], service: ["service-id"], step: ["tool-id"] } } };
  const roles = { author: "actor", subject: "primary-title", text: "secondary" } as const;
  for (const [sender, title, second] of [
    ["account-owner", "From You", "Workshop Mail · Shared account · See you Saturday"],
    ["service-id", "See you Saturday", "Workshop Mail · Messages · Shared account"],
    ["tool-id", "See you Saturday", "Messages · Workshop Mail · Shared account"],
    ["unlisted-id", "See you Saturday", "Messages · Workshop Mail · Shared account"],
    ["ASSISTANT", "See you Saturday", "Messages · Workshop Mail · Shared account"],
  ] as const) {
    const preview = buildRecordPreview("message", { author: sender, text: "See you Saturday" }, undefined, roles, [], "en-US", sender === "ASSISTANT" ? undefined : properties) ?? undefined;
    const row = renderToStaticMarkup(React.createElement(RecordRow, {
      account: "Workshop Mail · Shared account",
      entry: { connectionId: "workshop", connectorId: "mail", connectionDisplayName: "Workshop Mail", displayAt: "", displayIsSemantic: false, emittedAt: "", preview, recordId: "m1", stream: "messages" },
      language: "en-US",
      now: Date.parse("2026-12-07T12:00:00Z"),
      zone: 0,
    }));
    assert.ok(row.includes(`>${title}</span>`), `heading for ${sender}`);
    assert.ok(row.replace(/<[^>]+>/g, "").includes(second), `second line for ${sender}`);
    assert.ok(!row.includes(sender), `raw actor ${sender} is hidden`);
  }
});

// Sweep question: a record page writes one moment one way. The year is left out of the current year by the same rule everywhere.
test("a message’s time drops the year in the current year, as the record’s own date does, and keeps it in another", async () => {
  const { exploreRecordMoment } = await import("../explore/explore-presentation.ts");
  const now = Date.parse("2026-12-10T12:00:00Z");
  const dated = (eventAt: string) => render({ items: [{ by: null, eventAt, id: "c:2", kind: "message", text: "Hello there" }], zone: 0 });
  const thisYear = "2026-11-28T12:00:00Z";
  assert.match(dated(thisYear), />Nov\s28,\s12:00\s+PM<\/time>/);
  assert.equal(exploreRecordMoment(thisYear, now, 0, "en-US").replace(/\s/gu, " "), "Nov 28, 12:00 PM");
  assert.match(dated("2025-11-28T12:00:00Z"), />Nov\s28,\s2025,\s12:00\s+PM<\/time>/);
});

// Invented page content that is wider than a phone: a long sender, a fenced line with leading spaces, unbroken prose.
const LONG_SENDER = "ExampleSender".repeat(6);
const UNBROKEN = "0123456789abcdef".repeat(16);
const LONG_CODE = `    return "${"invented-value-".repeat(14)}"`;
const wideItems: ReadingItem[] = [
  { by: { name: LONG_SENDER, who: "other" }, eventAt: "2026-12-09T10:00:00Z", id: "w:1", kind: "message", text: `An older note: ${UNBROKEN}\nA second line, kept.` },
  { by: { who: "service" }, eventAt: "2026-12-09T10:05:00Z", id: "w:2", kind: "message", markdown: true, text: ["Here it is:", "", "```", "def invented():", LONG_CODE, "```", "", "```", "ok", "```"].join("\n") },
];

/** What the browser lays out: page overflow past the viewport, and each element's own sideways overflow. Focuses the long code block. */
function measureWidths() {
  const pres = [...document.querySelectorAll("pre")];
  const who = document.querySelector(".rr-g-reading__who");
  const plain = [...document.querySelectorAll("p.rr-g-record-text")].find((p) => p.textContent?.includes("An older note"));
  const long = pres.find((pre) => pre.textContent?.includes("def invented")) as HTMLElement | undefined;
  const short = pres.find((pre) => pre.textContent?.trim() === "ok");
  long?.focus();
  return {
    // Content clipped by a scrolling block adds nothing here; content that widens the page does.
    pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    whoText: who?.textContent ?? "",
    whoHasTime: Boolean(who?.querySelector("time")?.textContent),
    whoOverflow: who ? who.scrollWidth - who.clientWidth : Number.NaN,
    plainText: plain?.textContent ?? "",
    plainOverflow: plain ? plain.scrollWidth - plain.clientWidth : Number.NaN,
    longText: long?.textContent ?? "",
    longOverflowX: long ? getComputedStyle(long).overflowX : "",
    longOverflow: long ? long.scrollWidth - long.clientWidth : Number.NaN,
    longFocused: document.activeElement === long,
    shortOverflow: short ? short.scrollWidth - short.clientWidth : Number.NaN,
  };
}

/** Presses the right arrow in the focused code block and reads how far the block itself scrolled. */
async function arrowScroll(page: import("playwright-core").Page) {
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => (document.activeElement?.scrollLeft ?? 0) > 0, undefined, { timeout: 2000 }).catch(() => undefined);
  return page.evaluate(() => document.activeElement?.scrollLeft ?? 0);
}

test("at phone and desktop widths a long sender, unbroken prose and a long code line stay inside the page; only the code block scrolls", async () => {
  const html = renderToStaticMarkup(React.createElement(ReadingView, { items: wideItems, focusId: "w:2", kind: "messages", kindSingular: "message", language: "en-US", now: Date.parse("2026-12-10T12:00:00Z"), sourceName: "Example service", zone: 0 }));
  // The order and the focused marking are the reading view's own.
  assert.ok(at(html, LONG_SENDER) < at(html, "def invented"));
  assert.equal(html.match(/data-focus/g)?.length, 1);
  assert.ok(at(html, 'id="record-w:2"') < at(html, "data-focus") + 200);
  const browser = await launchBrowser();
  try {
    for (const width of [360, 1024]) {
      const page = await openShippedPage(browser, `<div style="margin-inline:16px">${html}</div>`, { width, viewportWidth: width });
      try {
        const seen = await page.evaluate(measureWidths);
        assert.ok(seen.pageOverflow <= 0, `${width}px: the page does not scroll sideways (${seen.pageOverflow}px over)`);
        assert.ok(seen.whoText.includes(LONG_SENDER) && seen.whoHasTime, `${width}px: the whole sender name and its time are on the line`);
        assert.ok(seen.whoOverflow <= 0, `${width}px: the sender line wraps`);
        assert.ok(seen.plainText.includes(UNBROKEN) && seen.plainText.includes("\nA second line, kept."), `${width}px: plain text keeps its characters and line break`);
        assert.ok(seen.plainOverflow <= 0, `${width}px: unbroken prose wraps`);
        assert.ok(seen.longText.startsWith(`def invented():\n${LONG_CODE}`), `${width}px: the code keeps its indentation and lines`);
        assert.equal(seen.longOverflowX, "auto");
        assert.ok(seen.longOverflow > 0, `${width}px: the long code line runs past the block, so the block scrolls`);
        assert.ok(seen.longFocused, `${width}px: the keyboard reaches the code block`);
        assert.ok(await arrowScroll(page) > 0, `${width}px: the right arrow scrolls the block itself sideways`);
        assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0, `${width}px: and still not the page`);
        assert.ok(seen.shortOverflow <= 0, `${width}px: a short block does not scroll`);
      } finally {
        await page.close();
      }
    }
  } finally {
    await closeBrowser(browser);
  }
});

test("the record body on its own keeps a long code line inside its block at phone width", async () => {
  const body = ["```", "def invented():", LONG_CODE, "```"].join("\n");
  const html = renderToStaticMarkup(React.createElement(RowGroup, { children: React.createElement(RecordBodyText, { text: body, markdown: true }) }));
  const browser = await launchBrowser();
  try {
    const page = await openShippedPage(browser, `<div style="margin-inline:16px">${html}</div>`, { width: 360, viewportWidth: 360 });
    try {
      const seen = await page.evaluate(measureWidths);
      assert.ok(seen.pageOverflow <= 0, `the page does not scroll sideways (${seen.pageOverflow}px over)`);
      assert.ok(seen.longText.includes(LONG_CODE));
      assert.ok(seen.longOverflow > 0 && seen.longFocused, "the code block runs past its width and takes focus");
      assert.ok(await arrowScroll(page) > 0, "the code block scrolls inside itself");
    } finally {
      await page.close();
    }
  } finally {
    await closeBrowser(browser);
  }
});
