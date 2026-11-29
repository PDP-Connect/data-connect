// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";
import { NAV_DESTINATIONS } from "@pdpp/brand-react/navigation";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MENU_VIEWS: Record<string, string> = {
  "/": "components/views/standing-overview.tsx", "/sources": "sources/page.tsx", "/explore": "explore/page.tsx",
  "/grants": "grants/page.tsx", "/settings": "settings/page.tsx", "/syncs": "syncs/daily-syncs-view.tsx",
  "/schedules": "schedules/page.tsx", "/device-exporters": "device-exporters/page.tsx",
  "/connect": "connect/connect-page.tsx", "/audit": "audit/activity-view.tsx",
  "/event-subscriptions": "event-subscriptions/page.tsx", "/notifications": "notifications/page.tsx",
  "/deployment": "deployment/page.tsx", "/search": "search/page.tsx",
};

function attributes(file: string, visit: (node: ts.JsxAttribute) => void) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function walk(node: ts.Node) {
    if (ts.isJsxAttribute(node)) visit(node);
    ts.forEachChild(node, walk);
  }
  walk(source);
}

for (const item of NAV_DESTINATIONS) {
  test(`${item.href} menu destination authors no trail`, () => {
    const view = MENU_VIEWS[item.href];
    assert.ok(view, `${item.href} needs coverage`);
    attributes(join(ROOT, view), (node) => {
      assert.notEqual(node.name.getText(), "trail", `${item.href} has an authored trail`);
    });
  });
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
    ? files(join(dir, entry.name)) : entry.name.endsWith(".tsx") ? [join(dir, entry.name)] : []);
}

test("all authored trails use the shared navigation label instead of an array of labels", () => {
  for (const file of files(ROOT)) {
    attributes(file, (node) => {
      if (!["trail", "breadcrumbs"].includes(node.name.getText())) return;
      const value = node.initializer && ts.isJsxExpression(node.initializer) ? node.initializer.expression : undefined;
      const forwarded: Record<string, string> = {
        "components/named-page-loading.tsx": "breadcrumbs ? [...breadcrumbs] : undefined",
        "components/titled-detail-loading.tsx": "[...breadcrumbs]",
        "components/row.tsx": "trail",
        "settings/remote-access-setting.tsx": "frame.trail",
      };
      const text = value?.getText() ?? "";
      assert.ok(/^(navTrail|settingsTrail)\(/.test(text) || forwarded[relative(ROOT, file)] === text,
        `${file} must derive its first navigation label from the menu`);
    });
  }
});

// Render the shared page head too: a deep trail must keep its menu origin visible.
test("a deep page renders the current menu label followed by its authored names", async () => {
  const { navTrail } = await import("./navigation-trail.ts");
  const { ThingPage } = await import("./page-kinds.tsx");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  for (const item of NAV_DESTINATIONS) {
    const trail = navTrail(item.href, { href: "/entity", label: "My account" }, { label: "My record" });
    assert.equal(trail[0]?.label, item.label);
    const html = renderToStaticMarkup(createElement(ThingPage, { title: "My record", trail }));
    assert.ok(html.includes(`>${item.label}</a>`), `${item.href} menu label stays visible`);
    assert.ok(html.indexOf(item.label) < html.indexOf("My account"));
    assert.ok(html.indexOf("My account") < html.indexOf("My record"));
  }
});

test("renaming a menu destination changes its trail without editing the page", async () => {
  const { navTrail } = await import("./navigation-trail.ts");
  const item = NAV_DESTINATIONS[0];
  assert.ok(item);
  const label = item.label;
  try {
    item.label = "Renamed destination";
    assert.equal(navTrail(item.href, { label: "My page" })[0]?.label, item.label);
  } finally {
    item.label = label;
  }
  assert.throws(() => navTrail("/not-a-menu-item"), /No menu destination/);
});

test("each menu destination's page head renders without a breadcrumb", async () => {
  const { ListPage, TaskPage, CheckPage } = await import("./page-kinds.tsx");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  // The route checks above require these destinations to omit trail; every menu page
  // kind must also leave it absent when it renders the head.
  for (const item of NAV_DESTINATIONS) {
    for (const Page of [ListPage, TaskPage, CheckPage]) {
      const html = renderToStaticMarkup(createElement(Page, { title: item.label }));
      assert.ok(!html.includes('aria-label="Breadcrumb"'), item.href);
    }
  }
});
