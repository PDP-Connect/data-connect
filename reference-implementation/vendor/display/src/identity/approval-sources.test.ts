// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalSourceCount,
  approvalSourceMatchWords,
  approvalSourceMatches,
  approvalSourceSearchFrom,
  approvalTypeCount,
  approvalTypePreview,
  dataSourceIcon,
  approvalTypeCountWords,
  compareApprovalSources,
  groupApprovalSources,
} from "./approval-sources.ts";
import { countOfWords } from "../text/plain-words.ts";

test("account names with numbers sort by number, not by digit", () => {
  const names = ["Library 10", "Library 2", "Library 1", "Library 21", "Library 3"];
  const sorted = names.map(accountName => ({ serviceName: "Steam", accountName })).sort(compareApprovalSources);
  assert.deepEqual(sorted.map(row => row.accountName), ["Library 1", "Library 2", "Library 3", "Library 10", "Library 21"]);
});

test("sources sort by service first, then account", () => {
  const rows = [
    { serviceName: "Steam", accountName: "Library 2" },
    { serviceName: "Chase", accountName: null },
    { serviceName: "Steam", accountName: "Library 1" },
  ];
  assert.deepEqual(rows.sort(compareApprovalSources).map(row => `${row.serviceName}/${row.accountName ?? ""}`), ["Chase/", "Steam/Library 1", "Steam/Library 2"]);
});

test("grouping keeps first-seen service order and member order", () => {
  const rows = [{ id: "a", s: "x" }, { id: "b", s: "y" }, { id: "c", s: "x" }];
  assert.deepEqual(groupApprovalSources(rows, row => row.s).map(group => group.map(row => row.id)), [["a", "c"], ["b"]]);
});

test("counts say ticked of offered, with the singular for one offered type", () => {
  assert.equal(approvalTypeCount(0, 5), "0 of 5 types of data");
  assert.equal(approvalTypeCount(2, 5), "2 of 5 types of data");
  assert.equal(approvalTypeCount(1, 1), "1 of 1 type of data");
  assert.equal(approvalTypeCount(1200, 1500), "1,200 of 1,500 types of data");
  assert.equal(approvalSourceCount(1), "1 data source");
  assert.equal(approvalSourceCount(34), "34 data sources");
  assert.equal(approvalSourceMatches(3, 34), "3 of 34 data sources match");
});

test("a closed chooser row names up to four types as labels, then N more", () => {
  assert.equal(approvalTypePreview([]), "");
  assert.equal(approvalTypePreview(["Orders"]), "Orders");
  assert.equal(approvalTypePreview(["A", "B", "C", "D"]), "A · B · C · D");
  assert.equal(approvalTypePreview(["A", "B", "C", "D", "E"]), "A · B · C · D · 1 more");
  assert.equal(approvalTypePreview(["A", "B", "C", "D", "E", "F", "G"]), "A · B · C · D · 3 more");
});

test("the shared data-source icon is the source's own glyph, from either shape", () => {
  assert.equal(dataSourceIcon({}), null);
  assert.equal(dataSourceIcon({ icon: { svg: "  " }, iconSvg: null }), null);
  assert.deepEqual(dataSourceIcon({ iconSvg: "<svg/>" }), { svg: "<svg/>", kind: undefined, color: undefined, backgroundColor: undefined });
  assert.equal(dataSourceIcon({ icon: { svg: "<svg id=\"a\"/>", color: "#123456" }, iconSvg: "<svg/>" })?.color, "#123456");
});

test("a decided approval shows a longer list before it needs a search box", () => {
  assert.equal(approvalSourceSearchFrom(false), 8);
  assert.equal(approvalSourceSearchFrom(true), 12);
});

test("the part-of-whole count runs on its own, because the server-drawn page puts its source into its script", () => {
  const ofWords = new Function(`return ${countOfWords.toString()}`)() as typeof countOfWords;
  assert.equal(ofWords(2, 5, approvalTypeCountWords.forms, "en-US", approvalTypeCountWords.tail), approvalTypeCount(2, 5));
  assert.equal(ofWords(1, 1, approvalTypeCountWords.forms, "en-US", approvalTypeCountWords.tail), "1 of 1 type of data");
  assert.equal(ofWords(3, 34, approvalSourceMatchWords.forms, "en-US", approvalSourceMatchWords.tail), approvalSourceMatches(3, 34));
  assert.equal(approvalSourceMatches(1, 1), "1 of 1 data source matches");
});
