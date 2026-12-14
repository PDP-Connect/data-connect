// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";

let fail = false;
let duplicateLabels = false;
let archivedSecond = false;
const cursors: (string | undefined)[] = [];
mock.module("../lib/ref-client.ts", {
  namedExports: {
    listConnectorSummaries: async ({ cursor, sourcesVisibility }: { cursor?: string; sourcesVisibility?: boolean }) => {
      assert.equal(sourcesVisibility, true);
      cursors.push(cursor);
      if (fail && cursor) {
        throw new Error("inventory unavailable");
      }
      return {
        data: [
          {
            connection_id: cursor ? "personal" : "work",
            connector_id: "gmail",
            connector_display_name: "Gmail",
            connection_added_at: cursor ? "2026-12-12T12:00:00Z" : "2026-01-01T12:00:00Z",
            display_name: duplicateLabels ? "Gmail" : cursor ? "Gmail (personal)" : "Gmail (work)",
            ...(archivedSecond && cursor ? { display_name: "gmail", source_visibility: "archived" } : {}),
          },
        ],
        has_more: !cursor,
        next_cursor: cursor ? undefined : "second",
      };
    },
  },
});
const { loadSourceNames } = await import("./load-source-names.ts");
test("account names include every inventory page", async () => {
  assert.deepEqual([...(await loadSourceNames()).values()], ["Gmail · Gmail (work)", "Gmail · Gmail (personal)"]);
  assert.deepEqual(cursors, [undefined, "second"]);
});
test("an incomplete inventory read fails instead of presenting an empty inventory", async () => {
  fail = true;
  await assert.rejects(loadSourceNames(), { message: "inventory unavailable" });
});

test("unnamed accounts share the source list’s added dates across inventory pages", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-15T12:00:00Z") });
  fail = false;
  duplicateLabels = true;
  assert.deepEqual([...(await loadSourceNames()).values()], ["Gmail · added Jan\u00a01", "Gmail · added Dec\u00a012"]);
});

test("a removed data source's kept records stand alone as \"<name> (removed)\" and give the live account no number", async () => {
  archivedSecond = true;
  assert.deepEqual([...(await loadSourceNames()).values()], ["Gmail", "Gmail (removed)"]);
});
