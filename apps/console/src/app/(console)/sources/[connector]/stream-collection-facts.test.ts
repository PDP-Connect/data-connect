// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildRecoveryDemoModel } from "./source-detail-demo-data.ts";
import { StreamCollectionFactsLine } from "./stream-collection-facts.tsx";

// The shared type components compile to classic JSX under the test loader, so they find React on the global.
Object.assign(globalThis, { React });

const REASON = "DataConnect could not finish this yet. The next sync tries again.";

const GAP_REASON_RE = /data-testid="stream-gap-reason"[^>]*>([^<]*)</;
const PENDING_GAPS_COUNT_RE = /data-testid="stream-pending-gaps"[^>]*>([^<]*)</;

function pendingGapsFacts() {
  const facts = [...buildRecoveryDemoModel().collectionFactsByStream.values()].find((entry) => entry.pendingDetailGaps > 0);
  assert.ok(facts, "the atlas demo seeds a stream with pending gaps");
  return facts;
}

function textOf(html: string, pattern: RegExp): string | null {
  return html.replace(/&#x27;/g, "'").match(pattern)?.[1] ?? null;
}

test("a recorded gap reason shows as its own sentence after the pending-gap count", () => {
  const html = renderToStaticMarkup(createElement(StreamCollectionFactsLine, { facts: pendingGapsFacts(), gapReason: REASON }));
  assert.equal(textOf(html, GAP_REASON_RE), REASON);
  const count = textOf(html, PENDING_GAPS_COUNT_RE);
  assert.ok(count && count.length > 0 && !count.includes(REASON), "the count line is not glued to the reason");
});

test("a stream with no recorded gap reason adds nothing after the pending-gap count", () => {
  const html = renderToStaticMarkup(createElement(StreamCollectionFactsLine, { facts: pendingGapsFacts() }));
  assert.equal(textOf(html, GAP_REASON_RE), null);
  assert.ok((textOf(html, PENDING_GAPS_COUNT_RE) ?? "").length > 0, "the pending-gap count shows");
});
