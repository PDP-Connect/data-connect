// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { RecordRow } from "../components/record-row.tsx";
import { StreamRecordRow } from "../data-sources/[connector]/[stream]/record-row.tsx";
import { recordLead } from "./explore-presentation.ts";

Object.assign(globalThis, { React });

const manifestOf = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/${name}/manifest.json`, import.meta.url), "utf8"));
const slackSource = { connection_id: "slack-1", connector_display_name: "Slack", connector_id: "slack", connector_instance_id: "slack-1", display_name: "Slack", membership_state: "complete" as const, streams: [] };
const slackMessage = (id: string, data: Record<string, unknown>) => ({
  connector_id: "slack", connector_instance_id: "slack-1", emitted_at: "2026-12-05T10:00:00Z", object: "timeline_record" as const, record_key: id, stream: "messages",
  data: { id, channel_id: "C1", user_id: "U1", subtype: "bot_message", text: "", ...data },
});
const NOW = Date.parse("2026-12-05T12:00:00Z");

function renderRow(entry: Awaited<ReturnType<typeof presentTimelineRecords>>[number]) {
  return renderToStaticMarkup(React.createElement(RecordRow, { entry, now: NOW, zone: 0 }));
}

test("a row with no own content shows its sender and time, then a muted 'No text'", async () => {
  const lookups: unknown[] = [];
  const dataSource = {
    listConnectorManifests: async () => [manifestOf("slack")],
    queryRecords: async (_c: string, stream: string) => { lookups.push(stream); return { data: [], has_more: false, object: "list" }; },
  } as never;
  const [entry] = await presentTimelineRecords([slackMessage("m1", { sender_name: "Build bot" })], [slackSource], dataSource);
  assert.equal(entry!.hasOwnContent, false);
  assert.equal(entry!.childSummary, undefined);
  const html = renderRow(entry!);
  assert.match(html, /class="rr-g-record-second text-muted-foreground"[^>]*>No text</);
  assert.match(html, /Dec 5|2026|ago|Today|:/, "the time is still on the row");
  assert.deepEqual([...new Set(lookups)].sort(), ["message_attachments", "reactions"], "both readable child streams are asked, and only for this row");
  // The same lead on a stream's record list.
  const list = renderToStaticMarkup(React.createElement(StreamRecordRow, {
    connectionDisplayName: "Slack", displayAt: "2026-12-05T10:00:00Z", href: "/x", lead: recordLead({ hasOwnContent: false }), now: NOW, preview: undefined, stream: "messages", zone: 0,
  }));
  assert.match(list, /text-muted-foreground[^>]*>No text</);
});

test("a Slack bot row with one attachment leads with the attachment, not 'No text'", async () => {
  const asked: { stream: string; opts: Record<string, unknown> }[] = [];
  const dataSource = {
    listConnectorManifests: async () => [manifestOf("slack")],
    queryRecords: async (_connector: string, stream: string, opts: Record<string, unknown>) => {
      asked.push({ opts, stream });
      return stream === "message_attachments"
        ? { data: [{ data: { id: "a1", message_id: "m2", fallback: "report.pdf" }, id: "a1" }], has_more: false, meta: { count: { kind: "exact", value: 1 } }, object: "list" }
        : { data: [], has_more: false, object: "list" };
    },
  } as never;
  const [entry] = await presentTimelineRecords([slackMessage("m2", { attachment_count: 1 })], [slackSource], dataSource);
  assert.equal(entry!.childSummary, "report.pdf");
  assert.equal(asked[0]!.stream, "message_attachments");
  const leadRead = asked.find((read) => read.opts.keyPrefix !== undefined)!;
  assert.deepEqual(leadRead.opts.filter, { message_id: "m2" }, "confirmed by the child's foreign key equal to the parent key");
  assert.equal(leadRead.opts.keyPrefix, "m2", "a bounded key range, not a scan of the child stream");
  assert.ok(Number(leadRead.opts.limit) <= 20);
  const html = renderRow(entry!);
  assert.equal(html.match(/report\.pdf/g)?.length, 1, "the title names the row once; it is not repeated as the lead line");
  assert.doesNotMatch(html, /No text/);
});

test("many attachments read 'a, b and N more'; a message with its own text asks for no children", async () => {
  const page = (names: string[]) => ({ data: names.map((fallback, i) => ({ data: { fallback }, id: String(i) })), has_more: false, object: "list" });
  const readFor: unknown[] = [];
  const dataSource = {
    listConnectorManifests: async () => [manifestOf("slack")],
    queryRecords: async (_c: string, _stream: string, opts: { filter?: Record<string, string> }) => { readFor.push(opts.filter?.message_id); return page(["report.pdf", "photo.jpg", "a.png", "b.png", "c.png"]); },
  } as never;
  const [bot, human] = await presentTimelineRecords([slackMessage("m3", {}), slackMessage("m4", { subtype: undefined, text: "hello" })], [slackSource], dataSource);
  assert.equal(bot!.childSummary, "report.pdf, photo.jpg and 3 more");
  assert.equal(human!.childSummary, undefined);
  assert.ok(readFor.length > 0 && readFor.every((id) => id === "m3"), "only the row with no text of its own reads children");
});

test("a Gmail message with no text of its own leads with the first lines of its body", async () => {
  const gmailSource = { connection_id: "gmail-1", connector_display_name: "Gmail", connector_id: "gmail", connector_instance_id: "gmail-1", display_name: "Gmail", membership_state: "complete" as const, streams: [] };
  const dataSource = {
    listConnectorManifests: async () => [manifestOf("gmail")],
    queryRecords: async (_c: string, stream: string) => ({ data: stream === "message_bodies" ? [{ data: { body_text: "Hi Tim,\n\nDinner is at 7.\nBring wine." }, id: "b1" }] : [], has_more: false, object: "list" }),
  } as never;
  const [entry] = await presentTimelineRecords([
    { connector_id: "gmail", connector_instance_id: "gmail-1", data: { id: "g1", subject: null, snippet: null }, emitted_at: "2026-12-05T10:00:00Z", object: "timeline_record" as const, record_key: "g1", stream: "messages" },
  ], [gmailSource], dataSource);
  assert.equal(entry!.childSummary, "Hi Tim, Dinner is at 7.");
});
