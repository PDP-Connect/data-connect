// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";

let fail = false;
let duplicateLabels = false;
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
            display_name: duplicateLabels ? "Gmail" : cursor ? "Gmail (personal)" : "Gmail (work)",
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
  assert.deepEqual([...(await loadSourceNames()).values()], ["Gmail (work)", "Gmail (personal)"]);
  assert.deepEqual(cursors, [undefined, "second"]);
});
test("an incomplete inventory read fails instead of presenting an empty inventory", async () => {
  fail = true;
  await assert.rejects(loadSourceNames(), { message: "inventory unavailable" });
});

test("unnamed accounts share the source list’s account ordinals across inventory pages", async () => {
  fail = false;
  duplicateLabels = true;
  assert.deepEqual([...(await loadSourceNames()).values()], ["Gmail · Account 2", "Gmail · Account 1"]);
});
