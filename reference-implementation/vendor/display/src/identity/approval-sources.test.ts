// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalSourceCount,
  approvalSourceMatches,
  approvalSourceSearchFrom,
  approvalTypeCount,
  compareApprovalSources,
  groupApprovalSources,
} from "./approval-sources.ts";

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

test("a decided approval shows a longer list before it needs a search box", () => {
  assert.equal(approvalSourceSearchFrom(false), 8);
  assert.equal(approvalSourceSearchFrom(true), 12);
});

test("the two count words run on their own, because the server-drawn page puts their source into its script", () => {
  const typeCount = new Function(`return ${approvalTypeCount.toString()}`)() as typeof approvalTypeCount;
  const matches = new Function(`return ${approvalSourceMatches.toString()}`)() as typeof approvalSourceMatches;
  assert.equal(typeCount(2, 5), approvalTypeCount(2, 5));
  assert.equal(typeCount(1, 1), "1 of 1 type of data");
  assert.equal(matches(3, 34), approvalSourceMatches(3, 34));
});
