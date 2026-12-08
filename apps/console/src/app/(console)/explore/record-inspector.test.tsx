// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import type { ExplorerPeekData } from "@pdpp/operator-ui/components/views/records-explorer-view";
import { RecordInspector } from "../components/record-inspector.tsx";

const RECORD: ExplorerPeekData = {
  bodyJson: JSON.stringify({
    created_at: "2026-11-24T14:30:00.000Z",
    subject: "Re: lunch",
    website: "https://example.com/record",
    conversation_id: "conversation-42",
  }),
  connectionDisplayName: "Personal archive",
  connectionId: "connection-1",
  connectorId: "email",
  emittedAt: "2026-11-24T14:30:00.000Z",
  error: null,
  fields: [
    { name: "subject", state: "visible", type: "string", valueJson: '"Re: lunch"' },
    { name: "created_at", state: "visible", type: "datetime", valueJson: '"2026-11-24T14:30:00.000Z"' },
    { name: "website", state: "visible", type: "url", valueJson: '"https://example.com/record"' },
    { name: "conversation_id", state: "visible", type: "string", valueJson: '"conversation-42"' },
  ],
  readUrl: "/v1/records/email/messages/record-1",
  recordId: "record-1",
  semanticTimestamp: null,
  stream: "messages",
};

const SUBJECT_LABEL_RE = /<span class="rr-fld__label">Subject<\/span>/;
const SUBJECT_VALUE_RE = /Re: lunch/;
const WEB_LINK_RE = /href="https:\/\/example\.com\/record"/;
const TECHNICAL_VISIBLE_COPY_RE = /created_at|record-1|GET|Raw JSON|datetime/;
const DETAILS_SUMMARY_RE = /<summary>Details<\/summary>/;
const REQUEST_DETAILS_RE = /GET \/v1\/records\/email\/messages\/record-1/;
const RAW_JSON_RE = /Raw JSON/;
const FIELD_TYPE_RE = /datetime · visible/;
const FULL_RECORD_LINK_RE = /<a href="\/records\/email\/messages\/record-1">Open full record →<\/a>/;
const IDENTIFIER_DETAIL_RE = /Conversation id · conversation_id<\/dt><dd>conversation-42 · string · visible<\/dd>/;
const IDENTIFIER_NOT_VISIBLE_RE = /conversation-42|Conversation id/;

test("record inspector keeps readable fields visible and technical facts under Details", () => {
  Object.assign(globalThis, { React: { createElement } });
  const markup = renderToStaticMarkup(
    createElement(RecordInspector, {
      record: RECORD,
      recordHref: "/records/email/messages/record-1",
      streamRecordsHref: "/records/email/messages",
    })
  );
  const detailsStart = markup.indexOf("<details");
  assert.notEqual(detailsStart, -1);
  const visible = markup.slice(0, detailsStart);
  const visibleText = visible.replace(/<[^>]+>/g, " ");
  const details = markup.slice(detailsStart);

  assert.match(visible, SUBJECT_LABEL_RE);
  assert.match(visible, SUBJECT_VALUE_RE);
  assert.match(visible, WEB_LINK_RE);
  // Explore repair P2: the full-record link stays visible at the top of the inspector.
  assert.match(visible, FULL_RECORD_LINK_RE);
  assert.doesNotMatch(visibleText, TECHNICAL_VISIBLE_COPY_RE);
  assert.doesNotMatch(visible, IDENTIFIER_NOT_VISIBLE_RE);
  assert.match(details, DETAILS_SUMMARY_RE);
  // Explore repair P2: identifier fields belong inside Details.
  assert.match(details, IDENTIFIER_DETAIL_RE);
  assert.match(details, REQUEST_DETAILS_RE);
  assert.match(details, RAW_JSON_RE);
  assert.match(details, FIELD_TYPE_RE);
});

test("record inspector uses the shared field formatter and keeps both raw times under Details", () => {
  Object.assign(globalThis, { React: { createElement } });
  const record: ExplorerPeekData = {
    ...RECORD,
    bodyJson: JSON.stringify({
      genres: ["pop", "country pop"],
      followers: 98_000_000,
      source_updated_at: "2026-11-25T18:50:00.000Z",
    }),
    emittedAt: "2026-11-25T18:55:00.000Z",
    fields: [
      { name: "genres", state: "visible", valueJson: '["pop","country pop"]' },
      { name: "followers", state: "visible", valueJson: "98000000" },
      { name: "source_updated_at", state: "visible", type: "timestamp", valueJson: '"2026-11-25T18:50:00.000Z"' },
    ],
    semanticTimestamp: { label: "source_updated_at", value: "2026-11-25T18:50:00.000Z" },
  };
  const markup = renderToStaticMarkup(createElement(RecordInspector, {
      // Spotify `followers` has schema `type: integer` and no declared presentation type.
      fieldSchemaTypes: { followers: "integer", genres: "array" },
      hiddenBodyFields: ["source_updated_at"],
      record,
    }));
  const detailsStart = markup.indexOf("<details");
  const visible = markup.slice(0, detailsStart);
  const details = markup.slice(detailsStart);

  // DIRECTION.md, “Values”: field values stay plain and readable; round 4 item 4 defines the shared formatting rules.
  assert.match(visible, /pop, country pop/);
  assert.match(visible, /98,000,000/);
  assert.doesNotMatch(visible, /Source updated at/);
  // Round 4 item 3: keep the source and arrival timestamps under folded Details.
  assert.doesNotMatch(visible, /2026-11-25T18:(?:50|55):00\.000Z/);
  assert.match(details, /Source time · source_updated_at<\/dt><dd>2026-11-25T18:50:00\.000Z/);
  assert.match(details, /Ingested<\/dt><dd>2026-11-25T18:55:00\.000Z/);
});

test("record inspector hides only identifier fields, not content fields that end in or contain id", () => {
  Object.assign(globalThis, { React: { createElement } });
  const nearMisses = { valid: "value-valid", paid: "value-paid", android: "value-android", video: "value-video", ideas: "value-ideas", isPaid: "value-is-paid" };
  const identifiers = { id: "ident-1", userId: "ident-2", "message id": "ident-3", "thread-id": "ident-4", order_ID: "ident-5" };
  const record: ExplorerPeekData = {
    ...RECORD,
    bodyJson: JSON.stringify({ ...nearMisses, ...identifiers }),
    fields: [],
  };
  const markup = renderToStaticMarkup(createElement(RecordInspector, { record, recordHref: null, streamRecordsHref: null }));
  const detailsStart = markup.indexOf("<details");
  assert.notEqual(detailsStart, -1);
  const visible = markup.slice(0, detailsStart);
  const details = markup.slice(detailsStart);
  for (const value of Object.values(nearMisses)) {
    assert.ok(visible.includes(value), `${value} must stay visible`);
  }
  for (const value of Object.values(identifiers)) {
    assert.ok(!visible.includes(value), `${value} must not be visible outside Details`);
    assert.ok(details.includes(value), `${value} must be under Details`);
  }
});

test("withheld fields explain the missing content beside the readable record", () => {
  Object.assign(globalThis, { React: { createElement } });
  const html = renderToStaticMarkup(createElement(RecordInspector, { record: { ...RECORD, fields: [...RECORD.fields, { name: "private_note", state: "withheld", type: "string", valueJson: null }] } }));
  assert.match(html.slice(0, html.indexOf("<details")), /Some fields are hidden because this view does not allow access to them/);
});
test("record errors offer a concrete next step without an absent retry control", () => {
  Object.assign(globalThis, { React: { createElement } });
  const html = renderToStaticMarkup(createElement(RecordInspector, { record: { ...RECORD, error: "offline" } }));
  assert.match(html, /Reload this page to try again/);
});

test("record inspector reads a declared money field the same as its card, fixed and sibling currency", () => {
  Object.assign(globalThis, { React: { createElement } });
  const record: ExplorerPeekData = {
    ...RECORD,
    bodyJson: JSON.stringify({ balance_cents: 123456, fee_cents: 250, fee_currency: "EUR" }),
    fields: [
      { currency: "USD", name: "balance_cents", state: "visible", type: "currency_minor_units", valueJson: "123456" },
      { currencyField: "fee_currency", name: "fee_cents", state: "visible", type: "currency_minor_units", valueJson: "250" },
      { name: "fee_currency", state: "visible", type: "string", valueJson: '"EUR"' },
    ],
  };
  const markup = renderToStaticMarkup(createElement(RecordInspector, { record }));
  const visible = markup.slice(0, markup.indexOf("<details"));
  assert.match(visible, /\$1,234\.56/);
  assert.match(visible, /€2\.50/);
  assert.match(visible, /class="rr-fld__val is-num">\$1,234\.56</);
  assert.match(visible, /class="rr-fld__val is-num">€2\.50</);
});

test("record inspector reads a sibling currency even when that field is hidden from the body", () => {
  Object.assign(globalThis, { React: { createElement } });
  const record: ExplorerPeekData = {
    ...RECORD,
    bodyJson: JSON.stringify({ fee_cents: 250, fee_currency: "EUR" }),
    fields: [
      { currencyField: "fee_currency", name: "fee_cents", state: "visible", type: "currency_minor_units", valueJson: "250" },
      { name: "fee_currency", state: "visible", type: "string", valueJson: '"EUR"' },
    ],
  };
  const markup = renderToStaticMarkup(createElement(RecordInspector, { hiddenBodyFields: ["fee_currency"], record }));
  assert.match(markup.slice(0, markup.indexOf("<details")), /class="rr-fld__val is-num">€2\.50</);
});
