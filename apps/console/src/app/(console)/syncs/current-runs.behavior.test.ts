// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";

mock.module("server-only", { exports: {} });
interface Page {
  data: unknown[];
  has_more: boolean;
  next_cursor?: string | null;
}
let pages: Array<Page | Error> = [];
let calls = 0;
const queries: Array<Record<string, unknown>> = [];
mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, {
  exports: {
    listRuns: (query: Record<string, unknown>) => {
      queries.push(query);
      const page = pages[calls];
      calls += 1;
      return page instanceof Error ? Promise.reject(page) : Promise.resolve(page);
    },
  },
});
const modules = import("./current-runs.ts");
const sources = [{ id: "cin_a", name: "Practice source" }] as never;
const notReadLog = /running syncs not read: Error: Running syncs could not be read completely/;
const reset = (next: Array<Page | Error>) => {
  pages = next;
  calls = 0;
  queries.length = 0;
};

test("a failed running-syncs read returns null and logs, so the history can still show", async () => {
  const { currentRunsOrUnread } = await modules;
  const warn = mock.method(console, "warn", () => undefined);
  reset([{ data: [], has_more: true, next_cursor: null }]);
  assert.equal(await currentRunsOrUnread(sources), null);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), notReadLog);
  warn.mock.restore();
});

test("a good read returns the running syncs", async () => {
  const { currentRunsOrUnread } = await modules;
  reset([
    {
      data: [
        {
          run_id: "r1",
          status: "in_progress",
          connector_instance_id: "cin_a",
          first_at: "2026-12-02T00:00:00Z",
          needs_input: false,
        },
      ],
      has_more: false,
    },
  ]);
  assert.deepEqual(
    (await currentRunsOrUnread(sources))?.map((row) => row.name),
    ["Practice source"]
  );
});

test("navigation control flow is not swallowed", async () => {
  const { currentRunsOrUnread } = await modules;
  const redirect = Object.assign(new Error("redirect"), { digest: "NEXT_REDIRECT;replace;/login;307;" });
  reset([redirect]);
  await assert.rejects(currentRunsOrUnread(sources), (error) => error === redirect);
});

test("a cursor that repeats or cycles leaves the list unread instead of reading forever", async () => {
  const { currentRunsOrUnread } = await modules;
  const warn = mock.method(console, "warn", () => undefined);
  const live = { data: [], has_more: true };
  reset([{ ...live, next_cursor: "c1" }, { ...live, next_cursor: "c1" }, { ...live, next_cursor: "c1" }]);
  assert.equal(await currentRunsOrUnread(sources), null);
  assert.equal(calls, 2, "a repeated cursor stops after the page that repeats it");
  reset([{ ...live, next_cursor: "c1" }, { ...live, next_cursor: "c2" }, { ...live, next_cursor: "c1" }, { ...live, next_cursor: "c2" }]);
  assert.equal(await currentRunsOrUnread(sources), null);
  assert.equal(calls, 3, "a cycle stops at the first cursor seen before");
  reset(Array.from({ length: 30 }, (_, index) => ({ ...live, next_cursor: `c${index}` })));
  assert.equal(await currentRunsOrUnread(sources), null);
  assert.equal(calls, 20, "the walk has a page budget");
  warn.mock.restore();
});

const run = (id: string) => ({ run_id: id, status: "in_progress", connector_instance_id: "cin_a", first_at: "2026-12-02T00:00:00Z", needs_input: false });

test("a two-page read passes the cursor on and keeps the runs from both pages", async () => {
  const { currentRunsOrUnread } = await modules;
  reset([{ data: [run("r1")], has_more: true, next_cursor: "c1" }, { data: [run("r2")], has_more: false, next_cursor: null }]);
  assert.deepEqual((await currentRunsOrUnread(sources))?.map(row => row.id), ["r1", "r2"]);
  assert.equal(queries[0]?.cursor, undefined);
  assert.equal(queries[1]?.cursor, "c1");
});

test("more pages with an empty cursor is unread, not an empty list", async () => {
  const { currentRunsOrUnread } = await modules;
  const warn = mock.method(console, "warn", () => undefined);
  reset([{ data: [], has_more: true, next_cursor: "" }]);
  assert.equal(await currentRunsOrUnread(sources), null);
  warn.mock.restore();
});
