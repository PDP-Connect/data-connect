// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The grammar stays (GRAMMAR.md). Pages used to size and space themselves, so the look reached a
 * few of them. These checks fail when a page goes back to doing that:
 *
 * - every page is drawn by a page kind (ListPage, ThingPage, TaskPage, CheckPage), or is named
 *   below as exempt (with why) or as not yet moved;
 * - a moved page's own file sets no margin, no font size and no head of its own;
 * - nothing anywhere types a "!" before words or puts an emoji in the page;
 * - what a page reaches does not add margins, font sizes, lists without Row, folds outside the
 *   technical pages, or filled buttons. Where pages still do, the count is written down per page
 *   and may only go down (a ratchet): raise none of them; lower one when you move that page.
 *
 * Mechanical checks of the drawn page (button heights, row heights, the page margin) belong to the
 * scenes tool: see CHECKS-FOR-SCENES in the grammar report.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { APP, appFiles, PATTERNS, pageCounts, pages, usesPageKind } from "./grammar-source.ts";

/** Pages no kind draws, and why. */
const EXEMPT: Record<string, string> = {
  "(console)/connect/static-secret/[connectorId]/status/[connectionId]/page.tsx": "redirect",
  "(console)/grants/bootstrap/page.tsx": "redirect",
  "(console)/sources/deployment/page.tsx": "redirect",
  "(console)/sources/schedules/page.tsx": "redirect",
  "(console)/sources/stream-playground/page.tsx": "redirect",
  "(console)/stream-playground/page.tsx": "developer playground for the remote browser surface",
  "(console)/syncs/[runId]/stream/page.tsx": "live remote browser of a running sync: a full-bleed tool surface",
  "(console)/grants/request/page.tsx": "operator workbench with several forms, not a person's task",
};

/** Pages not moved onto a kind yet. Remove a page from here when it moves; never add one. */
const NOT_YET_MOVED = new Set<string>([
  "(console)/audit/[traceId]/page.tsx",
  "(console)/audit/day/page.tsx",
  "(console)/audit/page.tsx",
  "(console)/audit/technical/page.tsx",
  "(console)/connect/browser-session/[connectorId]/launch/page.tsx",
  "(console)/connect/browser-session/[connectorId]/page.tsx",
  "(console)/connect/manual-upload/[connectorId]/page.tsx",
  "(console)/connect/page.tsx",
  "(console)/connect/provider-auth/[connectorId]/page.tsx",
  "(console)/connect/static-secret/[connectorId]/page.tsx",
  "(console)/connect/status/[connectionId]/page.tsx",
  "(console)/connect/technical/page.tsx",
  "(console)/explore/page.tsx",
  "(console)/grants/[grantId]/page.tsx",
  "(console)/grants/[grantId]/technical/page.tsx",
  "(console)/grants/packages/[packageId]/page.tsx",
  "(console)/grants/packages/page.tsx",
  "(console)/grants/page.tsx",
  "(console)/grants/technical/page.tsx",
  "(console)/page.tsx",
  "(console)/schedules/page.tsx",
  "(console)/search/page.tsx",
  "(console)/sources/[connector]/[stream]/[recordKey]/page.tsx",
  "(console)/sources/[connector]/[stream]/health/page.tsx",
  "(console)/sources/[connector]/[stream]/page.tsx",
  "(console)/sources/[connector]/page.tsx",
  "(console)/sources/[connector]/technical/page.tsx",
  "(console)/sources/add/[connector]/page.tsx",
  "(console)/sources/add/page.tsx",
  "(console)/sources/page.tsx",
  "(console)/sources/technical/history/page.tsx",
  "(console)/syncs/[runId]/page.tsx",
  "(console)/syncs/[runId]/technical/page.tsx",
  "(console)/syncs/day/page.tsx",
  "(console)/syncs/page.tsx",
  "consent/page.tsx",
]);

/**
 * What each page and the files it reaches still do for themselves today:
 * [own spacing utilities, own font sizes, lists without Row, folds outside technical pages, filled buttons].
 * The ratchet: a count may go down, never up. A page missing here has a budget of zero for all five.
 */
const BUDGET: Record<string, readonly [number, number, number, number, number]> = {
  "(console)/audit/[traceId]/page.tsx": [23, 11, 1, 3, 0],
  "(console)/audit/day/page.tsx": [6, 4, 1, 0, 1],
  "(console)/audit/page.tsx": [15, 6, 1, 0, 1],
  "(console)/audit/technical/page.tsx": [16, 9, 1, 0, 0],
  "(console)/connect/browser-session/[connectorId]/launch/page.tsx": [13, 9, 0, 1, 0],
  "(console)/connect/browser-session/[connectorId]/page.tsx": [32, 22, 0, 2, 0],
  "(console)/connect/manual-upload/[connectorId]/page.tsx": [67, 41, 0, 2, 1],
  "(console)/connect/page.tsx": [12, 6, 0, 0, 1],
  "(console)/connect/provider-auth/[connectorId]/page.tsx": [12, 9, 0, 1, 0],
  "(console)/connect/static-secret/[connectorId]/page.tsx": [32, 22, 0, 2, 0],
  "(console)/connect/status/[connectionId]/page.tsx": [29, 11, 1, 1, 1],
  "(console)/connect/technical/page.tsx": [44, 33, 4, 0, 1],
  "(console)/deployment/page.tsx": [5, 8, 1, 2, 0],
  "(console)/deployment/provider-apps/page.tsx": [6, 4, 0, 0, 0],
  "(console)/deployment/technical/page.tsx": [53, 29, 2, 1, 3],
  "(console)/deployment/tokens/page.tsx": [1, 0, 0, 0, 5],
  "(console)/deployment/tokens/technical/page.tsx": [41, 24, 0, 0, 0],
  "(console)/device-exporters/page.tsx": [49, 26, 0, 0, 1],
  "(console)/event-subscriptions/[subscriptionId]/page.tsx": [1, 0, 0, 0, 1],
  "(console)/event-subscriptions/page.tsx": [1, 0, 0, 0, 1],
  "(console)/explore/page.tsx": [7, 4, 0, 8, 0],
  "(console)/grants/[grantId]/page.tsx": [32, 12, 3, 0, 6],
  "(console)/grants/[grantId]/technical/page.tsx": [3, 1, 0, 0, 0],
  "(console)/grants/approvals/[approvalId]/page.tsx": [24, 10, 0, 0, 2],
  "(console)/grants/packages/[packageId]/page.tsx": [31, 20, 2, 1, 2],
  "(console)/grants/packages/page.tsx": [10, 7, 1, 0, 0],
  "(console)/grants/page.tsx": [18, 10, 1, 0, 10],
  "(console)/grants/request/page.tsx": [37, 31, 0, 3, 2],
  "(console)/grants/technical/page.tsx": [35, 14, 1, 0, 0],
  "(console)/notifications/page.tsx": [49, 25, 2, 1, 3],
  "(console)/page.tsx": [52, 26, 1, 0, 0],
  "(console)/privacy/page.tsx": [6, 1, 0, 1, 0],
  "(console)/schedules/page.tsx": [46, 22, 0, 1, 7],
  "(console)/search/page.tsx": [19, 17, 1, 0, 0],
  "(console)/settings/packages/page.tsx": [12, 9, 0, 1, 2],
  "(console)/settings/page.tsx": [38, 28, 0, 0, 9],
  "(console)/settings/remote-access/page.tsx": [120, 86, 0, 0, 35],
  "(console)/settings/sign-in/page.tsx": [36, 24, 0, 0, 12],
  "(console)/settings/technical/page.tsx": [120, 86, 0, 0, 35],
  "(console)/sources/[connector]/[stream]/[recordKey]/page.tsx": [17, 7, 0, 3, 0],
  "(console)/sources/[connector]/[stream]/health/page.tsx": [29, 21, 4, 2, 0],
  "(console)/sources/[connector]/[stream]/page.tsx": [53, 28, 3, 1, 0],
  "(console)/sources/[connector]/page.tsx": [246, 205, 5, 13, 7],
  "(console)/sources/[connector]/technical/page.tsx": [248, 206, 5, 13, 7],
  "(console)/sources/add/[connector]/page.tsx": [30, 18, 0, 1, 3],
  "(console)/sources/add/page.tsx": [16, 6, 0, 0, 1],
  "(console)/sources/page.tsx": [9, 7, 1, 2, 1],
  "(console)/sources/technical/history/page.tsx": [35, 21, 1, 5, 2],
  "(console)/stream-playground/page.tsx": [72, 46, 0, 1, 14],
  "(console)/syncs/[runId]/page.tsx": [151, 73, 3, 3, 5],
  "(console)/syncs/[runId]/stream/page.tsx": [69, 45, 0, 1, 14],
  "(console)/syncs/[runId]/technical/page.tsx": [130, 66, 2, 1, 4],
  "(console)/syncs/day/page.tsx": [26, 7, 3, 0, 1],
  "(console)/syncs/page.tsx": [20, 6, 2, 0, 1],
  "consent/page.tsx": [2, 30, 0, 3, 3],
  "design-system/page.tsx": [0, 1, 1, 0, 10],
};

const KEYS = ["ownSpacing", "ownFontSize", "listWithoutRow", "fold", "filledButtons"] as const;

test("every page is drawn by a page kind, or is named as exempt or not yet moved", () => {
  const unnamed = pages().filter((page) => !usesPageKind(page) && !(page in EXEMPT) && !NOT_YET_MOVED.has(page));
  assert.deepEqual(unnamed, [], "draw these pages with ListPage, ThingPage, TaskPage or CheckPage");
});

test("the not-yet-moved list only shrinks: a page that now uses a kind leaves it", () => {
  const moved = [...NOT_YET_MOVED].filter((page) => usesPageKind(page));
  assert.deepEqual(moved, [], "these pages use a page kind now: remove them from NOT_YET_MOVED");
  const gone = [...NOT_YET_MOVED].filter((page) => !pages().includes(page));
  assert.deepEqual(gone, [], "these pages no longer exist: remove them from NOT_YET_MOVED");
});

/** Moved pages whose own file still holds drawn parts of its own, and why. Shrinks only. */
const PAGE_FILE_NOT_CLEAN: Record<string, string> = {
  "(console)/deployment/tokens/technical/page.tsx": "a technical page whose file holds its own panels (setup card, flow inspector); not split yet",
};

test("a moved page's own file sets no margin, font size or head of its own", () => {
  const offenders: string[] = [];
  for (const page of pages().filter((page) => usesPageKind(page) && !page.startsWith("design-system/") && !(page in PAGE_FILE_NOT_CLEAN))) {
    const source = readFileSync(join(APP, page), "utf8");
    if ((source.match(PATTERNS.ownSpacing) ?? []).length) offenders.push(`${page}: margin, padding or gap utility`);
    if ((source.match(PATTERNS.ownFontSize) ?? []).length) offenders.push(`${page}: font size`);
    if (/<PageHeader\b|<h1\b|\bmax-w-\d|\bmx-auto\b/.test(source)) offenders.push(`${page}: its own head or page width`);
  }
  assert.deepEqual(offenders, []);
  const clean = Object.keys(PAGE_FILE_NOT_CLEAN).filter((page) => {
    const source = readFileSync(join(APP, page), "utf8");
    return !(source.match(PATTERNS.ownSpacing) ?? []).length && !(source.match(PATTERNS.ownFontSize) ?? []).length;
  });
  assert.deepEqual(clean, [], "these page files are clean now: remove them from PAGE_FILE_NOT_CLEAN");
});

test('no text starts with a typed "!" and no page carries an emoji', () => {
  const offenders: string[] = [];
  for (const file of appFiles()) {
    const source = readFileSync(file, "utf8");
    if ((source.match(PATTERNS.bang) ?? []).length) offenders.push(`${relative(APP, file)}: "!" before words (use StateMark)`);
    if ((source.match(PATTERNS.emoji) ?? []).length) offenders.push(`${relative(APP, file)}: emoji (use a line icon)`);
  }
  assert.deepEqual(offenders, []);
});

test("what each page reaches adds no more margins, font sizes, lists without Row, folds or filled buttons than its budget", () => {
  const over: string[] = [];
  const under: string[] = [];
  for (const page of pages()) {
    const counts = pageCounts(page);
    const budget = BUDGET[page] ?? [0, 0, 0, 0, 0];
    KEYS.forEach((key, index) => {
      const allowed = budget[index] ?? 0;
      if (counts[key] > allowed) over.push(`${page}: ${key} ${counts[key]} > ${allowed}`);
      if (counts[key] < allowed) under.push(`${page}: ${key} ${counts[key]} < ${allowed}`);
    });
  }
  assert.deepEqual(over, [], "a page drew something itself that a shape draws: use the shape");
  assert.deepEqual(under, [], "a page improved: lower its budget to the new count so it cannot slip back");
});

test("a page with no budget has at most one filled button and no fold", () => {
  const offenders = pages()
    .filter((page) => !(page in BUDGET))
    .flatMap((page) => {
      const counts = pageCounts(page);
      return [
        ...(counts.filledButtons > 1 ? [`${page}: ${counts.filledButtons} filled buttons`] : []),
        ...(counts.fold > 0 ? [`${page}: a fold outside Technical details`] : []),
      ];
    });
  assert.deepEqual(offenders, []);
});
