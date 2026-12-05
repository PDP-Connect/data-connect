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
const source = { connection_id: "chatgpt-1", connector_display_name: "ChatGPT", connector_id: "chatgpt", connector_instance_id: "chatgpt-1", display_name: "ChatGPT - me@example.com", membership_state: "complete" as const, streams: [] };

// ChatGPT, as shipped: a conversation with a title and message children, one of them an empty system message.
const chatRecords = [
  record("chatgpt", "conversations", "c1", { id: "c1", title: "Whey isolate deals", update_time: "2026-12-05T10:00:00Z" }),
  record("chatgpt", "messages", "m0", { id: "m0", conversation_id: "c1", role: "system", content: "" }),
  record("chatgpt", "messages", "m1", { id: "m1", conversation_id: "c1", role: "user", content: "Which whey isolate is cheapest per gram?" }),
  record("chatgpt", "messages", "m2", { id: "m2", conversation_id: "c1", role: "system", content: "", create_time: "2026-12-05T09:00:00Z" }),
];
const noChildLookup = { listConnectorManifests: async () => [manifestOf("chatgpt")] } as never;

test("a message with no text of its own is not a row on its own, and a message with text is", async () => {
  const entries = await presentTimelineRecords(chatRecords, [source], noChildLookup);
  const rows = entries.filter(entry => isMixedFeedRow(entry));
  assert.deepEqual(rows.map(entry => entry.recordId), ["c1", "m1"]);
  // Choosing the kind still reaches every message: the list is the parent's complete part list.
  assert.equal(isMixedFeedRow(entries[1]!, ["messages"]), true);
});

test("a record that belongs to a parent stays a row when it has a title or an amount; an unrelated empty record stays too", () => {
  const entry = (extra: Partial<ExplorerFeedEntry>) => ({ connectorId: "x", stream: "s", feedRole: "row", belongsToParent: true, preview: { kind: "titled" }, ...extra }) as ExplorerFeedEntry;
  assert.equal(isMixedFeedRow(entry({})), false);
  assert.equal(isMixedFeedRow(entry({ preview: { kind: "titled", author: "system" } })), false);
  assert.equal(isMixedFeedRow(entry({ preview: { kind: "titled", title: "Lunch with Sam" } })), true, "a Slack message or a transaction with a title");
  assert.equal(isMixedFeedRow(entry({ preview: { kind: "money", amount: "12.00" } })), true, "an amount is the record's own content");
  assert.equal(isMixedFeedRow(entry({ belongsToParent: false })), true, "no declared parent");
  assert.equal(isMixedFeedRow(entry({ preview: undefined, snippet: "matched words" })), true, "a search hit has no preview to judge");
  assert.equal(isMixedFeedRow(entry({ feedRole: "part", preview: { kind: "titled", title: "A" } })), false, "declared parts still leave mixed lists");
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
    queryRecords: async (connectorId: string, stream: string, opts: { filter?: Record<string, string>; limit?: number; order?: string }) => {
      asked.push({ connectorId, filter: opts.filter, limit: opts.limit, order: opts.order, stream });
      return { data: [{ data: { subject: "Dinner on Friday?" }, id: "g1" }], has_more: true, object: "list" };
    },
  } as never;
  const records = [
    record("gmail", "threads", "t1", { id: "t1", subject: null }),
    record("gmail", "threads", "t2", { id: "t2", subject: "Already named" }),
  ];
  const entries = await presentTimelineRecords(records, [], dataSource);
  assert.deepEqual(entries.map(entry => exploreRecordRow(entry).title), ["Dinner on Friday?", "Already named"]);
  assert.deepEqual(asked, [{ connectorId: "gmail", filter: { thread_id: "t1" }, limit: 1, order: "asc", stream: "messages" }]);
});

test("without the declared relationship a thread stays unnamed, and a failed lookup never fails the list", async () => {
  const unnamed = [record("gmail", "threads", "t1", { id: "t1", subject: null }, "2026-12-05T10:00:00Z")];
  const shipped = await presentTimelineRecords(unnamed, [], { listConnectorManifests: async () => [manifestOf("gmail")], queryRecords: async () => { throw new Error("must not be asked"); } } as never);
  assert.equal(exploreRecordRow(shipped[0]!).title, "Thread from Dec 5, 2026");
  const failing = await presentTimelineRecords(unnamed, [], { listConnectorManifests: async () => [gmailWithThreadRelation()], queryRecords: async () => { throw new Error("offline"); } } as never);
  assert.equal(exploreRecordRow(failing[0]!).title, "Thread from Dec 5, 2026");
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
  assert.equal(exploreRecordRow(entries[0]!).source, "ChatGPT");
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
  const html = renderToStaticMarkup(React.createElement(RecordRunRow, { at: run[0]!.displayAt, connectorId: "chatgpt", label: item.label, now: Date.parse("2026-12-05T12:00:00Z"), source: "ChatGPT", hideMark: true,
    children: run.map(member => React.createElement(RecordRow, { entry: member, hideMark: true, key: member.recordId, now: Date.parse("2026-12-05T12:00:00Z") })) }));
  assert.match(html, /<details/);
  assert.match(html, /2 messages from ChatGPT/);
  assert.equal(html.split('href="/data-sources/chatgpt-1/messages/').length - 1, 2, "both records stay reachable");
  assert.doesNotMatch(html, /rr-g-row__mark/, "no icon in a single source's list");
  // Left to itself the row names the source plainly: never the saved "Source - account" label.
  const mixed = renderToStaticMarkup(React.createElement(RecordRow, { entry: entry("c", "Whey isolate deals"), now: Date.parse("2026-12-05T12:00:00Z") }));
  assert.match(mixed, /Messages · ChatGPT</);
  assert.doesNotMatch(mixed, /me@example\.com/);
  // With two accounts of the source the caller says so, and the account sits beside the plain name.
  const two = renderToStaticMarkup(React.createElement(RecordRow, { account: "ChatGPT · me@example.com", entry: entry("c", "Whey isolate deals"), now: Date.parse("2026-12-05T12:00:00Z") }));
  assert.match(two, /ChatGPT · me@example\.com/);
});
