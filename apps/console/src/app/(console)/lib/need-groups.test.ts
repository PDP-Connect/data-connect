// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { NEED_ORDER, needGroupLine, needGroupNames, needGroupNameSegments } from "./need-groups.ts";
import { emptyKindsLine } from "./source-kind-line.ts";

test("one line per kind of action, with a count", () => {
  assert.equal(needGroupLine("install", 5, false), "5 data sources need installing again.");
  assert.equal(needGroupLine("stopped", 3, true), "3 data sources stopped syncing.");
  assert.equal(needGroupLine("stopped", 3, false), "3 data sources need a sync checked.");
  assert.deepEqual([...NEED_ORDER], ["waiting", "sign_in", "install", "stopped", "collector"]);
});

test("the first three names, then how many more", () => {
  assert.equal(needGroupNames(["GitHub", "Oura"]), "GitHub and Oura");
  assert.equal(needGroupNames(["GitHub", "Oura", "Steam", "Venmo", "Zoom"]), "GitHub, Oura, Steam, and 2 more");
});

test("kinds with nothing in them close under one line", () => {
  assert.equal(emptyKindsLine([]), null);
  assert.equal(emptyKindsLine(["Sessions"]), "Nothing yet in Sessions.");
  assert.equal(emptyKindsLine(["Sessions", "Orders"]), "Nothing yet in Sessions and Orders.");
});

test("the names a group shows are the same names whether they are written as text or as links", () => {
  for (const names of [["GitHub"], ["GitHub", "Oura"], ["GitHub", "Oura", "Steam"], ["GitHub", "Oura", "Steam", "Venmo", "Zoom"]]) {
    const text = needGroupNameSegments(names).map((part) => ("name" in part ? part.name : part.text)).join("");
    assert.equal(text, needGroupNames(names));
  }
  assert.deepEqual(needGroupNameSegments(["GitHub", "Oura"], 3).filter((part) => "name" in part).map((part) => "name" in part ? part.name : ""), ["GitHub", "Oura"]);
  assert.deepEqual(needGroupNameSegments(["GitHub", "Oura", "Steam", "Venmo"], 2).filter((part) => "name" in part).length, 2);
});
