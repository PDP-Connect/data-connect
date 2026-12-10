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

test("a switch with an id renders the same markup the settings page wrote by hand", () => {
  const byHand = renderToStaticMarkup(
    createElement("button", {
      "aria-checked": true,
      "aria-label": "Experimental data sources",
      className: "rr-g-switch",
      id: "developer-mode-switch",
      onClick: () => {},
      role: "switch",
      type: "button",
    }),
  );
  const shared = renderToStaticMarkup(
    createElement(Switch, { checked: true, id: "developer-mode-switch", label: "Experimental data sources", onChange: () => {} }),
  );
  assert.equal(shared, byHand);
});
