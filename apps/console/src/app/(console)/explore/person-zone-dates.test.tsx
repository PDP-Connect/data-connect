// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { RecordRow } from "../components/record-row.tsx";
import { exploreRecordRow, exploreRecordTime, exploreRecordTitle } from "./explore-presentation.ts";
import { madeDate } from "../deployment/tokens/token-model.ts";
import { dayLabel, personDate, personDay } from "../history/day-cut.ts";
import { ViewerZoneRecordRows } from "../components/viewer-zone-record-rows.tsx";
import { ConnectionConfirmation } from "../sources/[connector]/connection-confirmation.tsx";
import { recordDateLabel, sourceDateLabel } from "../sources/[connector]/source-dates.ts";

Object.assign(globalThis, { React });

// These tests run with the server in UTC (see run-test), the case that exposed the fault:
// a record saved at 23:00 on Dec 4 in a US zone is already Dec 5 in UTC.
const SAVED = "2026-12-05T04:00:00Z"; // 20:00\u00a0Dec\u00a04 in Los Angeles, 23:00\u00a0Dec\u00a04 in New York
const NOW = Date.parse("2026-12-05T06:00:00Z");
const LOS_ANGELES = "America/Los_Angeles";
const NEW_YORK_OFFSET = -300;

const entry = (displayAt: string): ExplorerFeedEntry =>
  ({
    connectionDisplayName: "Gmail",
    connectionId: "cin_1",
    connectorId: "gmail",
    displayAt,
    displayIsSemantic: false,
    emittedAt: displayAt,
    kind: "generic",
    preview: { kind: "generic" },
    recordId: "r1",
    stream: "threads",
  }) as unknown as ExplorerFeedEntry;

test("a record with no name is dated on the person's own day, not the server's", () => {
  const base = { displayAt: SAVED, stream: "threads" };
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), ...base, zone: LOS_ANGELES }), "Thread from Dec\u00a04");
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), ...base, zone: NEW_YORK_OFFSET }), "Thread from Dec\u00a04");
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), ...base, zone: "UTC" }), "Thread from Dec\u00a05");
});

test("an older record's date is on the person's own day", () => {
  const old = "2026-11-20T04:00:00Z";
  assert.equal(exploreRecordTime(old, NOW, LOS_ANGELES, "en-US"), "Nov\u00a019");
  assert.equal(exploreRecordRow(entry(old), NOW, LOS_ANGELES, "en-US").time, "Nov\u00a019");
  assert.equal(exploreRecordRow(entry(SAVED), NOW, LOS_ANGELES, "en-US").title, "Thread from Dec\u00a04");
});

test("a record row on Home, Explore and a source page names the record on the person's day", () => {
  const html = renderToStaticMarkup(
    React.createElement(RecordRow, { language: "en-US", entry: entry(SAVED), now: NOW, underDayHeading: true, zone: LOS_ANGELES })
  );
  assert.match(html, />Thread from Dec\u00a04</);
  assert.doesNotMatch(html, /Dec\u00a05/);
});

test("one day function: a named zone, a fixed offset and the day text all agree", () => {
  assert.equal(personDay(SAVED, LOS_ANGELES), "2026-12-04");
  assert.equal(personDay(SAVED, NEW_YORK_OFFSET), "2026-12-04");
  assert.equal(personDay(SAVED, "UTC"), "2026-12-05");
  assert.equal(personDate(SAVED, LOS_ANGELES, "en-US", NOW), "Dec\u00a04");
  // A named zone follows the season: the same wall time is one hour apart in summer and winter.
  assert.equal(personDay("2026-07-05T06:30:00Z", LOS_ANGELES), "2026-07-04");
  assert.equal(personDay("2026-12-05T07:30:00Z", LOS_ANGELES), "2026-12-04");
  assert.equal(personDay("2026-12-05T08:30:00Z", LOS_ANGELES), "2026-12-05");
});

test("a key's made-on date is the person's day", () => {
  assert.equal(madeDate(SAVED, LOS_ANGELES, "en-US", NOW), "Made\u00a0Dec\u00a04");
  assert.equal(madeDate("not a date", LOS_ANGELES, "en-US"), "Time not available");
});

test("a data source's newest record is 'today' on the person's day, not UTC's", () => {
  const now = Date.parse("2026-12-05T02:00:00Z"); // 18:00\u00a0Dec\u00a04 in Los Angeles; Dec\u00a05 in UTC
  const earlierThatDay = "2026-12-04T09:00:00Z"; // 01:00\u00a0Dec\u00a04 in Los Angeles
  assert.equal(recordDateLabel(earlierThatDay, LOS_ANGELES, "en-US", now), "today");
  assert.equal(recordDateLabel(earlierThatDay, "UTC", "en-US", now), "yesterday");
  assert.equal(recordDateLabel("2026-12-03T20:00:00Z", LOS_ANGELES, "en-US", now), "yesterday");
});

test("a record dated today stays today for a viewer west of UTC, however late in UTC it is", () => {
  const now = Date.parse("2026-12-08T18:00:00Z"); // 10:00 on Dec\u00a08 in Los Angeles
  assert.equal(recordDateLabel("2026-12-08", LOS_ANGELES, "en-US", now), "today");
  assert.equal(recordDateLabel("2026-12-07", LOS_ANGELES, "en-US", now), "yesterday");
});

test("a padded stored day still reads as its day", () => {
  const now = Date.parse("2026-12-08T18:00:00Z");
  assert.equal(sourceDateLabel(" 2026-12-08 ", LOS_ANGELES, "en-US", now), "today");
  assert.equal(sourceDateLabel("not a date", LOS_ANGELES, "en-US", now), "Time not available");
});

test("a record row's relative time follows the person's language, not the server's", () => {
  const now = Date.parse("2026-12-08T18:00:00Z");
  const html = renderToStaticMarkup(React.createElement(RecordRow, { entry: entry("2026-12-05T18:00:00Z"), language: "de-DE", now, zone: "UTC" }));
  assert.match(html, /vor 3 Tagen/);
});

test("a confirmed-on date in the technical details is the person's day", () => {
  const html = renderToStaticMarkup(
    React.createElement(ConnectionConfirmation, { language: "en-US",
      acknowledgeConnectionLossAction: () => undefined,
      acknowledgedLoss: null,
      confirmCoverageHorizonAction: () => undefined,
      connectionId: "cin_1",
      latestKnownGaps: [],
      pendingHorizons: [
        {
          basis: "provider_stated",
          confirmedAt: "2026-08-20T04:00:00Z",
          confirmedBy: "Alex",
          connectorInstanceId: "cin_1",
          earliestAvailable: "2021-04-03",
          horizonId: "h1",
          note: null,
          reason: "provider_retention_policy",
          stream: "messages",
          supersededAt: null,
          supersededByHorizonId: null,
        },
      ],
      zone: LOS_ANGELES,
    } as never)
  );
  assert.match(html, /Aug\u00a019(?:, 2026)?\b/);
  assert.doesNotMatch(html, /Aug\u00a020\b/);
  // A date written without a time is a day already: it never moves.
  assert.match(html, /Apr\u00a03,\u00a02021/);
  assert.equal(personDate("2021-04-03", LOS_ANGELES, "en-US", NOW), "Apr\u00a03,\u00a02021");
});

test("'Yesterday' is the calendar day before today, also just after a clock change", () => {
  // 00:30 on Monday 9 Mar 2026 in Los Angeles, the morning after the spring change (a 23-hour Sunday).
  const justAfterMidnight = Date.parse("2026-03-09T07:30:00Z");
  assert.equal(personDay(justAfterMidnight, LOS_ANGELES), "2026-03-09");
  assert.equal(dayLabel("2026-03-09", LOS_ANGELES, "en-US", justAfterMidnight), "Today");
  assert.equal(dayLabel("2026-03-08", LOS_ANGELES, "en-US", justAfterMidnight), "Yesterday");
  assert.notEqual(dayLabel("2026-03-07", LOS_ANGELES, "en-US", justAfterMidnight), "Yesterday");
  // The same on the autumn change (a 25-hour Sunday): 00:30 on Monday 2 Nov 2026.
  const autumn = Date.parse("2026-11-02T08:30:00Z");
  assert.equal(dayLabel("2026-11-01", LOS_ANGELES, "en-US", autumn), "Yesterday");
  assert.equal(dayLabel("2026-10-31", LOS_ANGELES, "en-US", autumn), "Saturday, October\u00a031");
});

test("the first paint of the read-record rows is on the day the server used, not UTC", () => {
  // A render on the server has no browser: it shows the zone it was handed.
  const rows = (zone: string | number) =>
    renderToStaticMarkup(React.createElement(ViewerZoneRecordRows, { now: NOW, records: [entry(SAVED)], zone }));
  assert.match(rows(LOS_ANGELES), />Thread from Dec\u00a04</);
  assert.doesNotMatch(rows(LOS_ANGELES), /Dec\u00a05/);
  assert.match(rows("UTC"), />Thread from Dec\u00a05</);
});

test("under a day heading a row shows the time alone, in the person's clock style", () => {
  const at = "2026-11-20T18:42:00Z";
  const us = renderToStaticMarkup(
    React.createElement(RecordRow, { language: "en-US", entry: entry(at), now: NOW, underDayHeading: true, zone: 0 })
  );
  assert.match(us, /6:42\sPM/);
  // The title itself names the day ("Thread from Nov 20"); the time cell must not repeat it.
  assert.equal(us.match(/Nov\s20|20\sNov/g)?.length, 1);
  const gb = renderToStaticMarkup(
    React.createElement(RecordRow, { language: "en-GB", entry: entry(at), now: NOW, underDayHeading: true, zone: 0 })
  );
  assert.match(gb, /18:42/);
  assert.equal(gb.match(/Nov\s20|20\sNov/g)?.length, 1);
  assert.doesNotMatch(gb, /PM/);
});
