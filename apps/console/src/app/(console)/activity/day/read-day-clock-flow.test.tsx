// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import type { AppReadEntry } from "../../lib/ref-client.ts";
import { ReadDayRows } from "./read-day-rows.tsx";

Object.assign(globalThis, { React });

function read(id: string, at: string, records: number, shape: AppReadEntry["shape"] = "search"): AppReadEntry {
  return {
    id, trace_id: id, at, client_id: "invented-app", shape,
    source_id: null, source_kind: null, connection_id: null,
    record_kind: null, records, metric: null, refused: false, reason: null,
  };
}

function renderedRows(rows: AppReadEntry[], zone: string, offset: number) {
  const dom = new JSDOM(renderToStaticMarkup(
    <ReadDayRows rows={rows} sources={[]} zone={zone} offset={offset} language="en-US" />,
  ));
  try {
    return [...dom.window.document.querySelectorAll("li")].map(li => ({
      text: li.querySelector("p")?.textContent,
      time: li.querySelector("span")?.textContent,
    }));
  } finally {
    dom.window.close();
  }
}

test("read-day row clocks follow the named zone across a daylight-saving jump", () => {
  // A fall-back offset from a later visit cannot label both these retained reads.
  const rows = [
    read("after-jump", "2026-03-08T10:01:00Z", 2, "search"),
    read("before-jump", "2026-03-08T09:59:00Z", 3, "record_list"),
  ];
  assert.deepEqual(renderedRows(rows, "America/Los_Angeles", -480).map(row => row.time), [
    "3:01\u00a0AM", "1:59\u00a0AM",
  ]);
});

test("a grouped read line keeps the newest instant even when the local clock repeats", () => {
  // Same read shape, newest first. The clock went backward between the reads:
  // the newest instant is 1:15 standard time, the older is 1:45 daylight time.
  const rows = [
    read("newer", "2026-11-01T09:15:00Z", 2),
    read("older", "2026-11-01T08:45:00Z", 3),
    read("earlier-different", "2026-11-01T08:30:00Z", 1, "record_list"),
  ];
  const displayed = renderedRows(rows, "America/Los_Angeles", -480);
  assert.equal(displayed.length, 2);
  assert.equal(displayed[0]?.time, "1:15\u00a0AM");
  assert.match(displayed[0]?.text ?? "", /5 results · 2\u00a0times/);
  assert.equal(displayed[1]?.time, "1:30\u00a0AM");
  assert.equal(rows[0]?.at, "2026-11-01T09:15:00Z", "display grouping must not change its input");
});
