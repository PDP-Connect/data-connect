// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { hasOwnRecordContent } from "@pdpp/display";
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
const noLookups = { listConnectorManifests: async () => [manifestOf("slack")] } as never;

test("a shown Slack bot row with no text says whose it is, then a grey 'No text', and reads no children", async () => {
  const [entry] = await presentTimelineRecords([slackMessage("m1", { attachment_count: 1 })], [slackSource], noLookups);
  assert.equal(entry!.hasOwnContent, false);
  const html = renderToStaticMarkup(React.createElement(RecordRow, { language: "en-US", entry: entry!, now: NOW, zone: 0 }));
  const second = new JSDOM(html).window.document.querySelector(".rr-g-row__text")?.textContent ?? "";
  assert.match(second, /Slack.* · No text$/);
  assert.match(html, /class="rr-g-record-second text-muted-foreground"/);
  const draw = (props: { account?: string; hideSource?: boolean; hideKind?: boolean }) =>
    new JSDOM(renderToStaticMarkup(React.createElement(RecordRow, { language: "en-US", entry: entry!, now: NOW, zone: 0, ...props }))).window.document.querySelector(".rr-g-row__text")?.textContent ?? "";
  assert.match(draw({ account: "Slack · Cedar Studio" }), /Slack · Cedar Studio · No text$/);
  // The list already says the source and the kind: only the name stands before "No text".
  assert.match(draw({ hideKind: true, hideSource: true }), /Dec\s5No text$/);
  const list = renderToStaticMarkup(React.createElement(StreamRecordRow, {
    connectionDisplayName: "Slack", displayAt: "2026-12-05T10:00:00Z", href: "/x", lead: recordLead({ hasOwnContent: false }), now: NOW, preview: undefined, stream: "messages", zone: 0,
  }));
  assert.match(list, /text-muted-foreground[^>]*>No text</);
});

test("a row with its own text has no lead, and a stream that declares nothing is never judged", async () => {
  const [entry] = await presentTimelineRecords([slackMessage("m2", { subtype: undefined, text: "hello" })], [slackSource], noLookups);
  assert.equal(entry!.hasOwnContent, true);
  assert.equal(recordLead(entry!), undefined);
  assert.equal(recordLead({ hasOwnContent: undefined }), undefined);
});

test("an untitled session is not called empty, and a message is judged by its own text", () => {
  const { streams } = manifestOf("codex");
  const stream = (name: string) => streams.find((candidate: { name: string }) => candidate.name === name);
  assert.equal(hasOwnRecordContent(stream("sessions"), streams, { title: null }), undefined);
  assert.equal(hasOwnRecordContent(stream("messages"), streams, { content: "" }), false);
  assert.equal(hasOwnRecordContent(stream("messages"), streams, { content: "hello" }), true);
});
