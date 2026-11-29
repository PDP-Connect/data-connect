// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RecordroomShell } from "./shell-frame.tsx";

const render = (props: Parameters<typeof RecordroomShell>[0]) => renderToStaticMarkup(createElement(RecordroomShell, props));

test("extra nav items sit after Explore, before the next group, with their tag", () => {
  const html = render({ children: "page", extraNavItems: [{ href: "/chat", label: "Chat", tag: "Experimental" }] });
  const explore = html.indexOf('href="/explore"');
  const chat = html.indexOf('href="/chat"');
  assert.ok(explore !== -1 && chat > explore, "Chat follows Explore");
  assert.ok(chat < html.indexOf('href="/sources"'), "Chat comes before the Collection group");
  assert.match(html, /href="\/chat"[^>]*><span>Chat<\/span><span class="rr-nav-tag">Experimental<\/span>/);
});

test("without extra nav items the nav is the fixed list", () => {
  assert.equal(render({ children: "page" }).includes('href="/chat"'), false);
});
