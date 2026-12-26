// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { buildHref, buildNavigateHref, type NavigateState } from "./explore-navigation.ts";
import { type SearchBackLoop, type SearchBackStep, searchBack } from "./search-back.ts";

/** Runs the loop over given steps and writes down what it does, in order. No clock: waiting only records its length. */
function record(steps: readonly SearchBackStep[], overrides: Partial<SearchBackLoop> = {}) {
  const log: string[] = [];
  const left = [...steps];
  const stop = new AbortController();
  const done = searchBack({
    cursor: "c0",
    onStep: (step) => log.push(`at ${step.searchedBackTo}`),
    read: "fill",
    signal: stop.signal,
    step: async (cursor, read) => {
      log.push(`${read} ${cursor}`);
      const next = left.shift();
      if (!next) throw new Error("asked once too often");
      return next;
    },
    tookMs: 7,
    wait: async (ms) => void log.push(`wait ${ms}`),
    whenVisible: async () => {},
    ...overrides,
  });
  return { done, log, stop };
}

const empty = (cursor: string, tookMs: number): SearchBackStep => ({ added: 0, cursor, searchedBackTo: `date ${cursor}`, tookMs });

test("a search goes on by itself, one request at a time, with a pause as long as the last request", async () => {
  const found = { added: 2, cursor: "c3", searchedBackTo: "date c3", tookMs: 5 };
  const { done, log } = record([empty("c1", 30), empty("c2", 40), found], { read: "next" });
  assert.deepEqual(await done, found);
  assert.deepEqual(log, [
    "wait 7", "next c0", "at date c1",
    "wait 30", "fill c1", "at date c2",
    "wait 40", "fill c2", "at date c3",
  ]);
});

test("it ends at the start of the data, also when nothing was found", async () => {
  const end = { added: 0, cursor: "c1", searchedBackTo: null, tookMs: 5 };
  assert.deepEqual(await record([end]).done, end);
});

test("after Stop, and while the page is hidden, it asks for nothing", async () => {
  let show = () => {};
  const hidden = new Promise<void>((resolve) => {
    show = resolve;
  });
  const { done, log, stop } = record([], { whenVisible: () => hidden });
  await Promise.resolve();
  assert.deepEqual(log, ["wait 7"], "hidden: no request");
  stop.abort();
  show();
  assert.equal(await done, null);
  assert.deepEqual(log, ["wait 7"], "stopped: no request");
});

test("a failed request ends the loop with its error", async () => {
  await assert.rejects(record([]).done, /asked once too often/);
});

const state: NavigateState = {
  connectionIds: [], cursorTrail: ["s1", "s2"], excludeConnectionIds: [], excludeStreams: [], newestFirst: true, order: "newest",
  query: "rent", since: "", snapshotAnchor: null, streams: [], until: "", upcomingTrail: [],
};
const params = (href: string) => Object.fromEntries(new URL(href, "http://x").searchParams);

test("the address keeps the order and the screens; a filled screen replaces the last one", () => {
  assert.deepEqual(params(buildNavigateHref("/explore", state, { appendCursor: "s3" })), { cursors: "s1,s2,s3", q: "rent", search_sort: "recent" });
  assert.deepEqual(params(buildNavigateHref("/explore", state, { replaceCursor: "s2b" })), { cursors: "s1,s2b", q: "rent", search_sort: "recent" });
  assert.deepEqual(params(buildNavigateHref("/explore", state, { peek: "p" })), { cursors: "s1,s2", peek: "p", q: "rent", search_sort: "recent" });
});

test("another word or order starts from the top, and without words there is no search order", () => {
  assert.deepEqual(params(buildNavigateHref("/explore", state, { query: "tax" })), { q: "tax", search_sort: "recent" });
  assert.deepEqual(params(buildNavigateHref("/explore", state, { newestFirst: false })), { q: "rent" });
  assert.deepEqual(params(buildHref("/explore", { newestFirst: true })), {});
});
