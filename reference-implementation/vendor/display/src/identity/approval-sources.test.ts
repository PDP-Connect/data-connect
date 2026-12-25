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
  approvalAccountRowName,
  approvalTypeCountWords,
  compareApprovalSources,
  groupApprovalSources,
  approvalRowAccounts,
  approvalShortTypeNames,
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
  assert.equal(approvalTypePreview(["A", "B", "C", "D"]), "A\u00a0· B\u00a0· C\u00a0· D");
  assert.equal(approvalTypePreview(["A", "B", "C", "D", "E"]), "A\u00a0· B\u00a0· C\u00a0· D\u00a0· 1\u00a0more");
  assert.equal(approvalTypePreview(["A", "B", "C", "D", "E", "F", "G"]), "A\u00a0· B\u00a0· C\u00a0· D\u00a0· 3\u00a0more");
});

test("a grouped row says its account, and a stand-alone row says its service", () => {
  assert.equal(approvalAccountRowName("Steam", true, ""), "Account");
  assert.equal(approvalAccountRowName("Steam", true, "Personal"), "Personal");
  assert.equal(approvalAccountRowName("Steam", false, "Personal"), "Steam");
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

test("two accounts of one service never read the same, and one account keeps its own words", () => {
  const rows = [
    { key: "a", service: "shop", account: "" },
    { key: "b", service: "shop", account: "" },
    { key: "c", service: "shop", account: "alex@example.com" },
    { key: "d", service: "shop", account: "alex@example.com" },
    { key: "e", service: "mail", account: "" },
    { key: "f", service: "bank", account: "sam@example.com" },
    { key: "g", service: "maps", account: "" },
    { key: "h", service: "maps", account: "laptop" },
  ];
  assert.deepEqual(Object.fromEntries(approvalRowAccounts(rows)), {
    a: "Account 1", b: "Account 2",
    c: "alex@example.com · Account 1", d: "alex@example.com · Account 2",
    e: "", f: "sam@example.com",
    g: "Account", h: "laptop",
  });
});

test("a closed row's type names drop what the row already says: a leading Your and the source's own name", () => {
  assert.deepEqual(
    approvalShortTypeNames("Amazon", ["Your Amazon orders", "Your order line items", "Your Amazon account"]),
    ["Orders", "Order line items", "Account"],
  );
  assert.deepEqual(
    approvalShortTypeNames("Reddit", ["Your saved Reddit items", "Recently played", "Your yearly summary"]),
    ["Saved items", "Recently played", "Yearly summary"],
  );
  // The name is dropped only as its own words, whatever its letters' case and punctuation.
  assert.deepEqual(approvalShortTypeNames("H-E-B", ["Your h-e-b receipts", "Your H-E-Butt notes"]), ["Receipts", "H-E-Butt notes"]);
});

test("the source's name stays where nothing follows it, so no label ends on a preposition", () => {
  assert.deepEqual(approvalShortTypeNames("Slack", ["Files shared in Slack", "Your Slack"]), ["Files shared in Slack", "Slack"]);
});

test("two short names that would read the same in a row are both given in full", () => {
  assert.deepEqual(
    approvalShortTypeNames("Chase", ["Your Chase statements", "Statements", "Your Chase cards"]),
    ["Your Chase statements", "Statements", "Cards"],
  );
});
