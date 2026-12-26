// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";
import { NAV_DESTINATIONS, NAV_ITEMS, SEARCH_DESTINATION } from "@pdpp/brand-react/navigation";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const APP = join(ROOT, "..");
// The no-trail gate reads these views and the direct route/shared entry files below.
// It does not follow imports: every descendant outside this explicit set is invisible
// to that assertion. Shared descendants can also render on detail routes, so merely
// finding a trail in one cannot establish that a menu route renders it. The page-head
// render test below checks the shared frame, not the complete destination routes.
const MENU_VIEWS: Record<string, string> = {
  "/": "components/views/standing-overview.tsx", "/data-sources": "data-sources/page.tsx", "/explore": "explore/page.tsx",
  "/apps": "apps/page.tsx", "/settings": "settings/page.tsx", "/sync-history": "syncs/daily-syncs-view.tsx",
  "/schedules": "schedules/page.tsx", "/device-exporters": "device-exporters/page.tsx",
  "/connect-an-app": "connect/connect-page.tsx", "/activity": "activity/activity-view.tsx",
  "/webhooks": "webhooks/page.tsx", "/notifications": "notifications/page.tsx",
  "/server-checks": "server-checks/page.tsx", "/search": "search/page.tsx",
};

function inspectSource(file: string, visit: (node: ts.Node) => void, text = readFileSync(file, "utf8")) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  function walk(node: ts.Node) {
    visit(node);
    ts.forEachChild(node, walk);
  }
  walk(source);
}

const ENTRY_FILES = ["page.tsx", "layout.tsx", "template.tsx", "loading.tsx", "error.tsx", "global-error.tsx", "not-found.tsx"];

function menuFiles(href: string, view: string): string[] {
  return [...new Set([
    join(ROOT, view),
    ...[APP, ROOT, join(ROOT, href.slice(1))].flatMap((dir) => ENTRY_FILES.map((name) => join(dir, name)).filter(existsSync)),
  ])];
}

// The pages "For developers" lists are destinations, not menu items: they author their own trail.
// Notifications sits under Settings in the menu, so it carries the same "Settings /" trail as its siblings.
for (const item of [...NAV_ITEMS, SEARCH_DESTINATION].filter((i) => i.href !== "/notifications")) {
  test(`${item.href} menu view, route wrapper and boundaries author no trail`, () => {
    const view = MENU_VIEWS[item.href];
    assert.ok(view, `${item.href} needs coverage`);
    for (const file of menuFiles(item.href, view)) {
      inspectSource(file, (node) => {
        if (!ts.isJsxAttribute(node)) return;
        assert.ok(!["trail", "breadcrumbs"].includes(node.name.getText()), `${item.href}: ${file} has an authored trail`);
      });
    }
  });
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
    ? files(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : []);
}

function assertSharedTrail(file: string, value: ts.Expression | undefined) {
  const forwarded: Record<string, string> = {
    "components/named-page-loading.tsx": "breadcrumbs ? [...breadcrumbs] : undefined",
    "components/titled-detail-loading.tsx": "[...breadcrumbs]",
    "components/row.tsx": "trail",
    "components/record-page.tsx": "trail",
    "settings/remote-access-setting.tsx": "frame.trail",
    "settings/troubleshooting/troubleshooting-checks.tsx": "trail",
  };
  const text = value?.getText() ?? "";
  assert.ok(/^(navTrail|settingsTrail|developersTrail)\(/.test(text) || forwarded[relative(ROOT, file)] === text,
    `${file} must derive its first navigation label from the menu`);
}

function checkTrailInputs(file: string, text?: string) {
  inspectSource(file, (node) => {
    if (ts.isJsxAttribute(node) && ["trail", "breadcrumbs"].includes(node.name.getText())) {
      assertSharedTrail(file, node.initializer && ts.isJsxExpression(node.initializer) ? node.initializer.expression : undefined);
    } else if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && ["trail", "breadcrumbs"].includes(node.name.text)) {
      assertSharedTrail(file, node.initializer);
    }
  }, text);
}

test("all app trails and fixture prop objects derive their first label from navigation", () => {
  for (const file of files(APP)) checkTrailInputs(file);
});

test("a menu rename cannot hide literal JSX or createElement breadcrumb inputs", () => {
  const item = NAV_DESTINATIONS[0];
  assert.ok(item);
  const label = item.label;
  const inputs = [
    `<Page trail={[{ href: "#home", label: ${JSON.stringify(label)} }]} />`,
    `createElement(Page, { breadcrumbs: [{ href: "/", label: ${JSON.stringify(label)} }] })`,
  ];
  try {
    item.label = "Renamed menu label";
    for (const input of inputs) {
      assert.throws(() => checkTrailInputs("fixture.tsx", input), /must derive its first navigation label/);
    }
  } finally {
    item.label = label;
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

// Sweep B row 175: a wrapped trail never leaves a lone "/" at the end of a line; each separator stays with the item after it.
test("the page trail puts each separator inside the item it introduces", async () => {
  const { navTrail } = await import("./navigation-trail.ts");
  const { ThingPage } = await import("./page-kinds.tsx");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const trail = navTrail("/data-sources", { href: "/data-sources/add", label: "Add a data source" }, { label: "Steam" });
  const html = renderToStaticMarkup(createElement(ThingPage, { title: "Steam", trail }));
  const { JSDOM } = await import("jsdom");
  const items = [...new JSDOM(html).window.document.querySelectorAll(".rr-g-page__trail > span")];
  assert.equal(items.length, 3, html);
  assert.equal(items[0]?.querySelector("[aria-hidden]"), null, "the first item has no separator");
  for (const item of items.slice(1)) assert.equal(item.firstElementChild?.textContent, "/", "a later item starts with its separator");
  for (const item of items) assert.notEqual(item.lastElementChild?.getAttribute("aria-hidden"), "true", "no item ends with a separator");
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

test("the shared menu page head does not synthesize a breadcrumb when none is supplied", async () => {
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
