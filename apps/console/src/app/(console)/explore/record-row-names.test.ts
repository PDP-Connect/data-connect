// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { exploreRecordRow, groupDateFallbackRuns, isMixedFeedRow } from "./explore-presentation.ts";

const manifestOf = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/${name}/manifest.json`, import.meta.url), "utf8"));
const record = (connector_id: string, stream: string, record_key: string, data: Record<string, unknown>, emitted_at = "2026-12-05T10:00:00Z") =>
  ({ connector_id, connector_instance_id: `${connector_id}-1`, data, emitted_at, object: "timeline_record" as const, record_key, stream });
const gmailSource = { connection_id: "gmail-1", connector_display_name: "Gmail", connector_id: "gmail", connector_instance_id: "gmail-1", display_name: "Gmail", membership_state: "complete" as const, streams: [] };
const source = { connection_id: "chatgpt-1", connector_display_name: "ChatGPT", connector_id: "chatgpt", connector_instance_id: "chatgpt-1", display_name: "ChatGPT - me@example.com", membership_state: "complete" as const, streams: [] };

// ChatGPT, as shipped: a conversation with a title and message children, one of them an empty system message.
const chatRecords = [
  record("chatgpt", "conversations", "c1", { id: "c1", title: "Whey isolate deals", update_time: "2026-12-05T10:00:00Z" }),
  record("chatgpt", "messages", "m0", { id: "m0", conversation_id: "c1", role: "system", content: "" }),
  record("chatgpt", "messages", "m1", { id: "m1", conversation_id: "c1", role: "user", content: "Which whey isolate is cheapest per gram?" }),
  record("chatgpt", "messages", "m2", { id: "m2", conversation_id: "c1", role: "system", content: "", create_time: "2026-12-05T09:00:00Z" }),
];
const noChildLookup = { listConnectorManifests: async () => [manifestOf("chatgpt")] } as never;

const NOW_ROW = Date.parse("2026-12-05T12:00:00Z");

test("the mixed feed does not drop any row-role entries it receives after paging", async () => {
  const entries = await presentTimelineRecords(chatRecords, [source], noChildLookup);
  const rows = entries.filter(entry => isMixedFeedRow(entry));
  assert.deepEqual(rows.map(entry => entry.recordId), ["c1", "m0", "m1", "m2"]);
  // Choosing the kind still reaches every message: the list is the parent's complete part list.
  assert.equal(isMixedFeedRow(entries[1]!, ["messages"]), true);
});

test("mixed feeds use structural roles only, not the parent or record content", () => {
  const entry = (extra: Partial<ExplorerFeedEntry>) => ({ connectorId: "x", stream: "s", feedRole: "row", belongsToParent: true, hasOwnContent: false, ...extra }) as ExplorerFeedEntry;
  assert.equal(isMixedFeedRow(entry({})), true, "content membership has already been decided by SQL");
  assert.equal(isMixedFeedRow(entry({ hasOwnContent: true })), true, "a Slack message with text, a transaction with an amount");
  assert.equal(isMixedFeedRow(entry({ hasOwnContent: undefined })), true, "nothing declared to judge by, or a search hit: never hidden on a guess");
  assert.equal(isMixedFeedRow(entry({ belongsToParent: false })), true, "no parent key on this record");
  assert.equal(isMixedFeedRow(entry({ feedRole: "part", hasOwnContent: true })), false, "declared parts still leave mixed lists");
  assert.equal(isMixedFeedRow(entry({}), ["s"]), true, "a chosen kind lists every record");
});

test("a record is judged by its own values: parent key present, content declared and non-empty", async () => {
  const message = (data: Record<string, unknown>) => record("chatgpt", "messages", "m", { id: "m", role: "system", ...data });
  const rows = async (data: Record<string, unknown>) => {
    const [entry] = await presentTimelineRecords([message(data)], [source], noChildLookup);
    return { belongsToParent: entry!.belongsToParent, hasOwnContent: entry!.hasOwnContent, row: isMixedFeedRow(entry!), leaked: entry!.presentFields };
  };
  assert.deepEqual(await rows({ conversation_id: "c1", content: "" }), { belongsToParent: true, hasOwnContent: false, leaked: undefined, row: true });
  // Parent metadata does not alter membership here.
  assert.equal((await rows({ conversation_id: null, content: "" })).row, true);
  assert.equal((await rows({ content: "" })).row, true);
  // Text after a blank first line, and a file with no text, are content.
  assert.equal((await rows({ conversation_id: "c1", content: "\n\nSecond line has the words" })).row, true);
  assert.equal((await rows({ conversation_id: "c1", content: "", blob_ref: { href: "/blobs/1", size_bytes: 10 } })).row, true);
  // Whitespace still has no content, and the presenter never drops a row that was paged.
  assert.equal((await rows({ conversation_id: "c1", content: "   " })).hasOwnContent, false);
});

test("an amount counts as content", async () => {
  const manifest = { connector_id: "bank", streams: [{ name: "balances", relationships: [{ cardinality: "has_one", foreign_key: "account_id", name: "account", stream: "accounts" }], schema: { properties: { account_id: { type: "string" }, amount: { type: "number", x_pdpp_role: "amount" } } } }, { name: "accounts", schema: { properties: { id: { type: "string" } } } }] };
  const present = (data: Record<string, unknown>) => presentTimelineRecords([record("bank", "balances", "b", { account_id: "a1", ...data })], [], { listConnectorManifests: async () => [manifest] } as never);
  assert.equal((await present({ amount: 0 }))[0]!.hasOwnContent, true, "zero is still a figure");
  assert.equal((await present({ amount: null }))[0]!.hasOwnContent, false);
});

test("a Gmail message's declared bodies are not read as a parent", async () => {
  const gmail = manifestOf("gmail");
  const entries = await presentTimelineRecords([record("gmail", "messages", "g1", { id: "g1", thread_id: "t1", subject: null })], [], { listConnectorManifests: async () => [gmail] } as never);
  assert.equal(entries[0]!.belongsToParent, false);
});

// Gmail with the thread relationship the connector has yet to declare: messages name the thread they belong to.
function gmailWithThreadRelation() {
  const manifest = structuredClone(manifestOf("gmail"));
  const messages = manifest.streams.find((stream: { name: string }) => stream.name === "messages");
  messages.relationships.push({ cardinality: "has_one", foreign_key: "thread_id", name: "thread", stream: "threads" });
  return manifest;
}

test("a thread with no subject is named from its first message through the declared relationship", async () => {
  const asked: unknown[] = [];
  const dataSource = {
    listConnectorManifests: async () => [gmailWithThreadRelation()],
    queryRecords: async (connectorId: string, stream: string, opts: { connectionId?: string; filter?: Record<string, string>; limit?: number; order?: string; sort?: string }) => {
      asked.push({ connectionId: opts.connectionId, connectorId, filter: opts.filter, limit: opts.limit, order: opts.order, sort: opts.sort, stream });
      return { data: [{ data: { subject: "Dinner on Friday?" }, id: "g1" }], has_more: true, object: "list" };
    },
  } as never;
  const records = [
    record("gmail", "threads", "t1", { id: "t1", subject: null }),
    record("gmail", "threads", "t2", { id: "t2", subject: "Already named" }),
  ];
  const entries = await presentTimelineRecords(records, [gmailSource], dataSource);
  assert.deepEqual(entries.map(entry => exploreRecordRow(entry, NOW_ROW, 0, "en-US").title), ["Dinner on Friday?", "Already named"]);
  // Asked of the record's own connection, ordered by the child's declared cursor field, earliest first.
  assert.deepEqual(asked, [{ connectionId: "gmail-1", connectorId: "gmail", filter: { thread_id: "t1" }, limit: 1, order: undefined, sort: "received_at", stream: "messages" }]);
});

test("without the declared relationship a thread stays unnamed, and a failed lookup never fails the list", async () => {
  const unnamed = [record("gmail", "threads", "t1", { id: "t1", subject: null }, "2026-12-05T10:00:00Z")];
  const shipped = await presentTimelineRecords(unnamed, [], { listConnectorManifests: async () => [manifestOf("gmail")], queryRecords: async () => { throw new Error("must not be asked"); } } as never);
  assert.equal(exploreRecordRow(shipped[0]!, NOW_ROW, 0, "en-US").title, "Thread from Dec 5");
  const failing = await presentTimelineRecords(unnamed, [gmailSource], { listConnectorManifests: async () => [gmailWithThreadRelation()], queryRecords: async () => { throw new Error("offline"); } } as never);
  assert.equal(exploreRecordRow(failing[0]!, NOW_ROW, 0, "en-US").title, "Thread from Dec 5");
});

test("a title is borrowed only from the record's own connection, never from another account of the same source", async () => {
  const other = { ...gmailSource, connection_id: "gmail-2", connector_instance_id: "gmail-2", display_name: "Gmail - other@example.com" };
  const asked: unknown[] = [];
  const dataSource = { listConnectorManifests: async () => [gmailWithThreadRelation()], queryRecords: async (...args: unknown[]) => { asked.push(args); return { data: [{ data: { subject: "Someone else's mail" }, id: "x" }], has_more: false, object: "list" }; } } as never;
  // The record names a connection the page does not know; the first summary of the same source is another account.
  const unmatched = record("gmail", "threads", "t1", { id: "t1", subject: null });
  const [entry] = await presentTimelineRecords([{ ...unmatched, connector_instance_id: "gmail-gone" }], [other], dataSource);
  assert.equal(exploreRecordRow(entry!, NOW_ROW, 0, "en-US").title, "Thread from Dec 5");
  assert.deepEqual(asked, []);
  // Matched exactly, with two accounts present, the right one is asked.
  const [known] = await presentTimelineRecords([{ ...unmatched, connector_instance_id: "gmail-2" }], [gmailSource, other], dataSource);
  assert.equal(exploreRecordRow(known!, NOW_ROW, 0, "en-US").title, "Someone else's mail");
  const [connectorId, , options] = asked[0] as unknown as [string, string, { connectionId: string }];
  assert.equal(connectorId, "gmail");
  assert.equal(options.connectionId, "gmail-2");
});

test("an indexed forward relationship trusts the server child line and never adds a client lookup", async () => {
  const manifest = gmailWithThreadRelation();
  const thread = manifest.streams.find((stream: { name: string }) => stream.name === "threads");
  thread.relationships = [{ cardinality: "has_many", foreign_key: "thread_id", name: "messages", stream: "messages" }];
  const asked: unknown[] = [];
  const dataSource = {
    listConnectorManifests: async () => [manifest],
    queryRecords: async (...args: unknown[]) => {
      asked.push(args);
      return { data: [{ data: { subject: "Must not be used" }, id: "g1" }], has_more: false, object: "list" };
    },
  } as never;
  const untitled = record("gmail", "threads", "t1", { id: "t1", subject: null });
  const entries = await presentTimelineRecords([
    { ...untitled, child_line: "Indexed first message" },
    { ...untitled, record_key: "t2" },
  ], [gmailSource], dataSource);
  assert.deepEqual(entries.map(entry => exploreRecordRow(entry, NOW_ROW, 0, "en-US").title), [
    "Indexed first message",
    "Thread from Dec 5",
  ]);
  assert.deepEqual(asked, []);
});

test("the date fallback never appears twice in a row: a run of them is one row", () => {
  const fallback = (id: string, connectionId = "mail", stream = "messages") =>
    ({ connectionDisplayName: "Gmail", connectionId, connectorId: "gmail", displayAt: "2026-12-05T10:00:00Z", recordId: id, sourceName: "Gmail", stream, preview: { kind: "titled" } }) as ExplorerFeedEntry;
  const named = (id: string) => ({ ...fallback(id), preview: { kind: "titled", title: `Subject ${id}` } }) as ExplorerFeedEntry;
  const items = groupDateFallbackRuns([fallback("a"), fallback("b"), named("c"), fallback("d"), fallback("e", "other-mail"), fallback("f", "other-mail", "threads")]);
  assert.deepEqual(items.map(item => ("run" in item ? `${item.label} (${item.run.length})` : item.entry.recordId)), ["2 messages from Gmail (2)", "c", "d", "e", "f"]);
  assert.equal(groupDateFallbackRuns([fallback("a")]).length, 1);
});

test("a source is named plainly; the account is shown only for a second account of the same source", async () => {
  const entries = await presentTimelineRecords([chatRecords[0]!], [source], noChildLookup);
  assert.equal(entries[0]!.sourceName, "ChatGPT");
  assert.equal(entries[0]!.accountLabel, "me@example.com");
  assert.equal(exploreRecordRow(entries[0]!, NOW_ROW, 0, "en-US").source, "ChatGPT");
});

test("a run of date-fallback rows opens to every record in it, and a single source's rows carry no icon", async () => {
  const React = await import("react");
  Object.assign(globalThis, { React });
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { RecordRow, RecordRunRow } = await import("../components/record-row.tsx");
  const entry = (id: string, title?: string) =>
    ({ connectionDisplayName: "ChatGPT - me@example.com", connectionId: "chatgpt-1", connectorId: "chatgpt", displayAt: "2026-12-05T10:00:00Z", emittedAt: "2026-12-05T10:00:00Z", feedRole: "row", recordId: id, sourceName: "ChatGPT", stream: "messages", preview: { kind: "titled", ...(title ? { title } : {}) } }) as ExplorerFeedEntry;
  const run = [entry("a"), entry("b")];
  const [item] = groupDateFallbackRuns(run);
  assert.ok(item && "run" in item);
  const html = renderToStaticMarkup(React.createElement(RecordRunRow, { language: "en-US", at: run[0]!.displayAt, connectorId: "chatgpt", label: item.label, now: Date.parse("2026-12-05T12:00:00Z"), source: "ChatGPT", zone: 0, hideMark: true,
    children: run.map(member => React.createElement(RecordRow, { language: "en-US", entry: member, hideMark: true, key: member.recordId, now: Date.parse("2026-12-05T12:00:00Z"), zone: 0 })) }));
  assert.match(html, /<details/);
  assert.match(html, /2 messages from ChatGPT/);
  assert.equal(html.split('href="/data-sources/chatgpt-1/messages/').length - 1, 2, "both records stay reachable");
  assert.doesNotMatch(html, /rr-g-row__mark/, "no icon in a single source's list");
  // Left to itself the row names the source plainly: never the saved "Source - account" label.
  const mixed = renderToStaticMarkup(React.createElement(RecordRow, { language: "en-US", entry: entry("c", "Whey isolate deals"), now: Date.parse("2026-12-05T12:00:00Z"), zone: 0 }));
  assert.match(mixed, /Messages · ChatGPT</);
  assert.doesNotMatch(mixed, /me@example\.com/);
  // With two accounts of the source the caller says so, and the account sits beside the plain name.
  const two = renderToStaticMarkup(React.createElement(RecordRow, { language: "en-US", account: "ChatGPT · me@example.com", entry: entry("c", "Whey isolate deals"), now: Date.parse("2026-12-05T12:00:00Z"), zone: 0 }));
  assert.match(two, /ChatGPT · me@example\.com/);
});

test("a run never crosses a day: each local day groups on its own, and Home counts records, not rows", async () => {
  const { homeRecordRows } = await import("../components/views/new-records.tsx");
  const fallback = (id: string, displayAt: string) =>
    ({ connectionDisplayName: "Gmail", connectionId: "mail", connectorId: "gmail", displayAt, emittedAt: displayAt, displayIsSemantic: true, feedRole: "row", recordId: id, sourceName: "Gmail", stream: "messages", preview: { kind: "titled" } }) as ExplorerFeedEntry;
  // Offset +120 minutes: 22:30Z and 21:30Z are the 6th and 5th... 23:30Z is the 6th, 21:30Z the 5th at +2h.
  const entries = [fallback("a", "2026-12-05T23:30:00Z"), fallback("b", "2026-12-05T23:00:00Z"), fallback("c", "2026-12-05T21:30:00Z"), fallback("d", "2026-12-05T21:00:00Z"), fallback("e", "2026-12-05T20:30:00Z")];
  const byDay = groupDateFallbackRuns(entries, entry => (Date.parse(entry.displayAt) + 120 * 60_000 >= Date.parse("2026-12-06T00:00:00Z") ? "6" : "5"));
  assert.deepEqual(byDay.map(item => ("run" in item ? `${item.label} (${item.run.map(e => e.recordId).join("")})` : item.entry.recordId)), ["2 messages from Gmail (ab)", "3 messages from Gmail (cde)"]);
  assert.equal(groupDateFallbackRuns(entries).length, 1, "without a bucket the whole stretch is one run");
  const rows = homeRecordRows(entries, 120, [], undefined);
  assert.deepEqual(rows.map(row => ("run" in row && row.run ? row.run.run.length : 1)), [2, 3], "one row per local day");
  const noRun = ["a", "b", "c", "d", "e"].map(id => ({ ...fallback(id, "2026-12-05T10:00:00Z"), stream: id }) as ExplorerFeedEntry);
  // Three single rows of one source and day: two shown, and the line says 1 more (a record), not rows.
  assert.deepEqual(homeRecordRows(noRun.slice(0, 3), 0, []).map(row => row.more), [0, 1]);
  // A run of 4 followed by a titled record and a further record: the run is one row but 4 records.
  const mixed = [fallback("r1", "2026-12-05T10:04:00Z"), fallback("r2", "2026-12-05T10:03:00Z"), fallback("r3", "2026-12-05T10:02:00Z"), fallback("r4", "2026-12-05T10:01:00Z"),
    { ...fallback("n1", "2026-12-05T10:00:00Z"), preview: { kind: "titled", title: "Named one" } }, { ...fallback("n2", "2026-12-05T09:59:00Z"), preview: { kind: "titled", title: "Named two" } }] as ExplorerFeedEntry[];
  const shown = homeRecordRows(mixed, 0, []);
  assert.equal(shown.length, 2, "two rows are shown for the source and day");
  assert.equal(shown.at(-1)!.more, 1, "one record (n2) is not shown; the four in the run are");
});

test("a closed run opens while the selected record is inside it, so keyboard selection stays on a visible row", async () => {
  const React = await import("react");
  Object.assign(globalThis, { React });
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { RecordRunRow } = await import("../components/record-row.tsx");
  const run = (open?: boolean) => renderToStaticMarkup(React.createElement(RecordRunRow, { language: "en-US", at: "2026-12-05T10:00:00Z", connectorId: "gmail", label: "2 messages from Gmail", now: Date.parse("2026-12-05T12:00:00Z"), open, source: "Gmail", zone: 0, children: "members" }));
  assert.doesNotMatch(run(), /<details[^>]* open/);
  assert.match(run(true), /<details[^>]* open=""/);
  const { readFileSync } = await import("node:fs");
  const canvas = readFileSync(new URL("./explore-canvas.tsx", import.meta.url), "utf8");
  assert.match(canvas, /open=\{selectedPeekParam !== null && run\.some\(\(member\) => explorerPeekParam\(member\) === selectedPeekParam\) \? true : undefined\}/);
  assert.equal((canvas.match(/<FeedRunRow /g) ?? []).length, 2);
  assert.equal((canvas.match(/selectedPeekParam=\{selectedPeekParam\}>/g) ?? []).length >= 2, true, "both run rows are given the selection");
});

test("source-list rows show a declared thread title and event date; a failed child read leaves the date title", async () => {
  const ds = {
    listConnectorManifests: async () => [gmailWithThreadRelation()],
    queryRecords: async () => { throw new Error("offline"); },
  } as never;
  const last = "2026-12-03T23:30:00Z";
  const entries = await presentTimelineRecords([
    record("gmail", "threads", "named", { subject: "Weekend plans", last_message_date: last, message_count: 3 }),
    record("gmail", "threads", "unnamed", { subject: null, last_message_date: last, message_count: 3 }),
    record("gmail", "threads", "one", { subject: null, last_message_date: last, message_count: 1 }),
  ], [gmailSource], ds);
  const [named, unnamed, one] = entries.map(entry => exploreRecordRow(entry, NOW_ROW, 0, "en-US"));
  assert.equal(named?.title, "Weekend plans");
  assert.equal(named?.subtitle, "Dec 3");
  assert.equal(unnamed?.title, "Thread from Dec 3", "an unassociated number is not a child count");
  assert.equal(one?.title, "Thread from Dec 3");
});

test("source-list byline prefers a declared person name, then a declared email, never an id", async () => {
  const manifest = {
    connector_id: "example", streams: [{ name: "notes", schema: { properties: {
      nickname: { x_pdpp_role: "actor", x_pdpp_actor_kind: "person-name" },
      mailbox: { x_pdpp_role: "actor", format: "email" },
      opaque: { x_pdpp_role: "actor", x_pdpp_actor_kind: "person-id" },
      heading: { x_pdpp_role: "primary-title" },
      when: { x_pdpp_role: "event-time", format: "date-time" },
    } } }],
  };
  const named = { heading: "Test note", when: "2026-12-03T23:30:00Z", nickname: "Ada Lovelace", mailbox: "ada@example.com" };
  const entries = await presentTimelineRecords([
    record("example", "notes", "named", named),
    record("example", "notes", "email", { ...named, nickname: "" }),
    record("example", "notes", "id", { ...named, nickname: "opaque_actor_123", mailbox: "", opaque: "person_abc123" }),
  ], [], { listConnectorManifests: async () => [manifest] } as never);
  const subtitles = entries.map(entry => exploreRecordRow(entry, NOW_ROW, 0, "en-US").subtitle);
  assert.deepEqual(subtitles, ["From Ada Lovelace · Dec 3", "From ada@example.com · Dec 3", "Dec 3"]);
  assert.equal(exploreRecordRow(entries[0]!, NOW_ROW, "Asia/Tokyo", "en-GB").subtitle, "From Ada Lovelace · 4 Dec");
});

test("Home, Explore and the source page's Newest records name from a child through the one lookup", () => {
  const assembler = readFileSync(new URL("../../../../../../reference-implementation/vendor/operator-ui/src/explore/explore-data-assembler.ts", import.meta.url), "utf8");
  const calls = assembler.match(/nameEntriesFromFirstChild\(/g) ?? [];
  assert.equal(calls.length, 3, "one definition and the two entry points, presentTimelineRecords and assembleExplorerData");
  assert.match(assembler, /export async function presentTimelineRecords[\s\S]*?return nameEntriesFromFirstChild\(/);
  assert.match(assembler, /feed: await nameEntriesFromFirstChild\(/);
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.match(read("../page.tsx"), /presentTimelineRecords\(/, "Home");
  assert.match(read("./page.tsx"), /assembleExplorerData\(/, "Explore");
  assert.match(read("../sources/[connector]/source-page.tsx"), /assembleExplorerData\(/, "the source page");
  assert.doesNotMatch(assembler + read("../sources/[connector]/source-page.tsx"), /readChildTitle/, "no entry point opts out of the lookup");
});
