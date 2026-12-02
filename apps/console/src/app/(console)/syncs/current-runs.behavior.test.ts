// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
mock.module("server-only", { exports: {} });
type Page = { data: unknown[]; has_more: boolean; next_cursor?: string | null };
let pages: Array<Page | Error> = [];
const seen: Array<Record<string, unknown>> = [];
mock.module(new URL("../lib/ref-client.ts", import.meta.url).href, { exports: { listRuns: async (query: Record<string, unknown>) => {
  seen.push(query);
  const page = pages[seen.length - 1];
  if (page instanceof Error) throw page;
  return page;
} } });
const modules = import("./current-runs.ts");
const run = (id: string, status = "in_progress") => ({ run_id: id, status, connector_instance_id: "cin_a", first_at: "2026-12-02T00:00:00Z", needs_input: false });
const sources = [{ id: "cin_a", name: "Practice source" }] as never;
const reset = (next: Array<Page | Error>) => { pages = next; seen.length = 0; };

test("running syncs follow the cursor to the last page", async () => {
  const { currentRuns } = await modules;
  reset([{ data: [run("r1")], has_more: true, next_cursor: "c1" }, { data: [run("r2"), run("r3", "succeeded")], has_more: false }]);
  const runs = await currentRuns(sources);
  assert.deepEqual(runs.map(row => row.id), ["r1", "r2"]);
  assert.equal(seen[1]?.cursor, "c1");
  assert.equal(runs[0]?.name, "Practice source");
});

test("a page that says more without a cursor is an error, and so is a cursor that does not advance", async () => {
  const { currentRuns } = await modules;
  reset([{ data: [], has_more: true, next_cursor: null }]);
  await assert.rejects(currentRuns(sources), /could not be read completely/);
  reset([{ data: [run("r1")], has_more: true, next_cursor: "c1" }, { data: [run("r1")], has_more: true, next_cursor: "c1" }]);
  await assert.rejects(currentRuns(sources), /could not be read completely/);
});

test("history still loads when the running-now read fails, and the failure is logged", async () => {
  const { currentRunsOrNone } = await modules;
  const warn = mock.method(console, "warn", () => undefined);
  reset([{ data: [], has_more: true, next_cursor: null }]);
  assert.deepEqual(await currentRunsOrNone(sources), []);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /running syncs not read: Error: Running syncs could not be read completely/);
  warn.mock.restore();
});

test("navigation control flow is not swallowed by the running-now fallback", async () => {
  const { currentRunsOrNone } = await modules;
  const redirect = Object.assign(Error("redirect"), { digest: "NEXT_REDIRECT;replace;/login;307;" });
  reset([redirect]);
  await assert.rejects(currentRunsOrNone(sources), error => error === redirect);
});
