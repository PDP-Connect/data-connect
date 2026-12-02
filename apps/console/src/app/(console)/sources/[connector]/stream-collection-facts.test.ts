// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildRecoveryDemoModel } from "./source-detail-demo-data.ts";
import { StreamCollectionFactsLine } from "./stream-collection-facts.tsx";

const GAP_REASON_TESTID_RE = /data-testid="stream-gap-reason"/;
const NO_GAP_REASON_RE = /stream-gap-reason/;
const REASON = "We couldn't finish this item yet, so we'll try it again on the next run";

function firstFacts() {
  const [facts] = buildRecoveryDemoModel().collectionFactsByStream.values();
  assert.ok(facts, "the atlas demo seeds collection facts");
  return facts;
}

test("a stream with a gap reason shows it under the kind's collection facts", () => {
  const html = renderToStaticMarkup(createElement(StreamCollectionFactsLine, { facts: firstFacts(), gapReason: REASON }));
  assert.match(html, GAP_REASON_TESTID_RE);
  assert.ok(html.replace(/&#x27;/g, "'").includes(REASON));
});

test("a stream without a gap reason shows no gap-reason line", () => {
  const html = renderToStaticMarkup(createElement(StreamCollectionFactsLine, { facts: firstFacts() }));
  assert.doesNotMatch(html, NO_GAP_REASON_RE);
});
