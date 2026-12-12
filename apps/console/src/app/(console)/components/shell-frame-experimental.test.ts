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
    ["Data sources", ["Sync history", "Schedules"]],
    ["Apps", ["Connect an app", "Activity"]],
    ["Settings", ["Notifications"]],
  ] as const) {
    assert.deepEqual(
      items.find((item) => item.label === parent)?.children?.map((item) => item.label),
      children
    );
  }
  // Pages for someone who runs the server belong to Settings and are not in the menu.
  for (const path of ["/device-exporters", "/device-exporters/nested", "/event-subscriptions", "/event-subscriptions/123", "/deployment", "/deployment/tokens", "/settings/developers"]) {
    assert.equal(navSectionForPathname(path), "settings");
  }
  const html = renderToStaticMarkup(createElement(RecordroomShell, null, "page"));
  assert.equal(html.includes(">Advanced<"), false);
  for (const label of ["Troubleshooting", "Collectors on your devices", "Webhooks"]) {
    assert.equal(html.includes(`>${label}<`), false, label);
  }
});

test("the pages for someone who runs the server light up Settings", async () => {
  const { isNavItemActive } = await loadFrame();
  for (const path of ["/deployment/tokens", "/deployment", "/device-exporters", "/event-subscriptions/1", "/settings/developers"]) {
    assert.equal(isNavItemActive("/settings", path), true, path);
    assert.equal(isNavItemActive("/sources", path), false, path);
  }
});
