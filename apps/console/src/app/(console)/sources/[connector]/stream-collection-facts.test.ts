// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildRecoveryDemoModel } from "./source-detail-demo-data.ts";
import { StreamCollectionFactsLine } from "./stream-collection-facts.tsx";

const REASON = "We couldn't finish this item yet, so we'll try it again on the next run";

const PENDING_GAPS_LINE_RE = /data-testid="stream-pending-gaps"[^>]*>([^<]*)</;

function pendingGapsFacts() {
  const facts = [...buildRecoveryDemoModel().collectionFactsByStream.values()].find((entry) => entry.pendingDetailGaps > 0);
  assert.ok(facts, "the atlas demo seeds a stream with pending gaps");
  return facts;
}

function pendingGapsText(html: string): string {
  const [, text = ""] = html.replace(/&#x27;/g, "'").match(PENDING_GAPS_LINE_RE) ?? [];
  return text;
}

test("a stream with a gap reason shows it with its pending-gap count", () => {
  const html = renderToStaticMarkup(createElement(StreamCollectionFactsLine, { facts: pendingGapsFacts(), gapReason: REASON }));
  assert.ok(pendingGapsText(html).includes(REASON), `reason missing from: ${pendingGapsText(html)}`);
});

test("a stream without a gap reason shows only its pending-gap count", () => {
  const html = renderToStaticMarkup(createElement(StreamCollectionFactsLine, { facts: pendingGapsFacts() }));
  assert.ok(pendingGapsText(html).length > 0, "the pending-gap count shows");
  assert.equal(pendingGapsText(html).includes(REASON), false);
});
