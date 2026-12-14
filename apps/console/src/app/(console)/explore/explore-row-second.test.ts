// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { exploreAccountLabel, exploreRecordSecond, exploreRecordTitle } from "./explore-presentation.ts";

const plain = { connectionDisplayName: null, preview: undefined, recordLabel: undefined, stream: "owned_games" } as const;

test("Explore keeps the shared source name", () => {
  assert.equal(exploreAccountLabel("Gmail - ada@example.com", "gmail"), "Gmail · ada@example.com");
  assert.equal(exploreAccountLabel("Gmail", "gmail"), undefined);
  assert.equal(exploreAccountLabel(null, "gmail"), undefined);
  assert.equal(exploreAccountLabel("Work mail", "gmail"), "Work mail");
});

test("a row names its account only when the caller passes one", () => {
  assert.equal(exploreRecordSecond(plain, { hideKind: true }), undefined);
  assert.equal(exploreRecordSecond(plain, { account: "ada@example.com", hideKind: true }), "ada@example.com");
});

test("a row never repeats its title on the second line", () => {
  // A record with no text of its own is titled "<Kind> from <date>"; the kind is not said twice.
  assert.equal(exploreRecordSecond(plain), undefined);
});

test("the row does not repeat its snippet when the snippet supplies its title", () => {
  const entry = {
    ...plain,
    stream: "messages",
    preview: { kind: "message", author: "ada@example.test", body: "Hello there", titleFallback: { bodyFirstLine: "Hello there", titleRoleDeclared: true } },
  } as const;
  // The snippet is the title, so it is not repeated; who it is from still leads the second line.
  assert.equal(exploreRecordSecond(entry, { hideKind: true }), "ada@example.test");
});

test("who a record is from comes first, then kind, then source, on every surface", () => {
  const entry = {
    connectionDisplayName: "Gmail",
    preview: { kind: "message", author: "Cedar Workshop", body: "See you Saturday", title: "Workshop hours" },
    recordLabel: "Messages",
    stream: "messages",
  } as const;
  assert.equal(exploreRecordSecond(entry, { account: "Gmail" }), "Cedar Workshop · Messages · Gmail");
  // A type's page already says the kind and the source.
  assert.equal(exploreRecordSecond(entry, { hideKind: true }), "Cedar Workshop");
  // A title that already names the sender does not repeat them.
  const fromTitle = {
    ...entry,
    preview: { kind: "message", author: "Cedar Workshop", titleFallback: { bodyFirstLine: "", titleRoleDeclared: true, actor: "Cedar Workshop" } },
  } as const;
  assert.equal(exploreRecordSecond(fromTitle, { account: "Gmail" }), "Messages · Gmail");
});

test("a declared sender can name an untitled record only when it reads as a name", () => {
  const entry = {
    ...plain,
    stream: "messages",
    language: "en-US",
    preview: {
      kind: "message",
      declaredAuthor: { who: "other", name: "550e8400 e29b 41d4 a716" },
      titleFallback: { actor: "raw-id", bodyFirstLine: "See you Saturday", titleRoleDeclared: true },
    },
  } as const;
  assert.equal(exploreRecordTitle(entry), "See you Saturday");
  assert.equal(exploreRecordTitle({ ...entry, preview: { ...entry.preview, declaredAuthor: { who: "other", name: "Cedar Workshop" } } }), "From Cedar Workshop");
});

test("an opaque legacy sender does not appear on a titled record row", () => {
  for (const author of ["550e8400-e29b-41d4-a716", "acct:12345678", "12345678", "<b>Alice</b>"]) {
    const entry = {
      ...plain,
      stream: "messages",
      preview: { kind: "message", title: "Workshop hours", author },
    } as const;
    assert.equal(exploreRecordSecond(entry, { account: "Gmail" }), "Messages · Gmail", author);
  }
});
