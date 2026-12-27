// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { closeBrowser, launchBrowser, openShippedPage } from "../explore/compiled-console-css.harness.ts";
import { RecordRow, RecordRunRow } from "./record-row.tsx";
Object.assign(globalThis, { React });

const NOW = Date.parse("2026-12-05T12:00:00Z");
const entry = (id: string, title?: string) =>
  ({ connectionDisplayName: "Mail", connectionId: "mail", connectorId: "gmail", displayAt: "2026-12-05T10:00:00Z", emittedAt: "2026-12-05T10:00:00Z", feedRole: "row", recordId: id, sourceName: "Mail", stream: "messages", preview: { kind: "titled", ...(title ? { title } : {}) } }) as ExplorerFeedEntry;
const members = ["m1", "m2", "m3", "m4"].map((id) => entry(id));

/** The list as Explore draws it while the selection is on member `selected` (or on nothing, -1): the run is held open only then. */
function list(selected: number): string {
  return renderToStaticMarkup(React.createElement("div", null,
    React.createElement(RecordRow, { language: "en-US", entry: entry("before", "Named before"), now: NOW, zone: 0 }),
    React.createElement(RecordRunRow, { language: "en-US", at: members[0]!.displayAt, connectorId: "gmail", label: "4 messages from Mail", now: NOW, zone: 0, open: selected >= 0 ? true : undefined, source: "Mail",
      children: members.map((member) => React.createElement(RecordRow, { language: "en-US", entry: member, key: member.recordId, now: NOW, zone: 0 })) }),
    React.createElement(RecordRow, { language: "en-US", entry: entry("after", "Named after"), now: NOW, zone: 0 })));
}

test("selection that moves into a closed run opens it: the run row stays put, and every arrow step lands on a visible, focusable record", async () => {
  const browser = await launchBrowser();
  try {
    let summaryTop: number | undefined;
    // -1 is the resting state: nothing selected, the run closed. Then four arrow steps down through the run.
    for (const selected of [-1, 0, 1, 2, 3]) {
      const page = await openShippedPage(browser, list(selected), { width: 412 });
      try {
        // A string, not a function: the test runner's transform injects helpers a page cannot resolve.
        const state = (await page.evaluate(`(() => {
          const summary = document.querySelector(".rr-g-run > button");
          const rows = [...document.querySelectorAll(".rr-g-run__records > a.rr-g-row")];
          const visible = (el) => { const r = el.getBoundingClientRect(); return r.height > 0 && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) !== null && el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); };
          const focusable = (el) => { el.focus(); return document.activeElement === el; };
          return { summaryTop: summary.getBoundingClientRect().top, open: summary.getAttribute("aria-expanded") === "true", rows: rows.map((el) => ({ visible: visible(el), focusable: focusable(el) })) };
        })()`)) as { open: boolean; rows: { focusable: boolean; visible: boolean }[]; summaryTop: number };
        summaryTop ??= state.summaryTop;
        assert.equal(state.summaryTop, summaryTop, `the run row does not jump when selection is on ${selected}`);
        assert.equal(state.open, selected >= 0);
        if (selected >= 0) {
          assert.equal(state.rows.length, 4);
          assert.deepEqual(state.rows[selected], { focusable: true, visible: true }, `record ${selected} can be seen and focused`);
        } else {
          assert.ok(state.rows.every((row) => !row.visible && !row.focusable), "a closed run shows and focuses none of its records");
        }
      } finally { await page.close(); }
    }
  } finally { await closeBrowser(browser); }
});
