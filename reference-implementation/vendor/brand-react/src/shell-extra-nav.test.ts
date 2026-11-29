// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RecordroomShell } from "./shell-frame.tsx";

const render = (props: Parameters<typeof RecordroomShell>[0]) => renderToStaticMarkup(createElement(RecordroomShell, props));

test("extra nav items sit after Explore, before the next group, with their tag", () => {
  const html = render({ children: "page", extraNavItems: [{ href: "/ask", label: "Ask", tag: "Experimental" }] });
  const explore = html.indexOf('href="/explore"');
  const ask = html.indexOf('href="/ask"');
  assert.ok(explore !== -1 && ask > explore, "Ask follows Explore");
  assert.ok(ask < html.indexOf('href="/sources"'), "Ask comes before the Collection group");
  assert.match(html, /href="\/ask"[^>]*><span>Ask<\/span><span class="rr-nav-tag">Experimental<\/span>/);
});

test("without extra nav items the nav is the fixed list", () => {
  assert.equal(render({ children: "page" }).includes('href="/ask"'), false);
});
