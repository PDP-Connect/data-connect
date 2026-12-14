// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { buildRecordPreview } from "@pdpp/display";
import { exploreRecordTitle, exploreRecordSecond } from "./explore-presentation.ts";

test("round-6: only a declared title names a record", () => {
  for (const preview of [
    {kind: "generic" as const, fields: [{name: "charset", label: "Charset", value: "UTF-8"}]},
    {kind: "message" as const, author: "Sender"},
    {kind: "money" as const, amount: "24.00"},
  ]) assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), stream: "message_bodies", displayAt: "2026-11-28T12:00:00Z", preview}), "Message body from Nov\u00a028");
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), stream: "messages", displayAt: "2026-11-28T12:00:00Z", snippet: "Matched words"}), "Message from Nov\u00a028");
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), stream: "messages", recordLabel: "Email", preview: {kind: "message", title: "A"}}), "A");
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), stream: "messages", recordLabel: "Email", displayAt: "2026-11-28T12:00:00Z"}), "Email from Nov\u00a028");
});
test("untitled mail uses its first text line, and only the first", () => {
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), stream: "messages", preview: {kind: "message", body: "  Hello Alex  \nNext line"}}), "Hello Alex");
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), stream: "messages", displayAt: "2026-11-28T12:00:00Z", preview: {kind: "message", body: "\n  Hello Alex  \nNext line"}}), "Message from Nov\u00a028");
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), stream: "threads", recordLabel: "Conversation", displayAt: "2026-11-28T12:00:00Z", preview: {kind: "generic", body: ""}}), "Conversation from Nov\u00a028");
});
test("round-6: empty Gmail body never borrows charset", () => {
  for (const roles of [{body_text: "primary-title"}, {}] as import("@pdpp/display").DeclaredFieldRoles[]) {
    const preview = buildRecordPreview("generic", {body_text: "", charset: "UTF-8"}, undefined, roles);
    assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), stream: "message_bodies", displayAt: "2026-11-28T12:00:00Z", preview: preview ?? undefined}), "Message body from Nov\u00a028");
  }
});

test("round-6: Gmail parts leave mixed feeds but remain in explicitly chosen kinds", async () => {
  const {readFileSync} = await import("node:fs");
  const {presentTimelineRecords} = await import("@pdpp/operator-ui/explore/explore-data-assembler");
  const {isMixedFeedRow} = await import("./explore-presentation.ts");
  const manifest = JSON.parse(readFileSync(new URL("../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/gmail/manifest.json", import.meta.url), "utf8"));
  const records = ["messages", "message_bodies", "attachments", "labels"].map(stream => ({connector_id: "gmail", connector_instance_id: "mail", stream, data: {}, record_key: stream, emitted_at: "2026-11-28T12:00:00Z", object: "timeline_record" as const}));
  const entries = await presentTimelineRecords(records, [], {listConnectorManifests: async () => [manifest]} as never);
  assert.deepEqual(entries.map(entry => entry.feedRole), ["row", "part", "part", "row"]);
  assert.deepEqual(entries.filter(entry => isMixedFeedRow(entry)).map(entry => entry.stream), ["messages", "labels"]);
  for (const entry of entries) assert.equal(isMixedFeedRow(entry, [entry.stream]), true);
  assert.equal(isMixedFeedRow({feedRole: "facet"}), false);
  assert.equal(isMixedFeedRow({feedRole: "account"}), false);
});

test("round-6: a parent's part links retain the exact parent filter, including a has_one reverse link", async () => {
  const {partLinksForRecord} = await import("./explore-peek-relationships.ts");
  const streams = [{name: "messages"}, {name: "message_bodies", parent_streams: ["messages"]}];
  const links = partLinksForRecord(streams, {relatedLinks: [], reverseChildListLinks: [{childStream: "message_bodies", foreignKey: "message_id", href: "/data-sources/mail/message_bodies?filter[message_id]=Mail%20A%2F1"}]});
  assert.equal(links.length, 1);
  const url = new URL(links[0]!.href, "http://local");
  assert.equal(url.pathname, "/data-sources/mail/message_bodies");
  assert.equal(url.searchParams.get("filter[message_id]"), "Mail A/1");
  assert.deepEqual(partLinksForRecord(streams, {relatedLinks: [{targetStream: "message_bodies", relation: "body", cardinality: "has_one", navigable: false}], reverseChildListLinks: []}), []);
});

test("round-6: Home never promotes parts, accounts or facets", async () => {
  const {homeRecordRows} = await import("../components/views/new-records.tsx");
  const entry = (feedRole: "part" | "account" | "facet" | "row", title?: string) => ({feedRole, stream: "user", emittedAt: "2026-11-28T12:00:00Z", displayAt: "2026-11-28T12:00:00Z", preview: {kind: "generic", title}} as import("@pdpp/operator-ui/components/views/explorer-utils").ExplorerFeedEntry);
  assert.equal(homeRecordRows([entry("account"), entry("facet")], 0).length, 0);
  assert.equal(homeRecordRows([entry("part")], 0).length, 0);
  assert.equal(homeRecordRows([entry("row"), entry("row", "Sam")], 0).length, 2);
});

test("round-6: shared identity marks a title fallback as derived even with body, actor or amount", async () => {
  const {recordIdentityView} = await import("@pdpp/operator-ui/components/record-identity");
  const identity = recordIdentityView({kind: "message", body: "Body", author: "Sender", amount: "12.00"}, "Messages");
  assert.equal(identity.primary, "Messages");
  assert.equal(identity.isDerived, true);
});

test("round-6: declared secondary and actor values stay context even when short or numeric", () => {
  assert.equal(exploreRecordSecond({stream: "messages", connectionDisplayName: "Mail", preview: {kind: "message", author: "42"}}, {account: "Mail"}), "42 · Mail");
  // Sender first; "false" is not a title, so the title already names the kind and
  // the second line does not repeat "Messages" (as with the numeric sender above).
  assert.equal(exploreRecordSecond({stream: "messages", connectionDisplayName: "Mail", preview: {kind: "message", body: "false", author: "Sender"}}, {account: "Mail"}), "Sender · Mail");
  assert.equal(exploreRecordSecond({stream: "messages", connectionDisplayName: "Mail", snippet: "123"}, {account: "Mail"}), "Mail · 123");
});

test("part links preserve two declared relations to the same stream", async () => {
 const {partLinksForRecord} = await import("./explore-peek-relationships.ts");
 const links = partLinksForRecord([{name: "bodies", display: {feed_role: "part"}}], {
  relatedLinks: ["archive", "current"].map(relation => ({
   relation, targetStream: "bodies", cardinality: "has_many" as const, navigable: true,
   href: "/data-sources/mail/bodies?filter[message_id]=mail-1"
  })), reverseChildListLinks: []
 });
 assert.deepEqual(links.map(link => link.relation), ["archive", "current"]);
});

test("a has_one expansion keeps its relation name on the existing reverse link", async () => {
 const {partLinksForRecord} = await import("./explore-peek-relationships.ts");
 const {buildRelatedLinks} = await import("../sources/lib/relationships.ts");
 const links = partLinksForRecord([{name: "bodies", display: {feed_role: "part"}}], {
  relatedLinks: buildRelatedLinks([{name: "body", target_stream: "bodies", cardinality: "has_one", child_parent_key_field: "message_id", usable: true}], {connectionId: "mail", parentRecordKey: "mail-1"}),
  reverseChildListLinks: [{childStream: "bodies", foreignKey: "message_id", href: "/data-sources/mail/bodies?filter[message_id]=mail-1"}]
 });
 assert.equal(links.length, 1);
 assert.equal(links[0]?.relation, "body");
});
