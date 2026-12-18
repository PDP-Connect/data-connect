// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Invariants for the route-level loading states (report 4, 2026-06-01).
 *
 * The owner reported that heavy dashboard pages had no Next.js route-level
 * loading state. These structural assertions pin that every server-read
 * dashboard segment ships a `loading.tsx`, that the loading UI reuses the
 * shared `RecordroomShellWithPalette` (stable chrome, no bespoke layout), and that the
 * shared skeleton stays lightweight (a single `animate-pulse`, an accessible
 * live region) so a loading state never becomes a second source of slowness.
 *
 * The list was widened in report 6 (2026-06-02, ri-console-stability-performance)
 * to cover the remaining server-read segments (grants, traces,
 * event-subscriptions, schedules, device-exporters, deployment) that previously
 * painted a blank frame while their reference reads resolved.
 *
 * Widened again in ri-dashboard-health-resilience-v1 to cover the last
 * force-dynamic, data-heavy segments that still painted a blank frame: the
 * Records Explorer (`explore`), global `search`, single-record detail, single
 * stream coverage/health, and single-trace detail.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const DASHBOARD = fileURLToPath(new URL("..", import.meta.url));

const LOADING_FILES = [
  "data-sources/loading.tsx",
  "data-sources/[connector]/loading.tsx",
  "sync-history/loading.tsx",
  "sync-history/[runId]/loading.tsx",
  "apps/loading.tsx",
  "activity/loading.tsx",
  "webhooks/loading.tsx",
  "schedules/loading.tsx",
  "device-exporters/loading.tsx",
  "server-checks/loading.tsx",
  "explore/loading.tsx",
  "search/loading.tsx",
  "data-sources/[connector]/[stream]/[recordKey]/loading.tsx",
  "data-sources/[connector]/[stream]/health/loading.tsx",
  "activity/[traceId]/loading.tsx",
  "settings/loading.tsx",
  "settings/password-and-sign-in/loading.tsx",
  "settings/data-source-updates/loading.tsx",
  "settings/remote-access/loading.tsx",
  "settings/troubleshooting/loading.tsx",
  "server-checks/access-for-scripts-and-tools/loading.tsx",
  "server-checks/sign-in-apps-for-data-sources/loading.tsx",
  "notifications/loading.tsx",
  "privacy/loading.tsx",
  "connect-an-app/loading.tsx",
  "data-sources/add/loading.tsx",
  "data-sources/add/[connector]/loading.tsx",
] as const;

const DASHBOARD_SHELL_RE = /RecordroomShellWithPalette/;
// Any relative depth up to the dashboard `components/` directory (one to four
// `../` hops, since the deepest covered segment is sources/[connector]/[stream]/…).
// Data sources and Sync history use their own skeletons (the page header and rows of the real page).
const SHARED_SKELETON_IMPORT_RE = /from "(?:(?:\.\.\/)+components\/route-loading\.ts|\.\.\/(?:sources\/sources-loading|syncs\/sync-history-loading)-skeleton\.tsx|(?:\.\.\/)+components\/titled-detail-loading\.tsx|(?:\.\.\/)+components\/named-page-loading\.tsx)/;
const ROLE_STATUS_RE = /role="status"/;
const ARIA_BUSY_RE = /aria-busy="true"/;
const ARIA_HIDDEN_RE = /aria-hidden/;
const ANIMATE_PULSE_RE = /animate-pulse/;

test("every high-value sources/runs surface ships a route-level loading.tsx", () => {
  for (const rel of LOADING_FILES) {
    assert.ok(existsSync(`${DASHBOARD}${rel}`), `missing loading state: ${rel}`);
  }
});

test("each loading.tsx renders inside the shared Recordroom shell for stable chrome", async () => {
  const sources = await Promise.all(LOADING_FILES.map((rel) => readFile(`${DASHBOARD}${rel}`, "utf8")));
  for (const [index, rel] of LOADING_FILES.entries()) {
    const src = sources[index] as string;
    assert.match(src, DASHBOARD_SHELL_RE, `${rel} must reuse RecordroomShellWithPalette`);
    assert.match(src, SHARED_SKELETON_IMPORT_RE, `${rel} must use the shared skeleton`);
  }
});

test("the shared skeleton is lightweight and accessible", async () => {
  const src = await readFile(`${DASHBOARD}components/route-loading.tsx`, "utf8");
  // A polite live region announces what is loading.
  assert.match(src, ROLE_STATUS_RE);
  assert.match(src, ARIA_BUSY_RE);
  // Decorative placeholder bars are hidden from assistive tech.
  assert.match(src, ARIA_HIDDEN_RE);
  // Exactly one animation primitive — the pulse — no bespoke motion framework.
  assert.match(src, ANIMATE_PULSE_RE);
});

// The titled detail skeleton (source page, run page) is also a shared skeleton: same
// accessibility and weight rules as the plain one. Its outline matching the real page
// (trail, title bar) is pinned in titled-detail-loading.test.tsx and by the scenes
// loading-outline check; this file only guards that every loading.tsx uses a shared skeleton.
test("the titled detail skeleton is built on the shared loading frame and stays light", async () => {
  const src = await readFile(`${DASHBOARD}components/titled-detail-loading.tsx`, "utf8");
  assert.match(src, /<LoadingRegion label=\{label\}>/);
  assert.match(src, ARIA_HIDDEN_RE);
  assert.match(src, ANIMATE_PULSE_RE);
});

// A screen reader hears the page's own name, never a word the finished page does not use.
const INTERNAL_LOADING_NAME_RE = /label="(?:grants|device exporters|event subscriptions|deployment status)"/;
test("no loading screen announces an internal name", async () => {
  const sources = await Promise.all(LOADING_FILES.map((rel) => readFile(`${DASHBOARD}${rel}`, "utf8")));
  for (const [index, rel] of LOADING_FILES.entries()) {
    assert.doesNotMatch(sources[index] as string, INTERNAL_LOADING_NAME_RE, rel);
  }
});
