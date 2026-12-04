// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { humanizeFieldLabel } from "@pdpp/display";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { homeRecordRows } from "../components/views/new-records.tsx";
import { exploreRecordRow, exploreRecordSecond, exploreRecordTitle } from "./explore-presentation.ts";

const DAY = "2026-12-04T10:00:00Z";
const gmail = JSON.parse(readFileSync(new URL("../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/gmail/manifest.json", import.meta.url), "utf8"));
const thread = (data: Record<string, unknown>) => ({
  connector_id: "gmail", connector_instance_id: "mail", stream: "threads", record_key: "t1", object: "timeline_record" as const,
  emitted_at: DAY, semantic_time: DAY, data: { id: "t1", message_count: 1, last_message_date: DAY, ...data },
});
const present = (data: Record<string, unknown>) => presentTimelineRecords([thread(data)], [], { listConnectorManifests: async () => [gmail] } as never).then(([entry]) => entry!);

test("a declared title wins over every other text the record carries", async () => {
  const entry = await present({ subject: "Lease renewal", name: "Someone", description: "Longer words" });
  assert.equal(exploreRecordTitle(entry), "Lease renewal");
});

test("without a declared title the first human text names the record: title, subject, name, description, then the body", () => {
  const field = (name: string, value: string) => ({ label: humanizeFieldLabel(name), name, value });
  const title = (preview: ExplorerFeedEntry["preview"]) => exploreRecordTitle({ displayAt: DAY, preview, stream: "threads" });
  const all = [field("description", "Third"), field("name", "Second"), field("subject", "First"), field("id", "unrelated")];
  assert.equal(title({ kind: "generic", fields: all }), "First");
  assert.equal(title({ kind: "generic", fields: all.filter(item => item.name !== "subject") }), "Second");
  assert.equal(title({ kind: "generic", fields: all.slice(0, 1) }), "Third");
  assert.equal(title({ kind: "message", body: "\n  Hello Alex  \nNext line" }), "Hello Alex");
  // Trimmed, and a long text stops at a readable length.
  assert.equal(title({ kind: "generic", fields: [field("subject", "   padded   ")] }), "padded");
  assert.ok(title({ kind: "generic", fields: [field("subject", "word ".repeat(80))] }).length <= 120);
  // Text that is not words does not name a record: placeholders, ids, numbers, lists, one long unbroken token.
  for (const value of ["(no subject)", "g-user_id", "145", '["a","b"]', "a1b2c3d4e5f6".repeat(5)]) {
    assert.equal(title({ kind: "generic", fields: [field("subject", value), field("name", "Fallback name")] }), "Fallback name");
  }
});

test("a record is never titled by its kind: a thread whose subject is empty is named from its date", async () => {
  const entry = await present({ subject: "" });
  assert.equal(exploreRecordTitle(entry), "Thread from Dec 4, 2026");
  assert.equal(exploreRecordRow(entry).title, "Thread from Dec 4, 2026");
  const kinds = new Set(["threads", "messages", "owned_games", "user", "balances", "message_bodies"].flatMap(stream => [
    humanizeFieldLabel(stream), humanizeFieldLabel(stream).toLowerCase(),
  ]));
  for (const stream of ["threads", "messages", "owned_games", "user", "balances", "message_bodies"]) {
    for (const preview of [undefined, { kind: "generic" as const }, { kind: "event" as const, title: "(no subject)" }, { kind: "generic" as const, title: "  " }]) {
      const title = exploreRecordTitle({ connectionDisplayName: "Source", displayAt: DAY, preview, stream });
      assert.ok(!kinds.has(title), `${stream}: ${title}`);
    }
  }
});

test("the last resort says the date, else the source, else that the record is untitled", () => {
  assert.equal(exploreRecordTitle({ connectionDisplayName: "Gmail", displayAt: DAY, stream: "threads" }), "Thread from Dec 4, 2026");
  assert.equal(exploreRecordTitle({ connectionDisplayName: "Gmail", stream: "threads" }), "Thread from Gmail");
  assert.equal(exploreRecordTitle({ connectionDisplayName: "Gmail", displayAt: "not a date", stream: "threads" }), "Thread from Gmail");
  assert.equal(exploreRecordTitle({ stream: "threads" }), "Untitled record");
  // An authored singular name is used as written; a stream name is made singular.
  assert.equal(exploreRecordTitle({ displayAt: DAY, recordLabel: "Email", stream: "messages" }), "Email from Dec 4, 2026");
  assert.equal(exploreRecordTitle({ displayAt: DAY, stream: "message_bodies" }), "Message body from Dec 4, 2026");
  assert.equal(exploreRecordTitle({ displayAt: DAY, stream: "activities" }), "Activity from Dec 4, 2026");
});

test("a title built from the kind leaves the second line to the source; a title from the record's text keeps the kind there", () => {
  const dated = { connectionDisplayName: "Gmail", displayAt: DAY, stream: "threads" };
  assert.equal(exploreRecordSecond(dated, { account: "Gmail" }), "Gmail");
  const named = { connectionDisplayName: "Gmail", preview: { kind: "generic" as const, title: "Lease renewal" }, stream: "threads" };
  assert.equal(exploreRecordSecond(named, { account: "Gmail" }), "Threads · Gmail");
});

const entry = (connection: string, index: number, day = "2026-12-04"): ExplorerFeedEntry => ({
  connectorId: connection, connectionId: connection, connectionDisplayName: connection, stream: "threads", recordId: `${connection}-${index}`,
  displayAt: `${day}T${String(12 - index).padStart(2, "0")}:00:00Z`, emittedAt: `${day}T12:00:00Z`, displayIsSemantic: true, feedRole: "row",
  preview: { kind: "generic", title: `${connection} ${index}` },
});

test("Home shows at most two records per source per day, whichever source is busy", () => {
  const mail = Array.from({ length: 5 }, (_, index) => entry("mail", index));
  const chat = Array.from({ length: 3 }, (_, index) => entry("chat", index + 5));
  const rows = homeRecordRows([...mail, ...chat], 0);
  const shown = (source: string) => rows.filter(row => row.entry.connectionId === source).map(row => row.entry.recordId);
  assert.deepEqual(shown("mail"), ["mail-0", "mail-1"]);
  assert.deepEqual(shown("chat"), ["chat-5", "chat-6"]);
  // The next day is its own allowance for the same source.
  const next = homeRecordRows([...mail, entry("mail", 0, "2026-12-03"), entry("mail", 1, "2026-12-03"), entry("mail", 2, "2026-12-03")], 0);
  assert.equal(next.filter(row => row.entry.connectionId === "mail").length, 4);
});
