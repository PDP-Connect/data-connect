// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RecordroomShell } from "./shell-frame.tsx";

const render = (props: Parameters<typeof RecordroomShell>[0]) => renderToStaticMarkup(createElement(RecordroomShell, props));

test("extra nav items sit right after Explore, before Apps", () => {
  const html = render({ children: "page", extraNavItems: [{ href: "/chat", label: "Chat" }] });
  const explore = html.indexOf('href="/explore"');
  const chat = html.indexOf('href="/chat"');
  assert.ok(explore !== -1 && chat > explore, "Chat follows Explore");
  assert.ok(chat < html.indexOf('href="/grants"'), "Chat comes before Apps");
  assert.match(html, /href="\/chat"[^>]*>(<svg[^>]*><\/svg>)?<span>Chat<\/span>/);
});

test("without extra nav items the nav is the fixed list", () => {
  assert.equal(render({ children: "page" }).includes('href="/chat"'), false);
});
