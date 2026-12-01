// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { amazon, chase, installed } from "./add-flow-fixtures.ts";
import { buildAddSourceList } from "./add-source-list-model.ts";
import { AddSourceList } from "./add-source-list.tsx";

Object.assign(globalThis, { React });

const model = buildAddSourceList({
  catalog: [amazon, chase],
  catalogTransientlyUnavailable: false,
  existingAccountsUnavailable: false,
  existingConnectionIds: { chase: ["first", "second"] },
  lifecycleFor: (entry) => installed(entry.connectorKey),
});

test("a matching active search still offers Clear search", () => {
  const html = renderToStaticMarkup(React.createElement(AddSourceList, { model, query: "Amazon" }));
  assert.match(html, /add-source-list/);
  assert.match(html, />Clear search</);
});

test("service rows show method and existing account count with an explicit add action", () => {
  const html = renderToStaticMarkup(React.createElement(AddSourceList, { model, query: "" }));
  assert.match(html, />Sign in</);
  assert.match(html, />2 connected</);
  assert.match(html, /href="\/sources\/add\/chase"[^>]*>Add another account</);
  assert.doesNotMatch(html, />Clear search</);
});
