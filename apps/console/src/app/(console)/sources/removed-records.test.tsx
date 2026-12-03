// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { RemovedConnectionService } from "../lib/removed-connection-records-model.ts";
import {
  removedRecordLabel,
  removedRecordsLine,
  storageRemovedLine,
} from "../lib/removed-connection-records-model.ts";

Object.assign(globalThis, { React });

mock.module(new URL("./removed-records-actions.ts", import.meta.url).href, {
  namedExports: {
    deleteRemovedRecordsAction: async () => ({ ok: true }),
    keepRemovedRecordsAction: async () => ({ ok: true }),
  },
});

const amazon: RemovedConnectionService = {
  connectionCount: 12,
  connectionIds: [],
  connectorId: "amazon",
  displayName: "Amazon",
  kept: false,
  recordCount: 8815,
};
const spotify: RemovedConnectionService = {
  connectionCount: 1,
  connectionIds: [],
  connectorId: "spotify",
  displayName: null,
  kept: false,
  recordCount: 1,
};

async function render(services: readonly RemovedConnectionService[]) {
  const { RemovedRecords } = await import("./removed-records.tsx");
  return renderToStaticMarkup(createElement(RemovedRecords, { services }));
}

test("the Data sources line names the records, the service and the connections, with the three actions", async () => {
  const html = await render([amazon]);
  assert.match(html, /8,815 records from 12 Amazon connections you removed are still stored\./);
  assert.match(html, />Look at them</);
  assert.match(html, />Keep</);
  assert.match(html, />Delete</);
  assert.match(html, /href="\/explore\/removed\?service=amazon"/);
});

test("nothing is drawn when no records outlived a connection", async () => {
  assert.equal(await render([]), "");
});

test("one line per service, singular words for one", async () => {
  const html = await render([amazon, spotify]);
  assert.equal(html.match(/data-testid="removed-records-line"/g)?.length, 2);
  assert.match(html, /1 record from 1 Spotify connection you removed is still stored\./);
});

test("after Keep the line is quiet: the records are kept, Keep is gone, Look at them and Delete stay", async () => {
  const html = await render([{ ...amazon, kept: true }]);
  assert.match(html, /8,815 records from 12 Amazon connections you removed are kept\./);
  assert.doesNotMatch(html, />Keep</);
  assert.match(html, />Look at them</);
  assert.match(html, />Delete</);
});

test("Look at them labels records as from a removed connection, never the live source", () => {
  assert.equal(removedRecordLabel(amazon), "From an Amazon connection you removed");
  assert.equal(removedRecordLabel(spotify), "From a Spotify connection you removed");
  assert.doesNotMatch(removedRecordLabel(amazon), /^Amazon$/);
});

test("a service no longer registered still gets a readable name", () => {
  assert.equal(removedRecordsLine({ ...spotify, connectorId: "goodreads" }), "1 record from 1 Goodreads connection you removed is still stored.");
});

test("the storage line appears only when the count is above zero", () => {
  assert.equal(
    storageRemovedLine({ connectionCount: 20, recordCount: 8833 }),
    "Includes 8,833 records from 20 connections that no longer exist."
  );
  assert.equal(storageRemovedLine({ connectionCount: 1, recordCount: 1 }), "Includes 1 record from 1 connection that no longer exists.");
  assert.equal(storageRemovedLine({ connectionCount: 0, recordCount: 0 }), null);
  assert.equal(storageRemovedLine(null), null);
});
