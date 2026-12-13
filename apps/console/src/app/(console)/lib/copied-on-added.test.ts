// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { RecordRow, RecordRunRow } from "../components/record-row.tsx";

import { exploreRecordTitle, presentRecordRowDate } from "../explore/explore-presentation.ts";
import { formatAddedDate, recordCopyTimestamp } from "./record-timestamps.ts";

Object.assign(globalThis, { React });

const addedAt = "2026-11-20T12:15:00Z";
const options = { displayAt: addedAt, fallbackLabel: "Nov\u00a020", language: "en-US", now: Date.UTC(2026, 11, 12), showInstant: true, zone: "UTC" } as const;

test("both copy-only placement modes say added, while the same authored instant has no copy label", () => {
  for (const kind of ["added", "saved"] as const) {
    const copy = presentRecordRowDate({ ...options, legacyEventAt: undefined, placement: { at: addedAt, kind } });
    assert.equal(copy.label, "added Nov\u00a020");
    assert.equal(copy.dateTime, addedAt);
  }
  const event = presentRecordRowDate({ ...options, legacyEventAt: undefined, placement: { at: addedAt, kind: "event" } });
  assert.match(event.label ?? "", /^Nov/u);
  assert.doesNotMatch(event.label ?? "", /added/u);
});

test("a copy date cannot name an untitled message as if that is when it happened", () => {
  const record = { connectionDisplayName: "Gmail", displayAt: addedAt, language: options.language, now: options.now, preview: undefined, recordLabel: "Message", recordTitleLabel: undefined, stream: "messages", zone: options.zone };
  // Leave the public title API itself in the fixture, rather than replacing it with a date stub.
  const copy = { ...record, placement: { at: addedAt, kind: "added" } as const };
  assert.equal(exploreRecordTitle(copy), "Message from Gmail");
  assert.equal(exploreRecordTitle(record), "Message from Nov\u00a020");
});

test("the production helper adds exactly one copy label and keeps the reader’s local date", () => {
  assert.equal(formatAddedDate("2026-11-20T01:00:00Z", "America/New_York", "en-US", options.now), "added Nov\u00a019");
  assert.equal(formatAddedDate(addedAt, options.zone, options.language, options.now, "7:15 AM"), "added 7:15 AM");
  assert.equal(formatAddedDate("not a date", options.zone, options.language, options.now), "");
  assert.equal(recordCopyTimestamp({ displayAt: addedAt, displayIsSemantic: false, placement: null }), undefined);
  assert.equal(recordCopyTimestamp({ displayAt: addedAt, displayIsSemantic: true, placement: { at: addedAt, kind: "event" } }), undefined);
});

test("legacy record rows say added only on an explicitly non-semantic fallback", () => {
  const legacy = { ...options, legacyEventAt: undefined, placement: undefined };
  assert.equal(presentRecordRowDate({ ...legacy, displayIsSemantic: false }).label, "added Nov\u00a020");
  assert.doesNotMatch(presentRecordRowDate({ ...legacy, displayIsSemantic: true, legacyEventAt: addedAt }).label ?? "", /added/u);
});

const copiedAt = addedAt;
const date = { language: options.language, now: options.now, zone: options.zone };

test("grouped rows keep the one clock and distinguish an added time from an event", () => {
  const makeEntry = (kind: "event" | "saved"): ExplorerFeedEntry => ({
    connectionId: "gmail-example",
    connectionDisplayName: "Gmail",
    connectorId: "gmail",
    displayAt: copiedAt,
    displayIsSemantic: kind === "event",
    emittedAt: copiedAt,
    placement: { at: copiedAt, kind },
    recordId: "example",
    stream: "messages",
  });

  const clockText = (params: { entry: ExplorerFeedEntry; underDayHeading?: boolean; timeLabel?: string }) => {
    const html = renderToStaticMarkup(React.createElement(RecordRow, { ...date, ...params }));
    return html.match(/<time\b[^>]*>([^<]*)<\/time>/u)?.[1] ?? "";
  };
  const eventClock = clockText({ entry: makeEntry("event"), underDayHeading: true });
  assert.match(eventClock, /^12:15\s+PM$/u);
  assert.equal(clockText({ entry: makeEntry("saved"), underDayHeading: true }), `added ${eventClock}`);
  assert.equal(clockText({ entry: makeEntry("saved"), timeLabel: "a relative fallback" }), "added Nov\u00a020");
});

test("collapsed grouped runs use the same added clock as their rows", () => {
  const render = (copyAt?: string) => renderToStaticMarkup(React.createElement(RecordRunRow, {
    ...date,
    at: copiedAt,
    children: null,
    connectorId: "gmail",
    copyAt,
    label: "3 messages",
    source: "Gmail",
    underDayHeading: true,
  }));
  assert.match(render(), />12:15\s+PM</u);
  assert.match(render(copiedAt), />added 12:15\s+PM</u);
});
