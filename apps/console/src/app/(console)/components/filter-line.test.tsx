// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FilterLine } from "./filter-line.tsx";

(globalThis as { React?: typeof React }).React = React;

const fields = [
  { kind: "search", label: "Search", name: "q", placeholder: "ID", value: "abc" },
  { kind: "select", label: "State", name: "status", options: [{ label: "Active", value: "issued" }], placeholder: "Any" },
] as const;

test("a filter line has every field and exactly one Apply", () => {
  const html = renderToStaticMarkup(<FilterLine action="/x" clearHref="/x" fields={[...fields]} keep={{ demo: "atlas" }} />);
  assert.equal(html.match(/>Apply</g)?.length, 1);
  assert.match(html, /name="q"/);
  assert.match(html, /name="status"/);
  assert.match(html, /type="hidden" name="demo" value="atlas"/);
  assert.match(html, />Clear</);
});

test("with nothing set there is no Clear", () => {
  const html = renderToStaticMarkup(<FilterLine action="/x" clearHref="/x" fields={[{ ...fields[0], value: undefined }]} />);
  assert.doesNotMatch(html, />Clear</);
});
