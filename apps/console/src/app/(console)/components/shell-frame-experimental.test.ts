// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

type Frame = typeof import("../../../../../../reference-implementation/vendor/brand-react/src/shell-frame.tsx");

let loaded: Promise<Frame> | null = null;

// The real menu rendered on a settings page.
function loadFrame(): Promise<Frame> {
  loaded ??= (async () => {
    // The vendor frame compiles to classic JSX here, which reads a global React.
    Object.assign(globalThis, { React });
    mock.module("next/navigation", {
      namedExports: { usePathname: () => "/settings" },
    });
    return await import("../../../../../../reference-implementation/vendor/brand-react/src/shell-frame.tsx");
  })();
  return loaded;
}

test("the menu places every moved entry beside its task without Advanced", async () => {
  const { NAV_GROUPS, RecordroomShell, navSectionForPathname } = await loadFrame();
  const items = NAV_GROUPS.flatMap((group) => group.items);
  for (const [parent, children] of [
    ["Data sources", ["Sync history", "Schedules", "Collectors on your devices"]],
    ["Apps", ["Connect an app", "Activity", "Webhooks"]],
    ["Settings", ["Notifications", "Server checks"]],
  ] as const) {
    assert.deepEqual(
      items.find((item) => item.label === parent)?.children?.map((item) => item.label),
      children
    );
  }
  for (const path of ["/device-exporters", "/device-exporters/nested"]) {
    assert.equal(navSectionForPathname(path), "data-sources");
  }
  for (const path of ["/event-subscriptions", "/event-subscriptions/123"]) {
    assert.equal(navSectionForPathname(path), "apps");
  }
  const html = renderToStaticMarkup(createElement(RecordroomShell, null, "page"));
  assert.equal(html.includes(">Advanced<"), false);
  assert.ok(html.includes(">Server checks<"));
});

test("Tokens belongs to Settings and does not select Server", async () => {
  const { isNavItemActive } = await loadFrame();
  assert.equal(isNavItemActive("/settings", "/deployment/tokens"), true);
  assert.equal(isNavItemActive("/deployment", "/deployment/tokens"), false);
  assert.equal(isNavItemActive("/deployment", "/deployment"), true);
});
