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
