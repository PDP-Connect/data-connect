// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { renderDataConnectMark } from "../../../../reference-implementation/server/hosted-ui.ts";

// Risk: the pages that stand alone (an invitation, a sign-in help link) drew the blue app icon, a different mark
// from the one on the console and the hosted sign-in page. Oracle: each page as drawn.
Object.assign(globalThis, { React });

for (const [name, load] of [
  ["the invitation page", () => import("./invite/page.tsx")],
  ["the sign-in help page", () => import("./sign-in-help/page.tsx")],
] as const) {
  test(`${name} draws the product's mark, not the blue app icon`, async () => {
    const { default: Page } = await load();
    const document = new JSDOM(renderToStaticMarkup(<Page />)).window.document;
    const header = document.querySelector("header");
    assert.ok(header, "has its header");
    assert.equal(header.querySelector("img"), null, "no picture of the app icon");
    assert.doesNotMatch(document.documentElement.innerHTML, /dataconnect-mark\.svg|dataconnect-icon/);
    // The same drawing as the hosted sign-in page's.
    const hosted = new JSDOM(renderDataConnectMark()).window.document.querySelector("svg");
    const mark = header.querySelector("svg");
    assert.ok(hosted && mark);
    assert.equal(mark.getAttribute("viewBox"), hosted.getAttribute("viewBox"));
    assert.deepEqual([...mark.querySelectorAll("path")].map((path) => path.getAttribute("d")), [...hosted.querySelectorAll("path")].map((path) => path.getAttribute("d")));
    assert.ok([...mark.querySelectorAll("path")].every((path) => path.getAttribute("fill") === "currentColor"), "one colour, the page's text colour");
    assert.equal(header.textContent, "DataConnect");
  });
}
