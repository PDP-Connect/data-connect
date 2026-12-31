// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { personDate } from "@pdpp/display/date-words";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { assembleExplorerData, presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { dateFallbackRunLabel, exploreSourceName, exploreRecordRow, groupDateFallbackRuns, isMixedFeedRow, oneChosenSourceShown } from "./explore-presentation.ts";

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

test("Home and Explore keep completed names at the shared child lookup deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const untitled = record("gmail", "threads", "fast", { subject: null });
  const timeline = [untitled, { ...untitled, record_key: "slow" }];
  for (const surface of ["Home", "Explore"]) {
    const requested = Promise.withResolvers<void>();
    const lateRead = Promise.withResolvers<{ data: { data: { subject: string } }[] }>();
    const reads: { deadlineAt: number; signal: AbortSignal }[] = [];
    const dataSource = {
      kind: "sandbox",
      listConnectorManifests: async () => [gmailWithThreadRelation()],
      listConnectorSummaries: async () => ({ data: [gmailSource], has_more: false, object: "list" }),
      listExploreTimeline: async () => ({ data: timeline, has_more: false, new_since_snapshot: 0, next_cursor: null, object: "list", snapshot_at: untitled.emitted_at }),
      queryRecords: async (_connector: string, _stream: string, opts: { deadlineAt: number; filter: { thread_id: string }; signal: AbortSignal }) => {
        reads.push(opts);
        if (opts.filter.thread_id === "fast") return { data: [{ data: { subject: "Found a title" } }] };
        requested.resolve();
        return lateRead.promise;
      },
    } as never;
    const presented = surface === "Home"
      ? presentTimelineRecords(timeline, [gmailSource], dataSource)
      : assembleExplorerData({}, dataSource, "https://rs.test").then(({ feed }) => feed);
    await Promise.race([requested.promise, presented.then(() => assert.fail(`${surface} did not ask for the child`))]);
    assert.equal(reads.length, 2);
    assert.equal(reads[0]!.signal, reads[1]!.signal);
    assert.equal(reads[0]!.deadlineAt, reads[1]!.deadlineAt);
    assert.equal(reads[0]!.signal.aborted, false);
    t.mock.timers.tick(1_000);
    const shown = await presented;
    assert.equal(reads[0]!.signal.aborted, true);
    const titles = () => shown.map(entry => exploreRecordRow(entry, NOW_ROW, 0, "en-US").title);
    const expected = ["Found a title", "Your conversation from Dec\u00a05"];
    assert.deepEqual(titles(), expected, surface);
    lateRead.resolve({ data: [{ data: { subject: "Too late" } }] });
    await setImmediate();
    assert.deepEqual(titles(), expected, `${surface} after a late answer`);
  }
});

test("without the declared relationship a thread stays unnamed, and a failed lookup never fails the list", async () => {
  const unnamed = [record("gmail", "threads", "t1", { id: "t1", subject: null }, "2026-12-05T10:00:00Z")];
  const shipped = await presentTimelineRecords(unnamed, [], { listConnectorManifests: async () => [manifestOf("gmail")], queryRecords: async () => { throw new Error("must not be asked"); } } as never);
  assert.equal(exploreRecordRow(shipped[0]!, NOW_ROW, 0, "en-US").title, "Your conversation from Dec\u00a05");
  const failing = await presentTimelineRecords(unnamed, [gmailSource], { listConnectorManifests: async () => [gmailWithThreadRelation()], queryRecords: async () => { throw new Error("offline"); } } as never);
  assert.equal(exploreRecordRow(failing[0]!, NOW_ROW, 0, "en-US").title, "Your conversation from Dec\u00a05");
});

test("a title is borrowed only from the record's own connection, never from another account of the same source", async () => {
  const other = { ...gmailSource, connection_id: "gmail-2", connector_instance_id: "gmail-2", display_name: "Gmail - other@example.com" };
  const asked: unknown[] = [];
  const dataSource = { listConnectorManifests: async () => [gmailWithThreadRelation()], queryRecords: async (...args: unknown[]) => { asked.push(args); return { data: [{ data: { subject: "Someone else's mail" }, id: "x" }], has_more: false, object: "list" }; } } as never;
  // The record names a connection the page does not know; the first summary of the same source is another account.
  const unmatched = record("gmail", "threads", "t1", { id: "t1", subject: null });
  const [entry] = await presentTimelineRecords([{ ...unmatched, connector_instance_id: "gmail-gone" }], [other], dataSource);
  assert.equal(exploreRecordRow(entry!, NOW_ROW, 0, "en-US").title, "Your conversation from Dec\u00a05");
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
    "Your conversation from Dec\u00a05",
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

test("a record keeps the service, account and shared display name", async () => {
  const entries = await presentTimelineRecords([chatRecords[0]!], [source], noChildLookup);
  assert.equal(entries[0]!.sourceName, "ChatGPT");
  assert.equal(entries[0]!.accountLabel, "me@example.com");
  assert.equal(entries[0]!.connectionDisplayName, "ChatGPT · me@example.com");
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
  assert.match(html, /aria-expanded="false"/, "closed at first");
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
  assert.match(run(), /aria-expanded="false"[\s\S]*rr-g-run__records" hidden=""/);
  assert.match(run(true), /aria-expanded="true"/);
  assert.doesNotMatch(run(true), /hidden=""/);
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
  assert.equal(named?.subtitle, undefined, "the record is placed on the day it declares, so the second line does not repeat it");
  assert.equal(unnamed?.title, "Your conversation from Dec\u00a03", "an unassociated number is not a child count");
  assert.equal(one?.title, "Your conversation from Dec\u00a03");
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
  assert.deepEqual(subtitles, ["From Ada Lovelace · Dated Dec\u00a03", "From ada@example.com · Dated Dec\u00a03", "Dated Dec\u00a03"]);
  assert.equal(exploreRecordRow(entries[0]!, NOW_ROW, "Asia/Tokyo", "en-GB").subtitle, "From Ada Lovelace · Dated 4\u00a0Dec");
});

test("Home, Explore and the source page's Newest records name from a child through the one lookup", () => {
  const assembler = readFileSync(new URL("../../../../../../reference-implementation/vendor/operator-ui/src/explore/explore-data-assembler.ts", import.meta.url), "utf8");
  const calls = assembler.match(/nameEntriesFromFirstChild\(/g) ?? [];
  assert.equal(calls.length, 2, "one definition and one call shared by the page presenters");
  assert.match(assembler, /async function presentFeedEntries[\s\S]*?nameEntriesFromFirstChild\(/);
  assert.match(assembler, /export async function presentTimelineRecords[\s\S]*?return \(await presentFeedEntries\(/);
  assert.match(assembler, /const presented = await presentFeedEntries\(/);
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.match(read("../page.tsx"), /presentTimelineRecords\(/, "Home");
  assert.match(read("./page.tsx"), /assembleExplorerData\(/, "Explore");
  assert.match(read("../sources/[connector]/source-page.tsx"), /assembleExplorerData\(/, "the source page");
  assert.doesNotMatch(assembler + read("../sources/[connector]/source-page.tsx"), /readChildTitle/, "no entry point opts out of the lookup");
});

test("a record from a single filtered source omits that source; the otherwise identical unfiltered row keeps it", async () => {
  const React = await import("react");
  (globalThis as typeof globalThis & { React: typeof React }).React = React;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { RecordRow } = await import("../components/record-row.tsx");
  const entry = {
    connectionId: "fixture-connection", connectorId: "fixture-connector", connectionDisplayName: "Northwind Workspace",
    displayAt: "2026-12-01T20:00:00Z", emittedAt: "2026-12-01T20:00:00Z", recordId: "entry-1", stream: "messages",
    preview: { kind: "titled", title: "Plan for Friday" },
  } as ExplorerFeedEntry;
  const renderRow = (hideSource: boolean) => renderToStaticMarkup(React.createElement(RecordRow, {
    account: "Northwind Workspace", entry, hideSource, language: "en-US", now: NOW_ROW, zone: 0,
  }));
  assert.match(renderRow(false), /Northwind Workspace/u);
  assert.doesNotMatch(renderRow(true), /Northwind Workspace/u);
  assert.match(renderRow(true), /Plan for Friday/u);
  const run = groupDateFallbackRuns([{ ...entry, preview: undefined }, { ...entry, recordId: "entry-2", preview: undefined }])[0];
  assert.ok(run && "run" in run);
  assert.equal(run.label, "2 messages from Northwind Workspace");
  assert.equal(dateFallbackRunLabel(run.run, "en-US", null), "2 messages");
});

test("records saved from a removed data source name it once, whole, next to a live account of the same service", async () => {
  const steam = (id: string, extra: Record<string, unknown>) => ({ connection_id: id, connector_display_name: "Steam", connector_id: "steam", connector_instance_id: id, display_name: "Steam", membership_state: "complete" as const, streams: [], ...extra });
  const sources = [
    steam("steam-live", { connection_account_label: "added Jan 1" }),
    steam("steam-removed", { display_name: "steam", connection_account_label: "", source_visibility: "archived" }),
    steam("steam-named", { display_name: "steam", connection_account_label: "scene-account", source_visibility: "archived" }),
  ];
  const game = (instance: string) => ({ ...record("steam", "owned_games", instance, { appid: instance, name: "A game" }), connector_instance_id: instance });
  const entries = await presentTimelineRecords(sources.map(source => game(source.connection_id)), sources, { listConnectorManifests: async () => [manifestOf("steam")] } as never);
  // Every feed line joins the source and the account: Home's rows and "more from", Explore's rows.
  const named = Object.fromEntries(entries.map(entry => [entry.connectionId, {
    home: [entry.sourceName, entry.accountLabel].filter(Boolean).join(" · "),
    explore: exploreSourceName(entry),
    source: entry.sourceName,
  }]));
  assert.deepEqual(named, {
    "steam-live": { home: "Steam · added Jan 1", explore: "Steam · added Jan 1", source: "Steam" },
    "steam-removed": { home: "Steam (removed)", explore: "Steam (removed)", source: "Steam (removed)" },
    "steam-named": { home: "Steam · scene-account (removed)", explore: "Steam · scene-account (removed)", source: "Steam · scene-account (removed)" },
  });
});

test("every lens names a removed data source's records once, whole: the timeline, a date range and search", async () => {
  const steam = (id: string, extra: Record<string, unknown>) => ({ connection_id: id, connector_display_name: "Steam", connector_id: "steam", connector_instance_id: id, display_name: "Steam", membership_state: "complete" as const, streams: ["owned_games"], ...extra });
  const sources = [
    steam("steam-live", { connection_account_label: "added Jan 1" }),
    steam("steam-removed", { display_name: "steam", connection_account_label: "", source_visibility: "archived" }),
    steam("steam-named", { display_name: "steam", connection_account_label: "scene-account", source_visibility: "archived" }),
  ];
  const at = "2026-12-05T10:00:00Z";
  const timeline = sources.map(source => ({ ...record("steam", "owned_games", `game-${source.connection_id}`, { appid: source.connection_id, name: "A game", played_at: at }, at), connector_instance_id: source.connection_id }));
  const manifest = { connector_id: "steam", display_name: "Steam", streams: [{ name: "owned_games", consent_time_field: "played_at" }] };
  const data = new Proxy({
    isHybridRetrievalAdvertised: async () => false,
    isSemanticRetrievalAdvertised: async () => false,
    kind: "sandbox",
    listConnectorManifests: async () => [manifest],
    listConnectorSummaries: async () => ({ data: sources, has_more: false, object: "list" }),
    listExploreTimeline: async () => ({ data: timeline, has_more: false, new_since_snapshot: 0, next_cursor: null, object: "list", snapshot_at: at }),
    queryRecords: async (_connector: string, _stream: string, options: { connectorInstanceId?: string }) => ({
      data: timeline.filter(row => row.connector_instance_id === options.connectorInstanceId).map(row => ({ data: row.data, emitted_at: at, id: row.record_key, object: "record", stream: "owned_games" })),
      has_more: false,
      object: "list",
    }),
    searchRecordsLexical: async () => ({
      data: sources.map(source => ({ connection_id: source.connection_id, connector_id: "steam", emitted_at: at, matched_fields: [], object: "search_result", record_key: `game-${source.connection_id}`, stream: "owned_games" })),
      has_more: false,
      object: "list",
    }),
  }, { get: (target, name) => target[name as keyof typeof target] }) as never; // optional capabilities stay absent
  // Every feed line joins the source and the account: Home's rows and "more from", Explore's rows.
  const lines = (feed: readonly ExplorerFeedEntry[]) => Object.fromEntries(feed.map(entry => [entry.connectionId, {
    home: [entry.sourceName, entry.accountLabel].filter(Boolean).join(" · "),
    explore: exploreSourceName(entry),
  }]));
  const removed = { home: "Steam (removed)", explore: "Steam (removed)" };
  const named = { home: "Steam · scene-account (removed)", explore: "Steam · scene-account (removed)" };
  const hits = { data: sources.map(source => ({ connection_id: source.connection_id, connector_id: "steam", emitted_at: at, matched_fields: [], object: "search_result", record_key: `game-${source.connection_id}`, retrieval_mode: "hybrid", stream: "owned_games" })), has_more: false, object: "list" };
  const hybrid = new Proxy(data as object, { get: (target, name) => name === "isHybridRetrievalAdvertised" ? async () => true : name === "searchRecordsHybrid" ? async () => hits : (target as Record<string | symbol, unknown>)[name] }) as never;
  for (const [lens, params, source] of [["timeline", {}, data], ["date range", { since: "2026-12-01", until: "2026-12-10" }, data], ["keyword search", { q: "game" }, data], ["hybrid search", { q: "game" }, hybrid]] as const) {
    const { feed } = await assembleExplorerData(params, source, "https://rs.test");
    const named_ = lines(feed);
    assert.deepEqual({ removed: named_["steam-removed"], named: named_["steam-named"] }, { removed, named }, `${lens}: ${JSON.stringify(named_)}`);
    assert.deepEqual(named_["steam-live"], { home: "Steam · added Jan 1", explore: "Steam · added Jan 1" }, `${lens}: the live account once, by its own label`);
  }
});

test("a row on a paged view is named from its own connection, never a sibling of its service on the page: every lens and Home", async () => {
  const steam = (id: string, extra: Record<string, unknown>) => ({ connection_id: id, connector_display_name: "Steam", connector_id: "steam", connector_instance_id: id, display_name: "Steam", membership_state: "complete" as const, streams: ["owned_games"], ...extra });
  const live = steam("steam-live", { connection_account_label: "added Jan 1" });
  const archived = steam("steam-named", { display_name: "steam", connection_account_label: "scene-account", source_visibility: "archived" });
  // One connection whose exact read fails, one the exact read does not know.
  const unreadable = "steam-unreadable";
  const unknown = "steam-unknown";
  const at = "2026-12-05T10:00:00Z";
  const row = (id: string) => ({ ...record("steam", "owned_games", `game-${id}`, { appid: id, name: "A game" }, at), connector_instance_id: id });
  const hits = (ids: readonly string[], mode?: string) => ({
    data: ids.map(id => ({ connection_id: id, connector_id: "steam", emitted_at: at, matched_fields: [], object: "search_result", record_key: `game-${id}`, stream: "owned_games", ...(mode ? { retrieval_mode: mode } : {}) })),
    has_more: false,
    object: "list",
  });
  // The connection each record body was read from, by record.
  const bodyReads: Record<string, string | undefined> = {};
  const world = (page: typeof live, offPage: typeof live, hybrid = false) => new Proxy({
    getRecord: async (_connector: string, _stream: string, recordId: string, options: { connectorInstanceId?: string }) => {
      bodyReads[recordId] = options.connectorInstanceId;
      return { data: { appid: recordId, name: "A game" }, emitted_at: at, id: recordId, object: "record", stream: "owned_games" };
    },
    isHybridRetrievalAdvertised: async () => hybrid,
    isSemanticRetrievalAdvertised: async () => false,
    kind: "sandbox",
    listConnectorManifests: async () => [{ connector_id: "steam", display_name: "Steam", streams: [{ name: "owned_games" }] }],
    // The rail reads one page of sources; an exact read by id reaches any of them.
    listConnectorSummaries: async (options: { connectionRouteId?: string }) => options.connectionRouteId === undefined
      ? { data: [page], has_more: true, next_cursor: "page-2", object: "list" }
      : options.connectionRouteId === unreadable ? Promise.reject(new Error("unavailable"))
      : { data: [page, offPage].filter(source => source.connection_id === options.connectionRouteId), has_more: false, object: "list" },
    // The merged timeline is not limited to the rail's page; Upcoming carries the off-page source too.
    listExploreTimeline: async () => ({ data: [row(page.connection_id), row(offPage.connection_id), row(unreadable), row(unknown)], has_more: false, new_since_snapshot: 0, next_cursor: null, object: "list", snapshot_at: at, upcoming: [row(offPage.connection_id)], upcoming_total: 1 }),
    searchRecordsHybrid: async () => hits([page.connection_id, offPage.connection_id, unreadable, unknown], "hybrid"),
    searchRecordsLexical: async () => hits([page.connection_id, offPage.connection_id, unreadable, unknown]),
  }, { get: (target, name) => target[name as keyof typeof target] }) as never;
  const named = (entries: readonly ExplorerFeedEntry[]) => Object.fromEntries(entries.map(entry => [entry.connectionId, exploreSourceName(entry)]));
  const expected = {
    "steam-live": "Steam · added Jan 1",
    "steam-named": "Steam · scene-account (removed)",
    // Its facts could not be read, or nothing knows it: the service only, never a sibling's account or "(removed)".
    [unreadable]: "Steam",
    [unknown]: "Steam",
  };
  for (const [page, offPage] of [[archived, live], [live, archived]] as const) {
    const at_ = `rail page holds ${page.connection_id}`;
    const result = await assembleExplorerData({}, world(page, offPage), "https://rs.test");
    assert.deepEqual(named(result.feed), expected, `timeline, ${at_}`);
    assert.deepEqual(named(result.upcoming), { [offPage.connection_id]: offPage === live ? "Steam · added Jan 1" : "Steam · scene-account (removed)" }, "Upcoming is named the same way");
    for (const [lens, hybrid] of [["keyword search", false], ["hybrid search", true]] as const) {
      for (const key of Object.keys(bodyReads)) delete bodyReads[key];
      const searched = await assembleExplorerData({ q: "game" }, world(page, offPage, hybrid), "https://rs.test");
      assert.deepEqual(named(searched.feed), expected, `${lens}, ${at_}`);
      // Each hit's record body is read from its own connection, never from the sibling on the page.
      assert.deepEqual(bodyReads, Object.fromEntries(Object.keys(expected).map(id => [`game-${id}`, id])), `${lens} reads each body from its own connection, ${at_}`);
    }
    // Home reads part of the inventory too, and presents its records through the same rule.
    const home = await presentTimelineRecords([row(page.connection_id), row(offPage.connection_id), row(unreadable), row(unknown)], [page], world(page, offPage));
    assert.deepEqual(named(home), expected, `Home, ${at_}`);
  }
});

test("Explore names an unnamed account by its added date even when its sibling is on another page", async () => {
  const unnamed = { ...gmailSource, connection_added_at: "2026-11-30T02:00:00Z", connection_has_sibling: true };
  const formatSourceDate = (date: string) => personDate(date, "America/Chicago", "en-US", NOW_ROW);
  const named = { ...gmailSource, connection_id: "gmail-2", connector_instance_id: "gmail-2", display_name: "Gmail · Household" };
  for (const rows of [[unnamed, named], [unnamed]]) {
    const world = {
      listConnectorSummaries: async () => ({ data: rows, object: "list", has_more: rows.length === 1, next_cursor: rows.length === 1 ? "page-2" : null }),
      listConnectorManifests: async () => [],
      listExploreTimeline: async () => ({ data: [], has_more: false, next_cursor: null, object: "list", snapshot_at: "2026-12-05T12:00:00Z" }),
    } as never;
    const { connections } = await assembleExplorerData({}, world, "https://rs.test", formatSourceDate);
    assert.equal(connections.find(row => row.connectionId === unnamed.connection_id)?.displayName, "Gmail, added Nov\u00a029");
    if (rows.includes(named)) assert.equal(connections.find(row => row.connectionId === named.connection_id)?.displayName, "Gmail · Household");
  }
});

test("Explore keeps the server's numbered names for unnamed accounts on separate facet pages", async () => {
  const first = { ...gmailSource, connection_account_label: "Account 1" };
  const second = { ...first, connection_id: "gmail-2", connector_instance_id: "gmail-2", connection_account_label: "Account 2" };
  const facts = { connection_added_at: "2026-11-30T02:00:00Z", connection_has_sibling: true };
  const world = {
    listConnectorSummaries: async ({ cursor }: { cursor?: string }) => ({
      data: [{ ...(cursor ? second : first), ...facts }], object: "list", has_more: !cursor, next_cursor: cursor ? null : "page-2",
    }),
    listConnectorManifests: async () => [],
    listExploreTimeline: async () => ({ data: [], has_more: false, next_cursor: null, object: "list", snapshot_at: "2026-12-05T12:00:00Z" }),
  } as never;
  const formatSourceDate = (date: string) => personDate(date, "America/Chicago", "en-US", NOW_ROW);
  const pageOne = await assembleExplorerData({}, world, "https://rs.test", formatSourceDate);
  const pageTwo = await assembleExplorerData({ connections_page_cursor: pageOne.connectionsPageNextCursor }, world, "https://rs.test", formatSourceDate);
  assert.deepEqual([...pageOne.connections, ...pageTwo.connections].map(row => row.displayName), ["Gmail · Account 1", "Gmail · Account 2"]);
});

test("one chosen connection hides the source only where every row's connection is known: an older search hit without one keeps it", async () => {
  const steam = (id: string) => ({ connection_id: id, connector_display_name: "Steam", connector_id: "steam", connector_instance_id: id, display_name: "Steam", membership_state: "complete" as const, streams: ["owned_games"] });
  const sources = [steam("steam-a"), steam("steam-b")];
  const at = "2026-12-05T10:00:00Z";
  const hit = (key: string, connection?: string) => ({ ...(connection ? { connection_id: connection } : {}), connector_id: "steam", emitted_at: at, matched_fields: [], object: "search_result", record_key: key, stream: "owned_games" });
  const world = (hits: readonly object[]) => new Proxy({
    getRecord: async (_connector: string, _stream: string, recordId: string) => ({ data: { appid: recordId, name: "A game" }, emitted_at: at, id: recordId, object: "record", stream: "owned_games" }),
    isHybridRetrievalAdvertised: async () => false,
    isSemanticRetrievalAdvertised: async () => false,
    kind: "sandbox",
    listConnectorManifests: async () => [{ connector_id: "steam", display_name: "Steam", streams: [{ name: "owned_games" }] }],
    listConnectorSummaries: async () => ({ data: sources, has_more: false, object: "list" }),
    searchRecordsLexical: async () => ({ data: hits, has_more: false, object: "list" }),
  }, { get: (target, name) => target[name as keyof typeof target] }) as never;
  const chosen = { connection: "steam-a", q: "game" };

  const exact = await assembleExplorerData(chosen, world([hit("game-1", "steam-a")]), "https://rs.test");
  assert.deepEqual(exact.feed.map(entry => entry.connectionId), ["steam-a"]);
  assert.equal(oneChosenSourceShown(exact.selectedConnectionIds, [...exact.feed, ...exact.upcoming]), true, "every hit names its connection: one source");

  const older = await assembleExplorerData(chosen, world([hit("game-1", "steam-a"), hit("game-2")]), "https://rs.test");
  assert.deepEqual(older.feed.map(entry => entry.connectionId), ["steam-a", "steam-a"], "the unnamed hit is matched to the chosen connection by its service alone");
  assert.deepEqual(older.feed.map(entry => entry.connectionInferred === true), [false, true]);
  assert.equal(oneChosenSourceShown(older.selectedConnectionIds, [...older.feed, ...older.upcoming]), false, "it may be the other account's: rows keep their source");
  assert.equal(oneChosenSourceShown([], []), false, "no chosen connection is not one source");
});

test("a search in one chosen connection: another account's hit is dropped, an unnamed one is inferred and says so", async () => {
  const steam = (id: string) => ({ connection_id: id, connector_display_name: "Steam", connector_id: "steam", connector_instance_id: id, display_name: "Steam", membership_state: "complete" as const, streams: ["owned_games"] });
  const sources = [steam("steam-a"), steam("steam-b")];
  const at = "2026-12-05T10:00:00Z";
  const hit = (key: string, connection?: string) => ({ ...(connection ? { connection_id: connection } : {}), connector_id: "steam", emitted_at: at, matched_fields: [], object: "search_result", record_key: key, stream: "owned_games" });
  const world = new Proxy({
    getRecord: async (_connector: string, _stream: string, recordId: string) => ({ data: { appid: recordId, name: "A game" }, emitted_at: at, id: recordId, object: "record", stream: "owned_games" }),
    isHybridRetrievalAdvertised: async () => false,
    isSemanticRetrievalAdvertised: async () => false,
    kind: "sandbox",
    listConnectorManifests: async () => [{ connector_id: "steam", display_name: "Steam", streams: [{ name: "owned_games" }] }],
    listConnectorSummaries: async () => ({ data: sources, has_more: false, object: "list" }),
    searchRecordsLexical: async () => ({ data: [hit("game-a", "steam-a"), hit("game-b", "steam-b"), hit("game-none")], has_more: false, object: "list" }),
  }, { get: (target, name) => target[name as keyof typeof target] }) as never;
  const result = await assembleExplorerData({ connection: "steam-a", q: "game" }, world, "https://rs.test");
  assert.deepEqual(result.feed.map(entry => [entry.recordId, entry.connectionId, entry.connectionInferred === true]), [["game-a", "steam-a", false], ["game-none", "steam-a", true]]);
  assert.equal(oneChosenSourceShown(result.selectedConnectionIds, [...result.feed, ...result.upcoming]), false, "an unnamed hit may be the other account's: rows keep their source");
});

test("a source-list row keeps the record's own time; a declared date is said, labelled, only when it is another day", async () => {
  const React = await import("react");
  (globalThis as typeof globalThis & { React: typeof React }).React = React;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { RecordRow } = await import("../components/record-row.tsx");
  // A thread placed by its first message (Dec 1) whose last message, the declared event time, is Dec 3.
  const entry = {
    connectionId: "fixture-connection", connectorId: "fixture-connector", connectionDisplayName: "Northwind Workspace",
    displayAt: "2026-12-01T20:00:00Z", emittedAt: "2026-12-01T20:00:00Z", recordId: "entry-1", stream: "threads",
    declaredListTitle: "Weekend plans", declaredListEventAt: "2026-12-03T20:00:00Z", declaredListSender: "Ada Lovelace",
  } as ExplorerFeedEntry;
  const row = exploreRecordRow(entry, NOW_ROW, 0, "en-US");
  assert.equal(row.subtitle, "From Ada Lovelace · Dated Dec\u00a03");
  assert.equal(exploreRecordRow({ ...entry, declaredListSender: undefined }, NOW_ROW, 0, "en-US").subtitle, "Dated Dec\u00a03");
  const html = renderToStaticMarkup(React.createElement(RecordRow, { entry, language: "en-US", now: NOW_ROW, sourceList: true, zone: 0 }));
  assert.match(html, /rr-g-row__time"><span>4 days ago</u, "the time cell still shows the placement time");
  assert.match(html, /Dated Dec\u00a03/u);
  // The same day: the time cell already says it, so the second line does not repeat it.
  const sameDay = { ...entry, declaredListEventAt: "2026-12-01T22:00:00Z" };
  assert.equal(exploreRecordRow(sameDay, NOW_ROW, 0, "en-US").subtitle, "From Ada Lovelace");
  assert.equal(exploreRecordRow({ ...sameDay, declaredListSender: undefined }, NOW_ROW, 0, "en-US").subtitle, undefined);
});

