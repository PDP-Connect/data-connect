// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { AppAccess } from "../lib/ref-client.ts";
import { groupGrantAccessByApp } from "./app-access.ts";

let fail = false;
let duplicateLabels = false;
let unnamedFirst = false;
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
            connection_added_at: cursor ? "2026-12-12T12:00:00Z" : "2026-01-02T02:00:00Z",
            display_name: duplicateLabels || (unnamedFirst && !cursor) ? "Gmail" : cursor ? "Gmail (personal)" : "Gmail (work)",
            ...(archivedSecond && cursor ? { display_name: "gmail", source_visibility: "archived" } : {}),
          },
        ],
        has_more: !cursor,
        next_cursor: cursor ? undefined : "second",
      };
    },
  },
});
mock.module("../history/server-day.ts", {
  namedExports: { readPersonDateSettings: async () => ({ language: "en-US", zone: "America/Chicago" }) },
});
const { loadSourceNames } = await import("./load-source-names.ts");
test("account names include every inventory page", async () => {
  assert.deepEqual([...(await loadSourceNames()).values()], ["Gmail · Gmail (work)", "Gmail · Gmail (personal)"]);
  assert.deepEqual(cursors, [undefined, "second"]);
});
test("an app that reads only the unnamed account still gets its added date", async () => {
  unnamedFirst = true;
  try {
    const names = await loadSourceNames();
    const app: AppAccess = {
      client_id: "notes",
      client_name: "Notes",
      return_host: null,
      return_host_from: "client_id",
      returns_to_this_computer: false,
      domain_control_verified: false,
      reads_last_7_days: 0,
      sources: [{
        source: { kind: "connector", id: "gmail", connector_id: "gmail", connection_id: "work" },
        kinds: ["messages"],
        in_force: true,
        first_issued_at: "2026-01-01T12:00:00Z",
        expires_at: null,
        stopped_at: null,
        stopped_reason: null,
        last_read_at: null,
        grant_ids: ["grant"],
        active_grant_ids: ["grant"],
        package_ids: [],
      }],
    };
    const [view] = groupGrantAccessByApp([app], Date.now(), [], names);
    assert.equal(view?.sourceAccess.length, 1);
    assert.match(view?.sourceAccess[0]?.name ?? "", /^Gmail, added Jan\s1(?:,\s2026)?$/u);
    assert.equal(names.get("personal"), "Gmail · Gmail (personal)");
  } finally {
    unnamedFirst = false;
  }
});
test("an incomplete inventory read fails instead of presenting an empty inventory", async () => {
  fail = true;
  await assert.rejects(loadSourceNames(), { message: "inventory unavailable" });
});

test("unnamed accounts use the same numbered labels across inventory pages", async () => {
  fail = false;
  duplicateLabels = true;
  assert.deepEqual([...(await loadSourceNames()).values()], ["Gmail · Account 1", "Gmail · Account 2"]);
});

test("a removed data source's kept records stand alone as \"<name> (removed)\" and give the live account no number", async () => {
  archivedSecond = true;
  assert.deepEqual([...(await loadSourceNames()).values()], ["Gmail", "Gmail (removed)"]);
});
