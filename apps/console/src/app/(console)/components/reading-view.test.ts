// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReadingView } from "./reading-view.tsx";
Object.assign(globalThis, { React });

const entries = [
  { actor: "User", id: "c:2", text: "Which whey isolate is cheapest per gram?" },
  { actor: "Assistant", id: "c:5", text: "Bulk powders are usually cheapest." },
  { actor: null, id: "c:6", text: "A line with no author" },
];
const render = (props: Record<string, unknown> = {}) =>
  renderToStaticMarkup(React.createElement(ReadingView, { entries, kind: "messages", ...props } as never));
const at = (html: string, needle: string) => {
  const index = html.indexOf(needle);
  assert.ok(index >= 0, `${needle} is on the page`);
  return index;
};

test("each message is read in order with who wrote it, then the text as the body", () => {
  const html = render();
  const order = ["User", "Which whey isolate", "Assistant", "Bulk powders", "A line with no author"].map((needle) => at(html, needle));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(html.match(/<li /g)?.length, 3);
  // A message that names nobody does not print a placeholder author.
  assert.ok(!html.includes("null") && !html.includes("undefined"));
});

test("the opened message is marked and addressable, and the others are not", () => {
  const html = render({ focusId: "c:5" });
  assert.equal(html.match(/data-focus/g)?.length, 1);
  assert.ok(at(html, 'id="record-c:5"') < at(html, "data-focus") + 200);
  assert.ok(!render().includes("data-focus"));
});

test("earlier and later pages are links around the messages, only when there are more", () => {
  const html = render({ earlierHref: "/x?around=c%3A2", laterHref: "/x?cursor=40" });
  assert.ok(at(html, "Earlier messages") < at(html, "Which whey"));
  assert.ok(at(html, "Bulk powders") < at(html, "Later messages"));
  assert.ok(html.includes('href="/x?around=c%3A2"') && html.includes('href="/x?cursor=40"'));
  const plain = render();
  assert.ok(!plain.includes("Earlier messages") && !plain.includes("Later messages"));
});

test("a long unbroken string wraps inside the page", () => {
  assert.ok(render().includes("rr-g-record-text"));
});
