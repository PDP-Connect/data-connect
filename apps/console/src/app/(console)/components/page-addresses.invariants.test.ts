// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A page's address says its name: the Apps page is at /apps and the Activity page is at
 * /activity. They used to be at /grants and /audit, and those addresses are permanent redirects
 * now (next.config.mjs). These checks fail when a link, a menu entry or a folder goes back to the
 * old addresses.
 *
 * `POST /grants/:grantId/revoke` is the authorization server's protocol endpoint, not a page. The
 * console proxies it at that address, so a line that names it (`/revoke`) is allowed.
 */

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { NAV_ITEMS } from "@pdpp/brand-react";
import { dashboardRoutes, sandboxRoutes } from "@pdpp/operator-ui/components/views/routes";

const CONSOLE = fileURLToPath(new URL("..", import.meta.url));
const REPO = fileURLToPath(new URL("../../../../../../", import.meta.url));

test("the menu and the dashboard routes use /apps and /activity", () => {
  const hrefs = NAV_ITEMS.map((item) => item.href);
  assert.ok(hrefs.includes("/apps"), "the menu's Apps entry opens /apps");
  assert.ok(hrefs.includes("/activity"), "the menu's Activity entry opens /activity");
  assert.deepEqual(
    hrefs.filter((href) => href === "/grants" || href === "/audit" || href.startsWith("/grants/") || href.startsWith("/audit/")),
    []
  );

  assert.equal(dashboardRoutes.section.grants, "/apps");
  assert.equal(dashboardRoutes.section.traces, "/activity");
  assert.equal(dashboardRoutes.grant("grant 1"), "/apps/grant%201");
  assert.equal(dashboardRoutes.trace("trace-1"), "/activity/trace-1");
});

test("the sandbox mirror keeps its own grants and traces folders", () => {
  assert.equal(sandboxRoutes.section.grants, "/sandbox/grants");
  assert.equal(sandboxRoutes.section.traces, "/sandbox/traces");
  assert.equal(sandboxRoutes.grant("g1"), "/sandbox/grants/g1");
  assert.equal(sandboxRoutes.trace("t1"), "/sandbox/traces/t1");
});

test("the Apps and Activity pages live in /apps and /activity folders", () => {
  assert.ok(existsSync(join(CONSOLE, "apps/page.tsx")));
  assert.ok(existsSync(join(CONSOLE, "activity/page.tsx")));
  assert.equal(existsSync(join(CONSOLE, "grants")), false, "no console page folder named grants");
  assert.equal(existsSync(join(CONSOLE, "audit")), false, "no console page folder named audit");
});

/** A `/grants` or `/audit` page address: not part of a longer path such as `/v1/grants` or `/_ref/grants`. */
const OLD_PAGE_ADDRESS = /(^|[^a-zA-Z0-9_./-])\/(grants|audit)([^a-zA-Z0-9_-]|$)/;
/** Same, where a template string puts a base before it: `${base}/grants`. */
const OLD_PAGE_ADDRESS_AFTER_BASE = /\}\/(grants|audit)([^a-zA-Z0-9_-]|$)/;

const SOURCE_EXTENSIONS = /\.(?:ts|tsx|mts|js|mjs)$/;
const TEST_FILE = /\.test\.[a-z]+$/;

/** Source the console ships: its app, its public files, and the menu and routes it draws from. */
const SCANNED_ROOTS = [
  join(REPO, "apps/console/src"),
  join(REPO, "apps/console/public"),
  join(REPO, "reference-implementation/vendor/brand-react/src"),
  join(REPO, "reference-implementation/vendor/operator-ui/src"),
];

/** Files that may name an old address, and why. */
const ALLOWED: Record<string, string> = {
  "apps/console/src/proxy.ts": "rewrites the AS grant-revoke protocol endpoint and explains why it keeps that address",
  "apps/console/public/pdpp-dashboard-sw.ts": "maps old addresses in already-stored notifications to the new ones (see dashboard-sw-click.behavior.test.ts)",
  "apps/console/public/pdpp-dashboard-sw.js": "the served transpile of pdpp-dashboard-sw.ts",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" ? [] : sourceFiles(path);
    }
    return SOURCE_EXTENSIONS.test(entry.name) && !TEST_FILE.test(entry.name) ? [path] : [];
  });
}

test("no console source links to /grants or /audit as a page address", () => {
  const found: string[] = [];
  for (const file of SCANNED_ROOTS.flatMap(sourceFiles)) {
    const name = relative(REPO, file);
    if (name in ALLOWED) {
      continue;
    }
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, index) => {
        if (line.includes("/revoke")) {
          return;
        }
        if (OLD_PAGE_ADDRESS.test(line) || OLD_PAGE_ADDRESS_AFTER_BASE.test(line)) {
          found.push(`${name}:${index + 1}: ${line.trim().slice(0, 120)}`);
        }
      });
  }
  assert.deepEqual(found, [], "link to /apps or /activity; the old addresses only redirect (next.config.mjs)");
});
