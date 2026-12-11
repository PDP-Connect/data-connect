// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { RecordRow } from "../components/record-row.tsx";
import { kindSentence, kindSentenceKey, kindSentencesFor } from "./kind-sentence.ts";
Object.assign(globalThis, { React });

test("a kind's declared name is the sentence, with no verb the data cannot back", () => {
  assert.equal(kindSentence("Your GitHub profile"), "Your GitHub profile");
  assert.equal(kindSentence("Your balances"), "Your balances");
  assert.equal(kindSentence(undefined), null);
  assert.equal(kindSentence("  "), null);
});

test("sentences come from each connector's declared stream names, with no connector special cases", () => {
  const manifests = [{ connector_id: "github", streams: [{ name: "user", display: { label: "Your GitHub profile" } }, { name: "events" }] }];
  const map = kindSentencesFor(manifests as never, [
    { connectorId: "github", stream: "user" }, { connectorId: "github", stream: "events" }, { connectorId: "other", stream: "user" },
  ]);
  assert.deepEqual([...map], [[kindSentenceKey("github", "user"), "Your GitHub profile"]]);
});

const bare = (preview?: ExplorerFeedEntry["preview"]): ExplorerFeedEntry => ({
  connectorId: "github", connectionId: "c1", connectionDisplayName: "GitHub", stream: "user", recordId: "1",
  displayAt: "2026-11-30T12:00:00Z", emittedAt: "2026-11-30T12:00:00Z", displayIsSemantic: true, feedRole: "row", ...(preview ? { preview } : {}),
});
const show = (entry: ExplorerFeedEntry, kindSentenceText?: string) => renderToStaticMarkup(
  React.createElement(RecordRow, { entry, now: Date.parse("2026-11-30T13:00:00Z"), kindSentence: kindSentenceText }),
);

test("a record titled only by its kind shows the kind's sentence; a titled record keeps its title", () => {
  assert.ok(show(bare(), "Your GitHub profile").includes(">Your GitHub profile<"));
  assert.ok(show(bare()).includes(">User<"));
  // The sentence may wrap to a second line: it never carries the one-line trim class.
  assert.ok(!show(bare(), "Your GitHub profile").includes("rr-g-record-name"));
  const titled = show(bare({ kind: "generic", title: "octocat" }), "Your GitHub profile");
  assert.ok(titled.includes(">octocat<") && !titled.includes("Your GitHub profile"));
});
