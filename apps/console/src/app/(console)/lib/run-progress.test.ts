// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { getRunProgress, runProgressSentence } from "./run-progress.ts";

const START = Date.parse("2026-12-01T10:00:00Z");
const minutes = (value: number) => value * 60_000;
function report(at: number, stream: string | null, count: unknown, total: unknown, message: string | null = "Working") {
  return { event_type: "run.progress_reported", stream_id: stream, occurred_at: new Date(START + minutes(at)).toISOString(), data: { count, message, total } } as never;
}
const read = (events: never[], at: number, complete = true) => getRunProgress(events, complete, START + minutes(at));

test("the connector's own numbers give the count, the total and the time left at this run's pace", () => {
  const progress = read([report(0, "messages", 1, 1300), report(2, "messages", 125, 1300), report(4, "messages", 240, 1300)], 4);
  assert.deepEqual(progress, { count: 240, total: 1300, minutesLeft: 18 });
  assert.equal(runProgressSentence(progress!), "240 of 1,300, about 18 minutes left.");
});

test("no numbers, one number, or numbers that are not counts say nothing", () => {
  assert.equal(read([], 1), null);
  assert.equal(read([report(0, "messages", undefined, undefined)], 1), null);
  assert.equal(read([report(0, "messages", 40, undefined)], 1), null);
  assert.equal(read([report(0, "messages", "40", "100")], 1), null);
  assert.equal(read([report(0, "messages", -1, 100)], 1), null);
  assert.equal(read([report(0, "messages", 0, 0)], 1), null);
  assert.equal(read([report(0, "messages", 1.5, 3)], 1), null);
});

test("a cut-off timeline holds only the oldest reports, so it says nothing", () => {
  assert.equal(read([report(0, "messages", 1, 1300)], 4, false), null);
});

test("a part that reached its total, or that the sync has left, is not shown as progress", () => {
  assert.equal(read([report(0, "messages", 10, 10)], 1), null);
  assert.equal(read([report(0, "messages", 11, 10)], 1), null);
  assert.equal(read([report(0, "messages", 5, 10), report(1, "custom_gpts", undefined, undefined)], 1), null);
});

test("the server's wait for storage and the connector's debug trace do not hide the numbers", () => {
  const numbers = report(0, "messages", 5, 10);
  assert.equal(read([numbers, report(1, "other", undefined, undefined, null)], 1)?.count, 5);
  assert.equal(read([numbers, report(1, null, undefined, undefined, "trace written to x")], 1)?.count, 5);
  assert.equal(read([numbers, report(1, "messages", undefined, undefined, "Still reading")], 1)?.count, 5);
});

test("no time is given before there is a pace to judge by", () => {
  assert.equal(read([report(0, "messages", 25, 1300)], 5)?.minutesLeft, null, "one report has no pace");
  assert.equal(read([report(0, "accounts", 1, 30), report(5, "accounts", 3, 30)], 5)?.minutesLeft, null, "two items are too few");
  assert.equal(read([report(0, "messages", 1, 1300), report(0.5, "messages", 50, 1300)], 0.5)?.minutesLeft, null, "half a minute is too short");
  assert.equal(runProgressSentence({ count: 1, total: 3, minutesLeft: null }), "1 of 3.");
});

test("the pace is read from this part only, not from an earlier part or an earlier count", () => {
  const list = report(0, "messages", 900, 1000);
  const other = report(1, "projects", 1, 50);
  const events = [list, other, report(10, "messages", 0, 1000), report(12, "messages", 100, 1000)];
  assert.equal(read(events, 12)?.minutesLeft, 18);
  assert.equal(read([list, report(10, "messages", 0, 1000), report(12, "messages", 100, 1000)], 12)?.minutesLeft, 18, "a count that went down starts a new pace");
});

test("a sync that stops reporting shows more time left, and none once it has been quiet for long", () => {
  const events = [report(0, "messages", 1, 1300), report(4, "messages", 240, 1300)];
  assert.ok(read(events, 8)!.minutesLeft! > read(events, 4)!.minutesLeft!);
  assert.deepEqual(read(events, 60), { count: 240, total: 1300, minutesLeft: null });
});

test("hours in which nothing ran are not part of the pace", () => {
  const before = [report(0, "messages", 1, 1300), report(4, "messages", 240, 1300)];
  // Eight hours asleep, then five more items.
  assert.equal(read([...before, report(484, "messages", 245, 1300)], 484)?.minutesLeft, 18);
  // Three hours until the person signed in again, then the same pace.
  assert.equal(read([...before, report(184, "messages", 241, 1300), report(185, "messages", 300, 1300)], 185)?.minutesLeft, 17);
  // Nothing but long gaps: no pace.
  assert.equal(read([report(0, "messages", 1, 1300), report(60, "messages", 240, 1300)], 60)?.minutesLeft, null);
});

test("a clock that was set back does not shorten the time", () => {
  const events = [report(60, "messages", 0, 1000), report(62, "messages", 100, 1000), report(4, "messages", 200, 1000), report(6, "messages", 300, 1000)];
  assert.equal(read(events, 6)?.minutesLeft, 14, "200 items in the four minutes that can be measured");
});

test("a sync that itself takes long steps gives no time", () => {
  // Steps of 2 and 12 minutes in turn, 20 items each: the short steps alone would say 20 minutes for 70.
  const events = [0, 2, 14, 16, 28, 30].map((minute, step) => report(minute, "messages", step * 20, 300));
  assert.equal(read(events, 30)?.minutesLeft, null);
  assert.equal(read(events.slice(0, 4), 16)?.minutesLeft, null);
});

test("a part that goes on without numbers keeps its count but gives no time", () => {
  const events = [report(0, "messages", 1, 50), report(2, "messages", 20, 50), report(3, "messages", undefined, undefined, "Reading attachments")];
  assert.deepEqual(read(events, 4), { count: 20, total: 50, minutesLeft: null });
  assert.equal(read([...events, report(5, "messages", 40, 50)], 5)?.minutesLeft, 1, "new numbers bring the time back");
});

test("a long estimate is said in hours", () => {
  const say = (minutesLeft: number) => runProgressSentence({ count: 1, total: 2, minutesLeft });
  assert.equal(say(0), "1 of 2, less than a minute left.");
  assert.equal(say(1), "1 of 2, about 1 minute left.");
  assert.equal(say(89), "1 of 2, about 89 minutes left.");
  assert.equal(say(170), "1 of 2, about 3 hours left.");
});
