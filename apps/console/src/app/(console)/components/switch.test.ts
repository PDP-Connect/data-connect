// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Switch } from "./switch.tsx";

test("the switch is a native button with the switch role, a name and its state", () => {
  const on = renderToStaticMarkup(createElement(Switch, { checked: true, label: "Show on Today", onChange: () => {} }));
  assert.match(on, /^<button /);
  assert.match(on, /role="switch"/);
  assert.match(on, /aria-checked="true"/);
  assert.match(on, /aria-label="Show on Today"/);
  assert.match(on, /type="button"/);
  assert.doesNotMatch(on, /style=|tabindex/);
  const off = renderToStaticMarkup(createElement(Switch, { checked: false, disabled: true, label: "x", onChange: () => {} }));
  assert.match(off, /aria-checked="false"/);
  assert.match(off, /disabled/);
});
