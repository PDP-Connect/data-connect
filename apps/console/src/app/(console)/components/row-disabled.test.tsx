// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Row } from "./row.tsx";

test("a disabled row with an href is not a link", () => {
  Object.assign(globalThis, { React: { createElement } });
  const markup = renderToStaticMarkup(createElement(Row, { disabled: true, href: "/somewhere", name: "Open it" }));
  assert.doesNotMatch(markup, /href=/);
  assert.doesNotMatch(markup, /<a[\s>]/);
  assert.match(markup, /aria-disabled="true"/);
  assert.match(markup, /Open it/);
});

test("an enabled row with an href is still a link", () => {
  Object.assign(globalThis, { React: { createElement } });
  const markup = renderToStaticMarkup(createElement(Row, { href: "/somewhere", name: "Open it" }));
  assert.match(markup, /href="\/somewhere"/);
  assert.doesNotMatch(markup, /aria-disabled/);
});

test("a disabled row with an href and a switch label is not a label, and shows no outward arrow", () => {
  Object.assign(globalThis, { React: { createElement } });
  const markup = renderToStaticMarkup(
    createElement(Row, { disabled: true, external: true, href: "/somewhere", htmlFor: "the-switch", name: "Open it" })
  );
  assert.doesNotMatch(markup, /<label/);
  assert.doesNotMatch(markup, /for="the-switch"/);
  assert.doesNotMatch(markup, /href=/);
  assert.doesNotMatch(markup, /arrow-up-right/);
  assert.match(markup, /aria-disabled="true"/);
});

test("an enabled external row keeps its outward arrow, and an enabled switch row stays a label", () => {
  Object.assign(globalThis, { React: { createElement } });
  assert.match(
    renderToStaticMarkup(createElement(Row, { external: true, href: "https://example.com", name: "Out" })),
    /arrow-up-right/
  );
  assert.match(renderToStaticMarkup(createElement(Row, { htmlFor: "the-switch", name: "Toggle" })), /<label[^>]*for="the-switch"/);
});
