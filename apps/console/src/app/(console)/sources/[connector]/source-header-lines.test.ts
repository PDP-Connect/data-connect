// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { accountPartOfName, sourceHeaderLines } from "./source-header-lines.ts";

test("the title is the source's name, whatever the connection is called", () => {
  assert.equal(sourceHeaderLines({ displayName: "ChatGPT", serviceName: "ChatGPT", sameSourceConnections: 1 }).title, "ChatGPT");
  assert.equal(sourceHeaderLines({ displayName: "Work laptop", serviceName: "ChatGPT", sameSourceConnections: 1 }).title, "ChatGPT");
  assert.equal(sourceHeaderLines({ displayName: "ChatGPT · Work", serviceName: "ChatGPT", sameSourceConnections: 3 }).title, "ChatGPT");
});

test("one connection of a source has no account line", () => {
  assert.equal(sourceHeaderLines({ displayName: "ChatGPT · Work", serviceName: "ChatGPT", sameSourceConnections: 1 }).account, null);
  assert.equal(sourceHeaderLines({ displayName: "ChatGPT · Work", serviceName: "ChatGPT", sameSourceConnections: 0 }).account, null);
});

test("two connections of the same source put the account on the line under the title", () => {
  for (const [displayName, account] of [["ChatGPT · Work", "Work"], ["ChatGPT - Personal", "Personal"], ["ChatGPT: Home", "Home"], ["Work laptop", "Work laptop"]] as const) {
    assert.deepEqual(sourceHeaderLines({ displayName, serviceName: "ChatGPT", sameSourceConnections: 2 }), { account, title: "ChatGPT" }, displayName);
  }
});

test("a connection with no name of its own says nothing under the title", () => {
  for (const displayName of ["ChatGPT", "chatgpt", "  ChatGPT  ", "", "ChatGPT · "]) assert.equal(accountPartOfName(displayName, "ChatGPT"), null, displayName);
});

test("the service's name is dropped only after an explicit separator, never from inside a longer word", () => {
  assert.equal(accountPartOfName("Slackware", "Slack"), "Slackware");
  assert.equal(accountPartOfName("Slack-ware", "Slack"), "Slack-ware");
  assert.equal(accountPartOfName("Slack Work", "Slack"), "Slack Work");
  assert.equal(accountPartOfName("Slack · Work", "Slack"), "Work");
  assert.equal(accountPartOfName("Slack | Work", "Slack"), "Work");
  assert.equal(accountPartOfName("Slack – Work", "Slack"), "Work");
  assert.deepEqual(sourceHeaderLines({ displayName: "Slackware", serviceName: "Slack", sameSourceConnections: 2 }), { account: "Slackware", title: "Slack" });
});

test("an incomplete inventory keeps the saved heading without inventing a separate account line", () => {
  assert.deepEqual(sourceHeaderLines({
    displayName: "Work laptop",
    serviceName: "ChatGPT",
    savedTitle: "ChatGPT · Work laptop",
  }), { title: "ChatGPT · Work laptop", account: null });
});
