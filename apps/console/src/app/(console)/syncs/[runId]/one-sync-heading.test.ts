// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as React from "react";
import { ThingPage } from "../../components/page-kinds.tsx";
import { oneSyncHeading } from "./one-sync-model.ts";

Object.assign(globalThis, { React });

test("a sync heading renders full service and account, with independent time and punctuation breaks", () => {
  const source = {
    id: "fixture", connector: "mail", name: "Example Mail · casey.reader@example.test",
    presentation: { title: "Example Mail", under: "casey.reader@example.test", line: "Example Mail · casey.reader@example.test" },
  };
  const heading = oneSyncHeading({
    name: source.name, connector: source.connector, connection: source.id,
    currentSource: source, at: "2026-11-07T11:13:00.000Z",
  }, 0, "en-US");
  assert.equal(heading.title, "Example Mail");
  assert.equal(heading.under, "casey.reader@example.test");
  assert.match(heading.time ?? "", / at /);
  const markup = renderToStaticMarkup(createElement(ThingPage, {
    title: heading.line, sourceHeading: true, intro: heading.time,
  }));
  assert.match(markup, /<h1[^>]*><bdi[^>]*>Example Mail · casey\./);
  assert.doesNotMatch(markup, /rr-g-page__source-account/);
  for (const word of ["casey.", "reader@", "example."]) assert.ok(markup.includes(`${word}<wbr`), word);
  assert.match(markup, /class="rr-g-page__intro"/);
  assert.doesNotMatch(markup, /truncate|ellipsis/);
});

test("a sync without a scoped source presentation doesn't infer the account from the clock or another source", () => {
  assert.deepEqual(oneSyncHeading({ connector: "mail", connection: null, name: "Example Mail", at: null }, 0, "en-US"),
    { line: "Example Mail", title: "Example Mail", under: null, time: null });
});
