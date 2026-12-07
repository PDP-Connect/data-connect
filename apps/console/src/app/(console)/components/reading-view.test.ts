// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReadingItem } from "../sources/lib/reading-view.ts";
import { ReadingView } from "./reading-view.tsx";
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
  renderToStaticMarkup(React.createElement(ReadingView, { items, kind: "messages", sourceName: "ChatGPT", ...props } as never));
const at = (html: string, needle: string) => {
  const index = html.indexOf(needle);
  assert.ok(index >= 0, `${needle} is on the page`);
  return index;
};

test("the owner is You, the service is the source's name, another is shown as written, and an undeclared author is not named", () => {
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
  assert.match(html, /<pre><code>print\(a \* b\)/);
  assert.match(html, /<pre><code>plain code/);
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
