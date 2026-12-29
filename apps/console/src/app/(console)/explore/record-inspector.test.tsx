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
    semanticTimestamp: { field: "source_updated_at", label: "source_updated_at", value: "2026-11-25T18:50:00.000Z" },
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
  assert.match(html, /This could not be loaded\.[\s\S]*<button[^>]*>Try again</);
  assert.doesNotMatch(html, /Reload|Refresh/);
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

test("record inspector only uses a sibling currency it may show", () => {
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
  assert.match(markup, /class="rr-fld__val is-num">2\.50</);
  assert.doesNotMatch(markup, /€|EUR/);
});

const HIDDEN_RECORD: ExplorerPeekData = {
  ...RECORD,
  bodyJson: JSON.stringify({
    account_id: "acct-SECRET-77",
    conversation_id: "conversation-42",
    subject: "Re: lunch",
  }),
  fields: [
    { name: "subject", state: "visible", type: "string", valueJson: '"Re: lunch"' },
    { name: "account_id", state: "visible", type: "string", valueJson: '"acct-SECRET-77"' },
    { name: "conversation_id", state: "visible", type: "string", valueJson: '"conversation-42"' },
  ],
};

test("a field the page asked to hide appears nowhere in the inspector, and a visible identifier still shows", () => {
  Object.assign(globalThis, { React: { createElement } });
  const markup = renderToStaticMarkup(
    createElement(RecordInspector, { hiddenBodyFields: ["account_id"], record: HIDDEN_RECORD })
  );
  assert.doesNotMatch(markup, /acct-SECRET-77/);
  assert.doesNotMatch(markup, /account_id|Account id/);
  assert.match(markup, /conversation-42/);
});

test("a withheld identifier field shows no value in the inspector", () => {
  Object.assign(globalThis, { React: { createElement } });
  const withheld: ExplorerPeekData = {
    ...HIDDEN_RECORD,
    fields: HIDDEN_RECORD.fields.map((field) =>
      field.name === "account_id" ? { name: field.name, state: "withheld", type: "string", valueJson: '"acct-SECRET-77"' } : field
    ),
  };
  const markup = renderToStaticMarkup(createElement(RecordInspector, { record: withheld }));
  assert.doesNotMatch(markup, /acct-SECRET-77/);
  assert.match(markup, /Withheld fields: account_id/);
});

const render = (props: Parameters<typeof RecordInspector>[0]) => {
  Object.assign(globalThis, { React: { createElement } });
  return renderToStaticMarkup(createElement(RecordInspector, props));
};

test("a withheld field that is not an identifier shows no value anywhere in the inspector", () => {
  const markup = render({
    record: {
      ...RECORD,
      bodyJson: JSON.stringify({ diagnosis: "SECRET-diagnosis", subject: "Re: lunch" }),
      fields: [
        { name: "subject", state: "visible", type: "string", valueJson: '"Re: lunch"' },
        { name: "diagnosis", state: "withheld", type: "string", valueJson: null },
      ],
    },
  });
  assert.doesNotMatch(markup, /SECRET-diagnosis/);
  assert.match(markup, /Re: lunch/);
});

test("a withheld source timestamp is not shown in Details", () => {
  const markup = render({ record: {
    ...RECORD,
    semanticTimestamp: { field: "diagnosed_at", label: "diagnosed_at", value: "SECRET-timestamp" },
    fields: [{ name: "diagnosed_at", state: "withheld", type: "string", valueJson: null }],
  } });
  assert.doesNotMatch(markup, /SECRET-timestamp|Source time/);
});

test("a withheld source timestamp stays hidden when its display label differs from its field name", () => {
  const markup = render({ record: {
    ...RECORD,
    semanticTimestamp: { field: "diagnosed_at", label: "Diagnosed", value: "SECRET-timestamp" },
    fields: [{ name: "diagnosed_at", state: "withheld", type: "string", valueJson: null }],
  } });
  assert.doesNotMatch(markup, /SECRET-timestamp|Source time/);
});

test("a hidden field is matched by its top-level path: a same-named nested key in a visible compound field stays readable", () => {
  const bodyJson = JSON.stringify({
    account_id: "acct-SECRET-top",
    meta: { account_id: "acct-nested-visible" },
    rows: [{ account_id: "acct-array-visible" }],
    subject: "Re: lunch",
  });
  const markup = render({
    hiddenBodyFields: ["account_id"],
    record: {
      ...RECORD,
      bodyJson,
      fields: [
        { name: "subject", state: "visible", type: "string", valueJson: '"Re: lunch"' },
        { name: "meta", state: "visible", type: "object", valueJson: null },
        { name: "rows", state: "visible", type: "array", valueJson: null },
      ],
    },
  });
  assert.doesNotMatch(markup, /acct-SECRET-top/, "the hidden top-level value appears nowhere");
  assert.match(markup, /acct-nested-visible/, "the nested key in a visible compound field is shown");
  assert.match(markup, /acct-array-visible/, "the key inside a visible array of records is shown");
  // Raw JSON follows the same rule.
  const raw = /<pre>([\s\S]*?)<\/pre>/.exec(markup)?.[1] ?? "";
  assert.match(raw, /acct-nested-visible/);
  assert.doesNotMatch(raw, /acct-SECRET-top/);
});

test("an array body or unreadable JSON shows no Raw JSON while a field is hidden, so no hidden value can leak", () => {
  const cases: Array<[string, string]> = [
    ["an array body", JSON.stringify([{ account_id: "acct-SECRET-arr", subject: "Re: lunch" }])],
    ["unreadable JSON", '{"account_id":"acct-SECRET-bad", "subject": '],
  ];
  for (const [label, bodyJson] of cases) {
    const markup = render({
      hiddenBodyFields: ["account_id"],
      record: { ...RECORD, bodyJson, fields: [{ name: "subject", state: "visible", type: "string", valueJson: '"Re: lunch"' }] },
    });
    assert.doesNotMatch(markup, /acct-SECRET/, `${label}: no hidden value in the markup`);
  }
});

test("Raw JSON is labelled as normalized only when fields are hidden", () => {
  const hidden = render({ hiddenBodyFields: ["account_id"], record: HIDDEN_RECORD });
  assert.match(hidden, /Raw JSON \(normalized, hidden fields removed\)/);
  const shown = render({ record: HIDDEN_RECORD });
  assert.doesNotMatch(shown, /normalized/);
});

test("with nothing hidden, Raw JSON still shows the record text as it came", () => {
  const markup = render({ record: RECORD });
  assert.ok(markup.includes("Raw JSON"));
  assert.ok(markup.includes("conversation-42"));
});

test("a hidden or withheld Blob field offers no link or preview", () => {
  const blob = (name: string, state: "visible" | "withheld") => ({
    blobAffordance: { fieldName: name, href: "/blob/SECRET-blob-link", sizeBytes: 10, state: "available" as const },
    name,
    state,
    type: "blob",
    valueJson: null,
  });
  const base = { ...RECORD, bodyJson: JSON.stringify({ subject: "Re: lunch" }) };
  const subject = { name: "subject", state: "visible" as const, type: "string", valueJson: '"Re: lunch"' };
  const hidden = render({ hiddenBodyFields: ["photo"], record: { ...base, fields: [subject, blob("photo", "visible")] } });
  assert.doesNotMatch(hidden, /SECRET-blob-link|Open file/, "hidden by the page");
  const withheld = render({ record: { ...base, fields: [subject, blob("photo", "withheld")] } });
  assert.doesNotMatch(withheld, /SECRET-blob-link|Open file/, "withheld from this view");
  const shown = render({ record: { ...base, fields: [subject, blob("photo", "visible")] } });
  assert.match(shown, /SECRET-blob-link/, "a shown Blob still offers its link");
});

test("a shown Blob is chosen even when an earlier Blob field is hidden", () => {
  const field = (name: string, href: string) => ({
    blobAffordance: { fieldName: name, href, state: "available" as const },
    name,
    state: "visible" as const,
    type: "blob",
    valueJson: null,
  });
  const markup = render({
    hiddenBodyFields: ["photo"],
    record: { ...RECORD, bodyJson: "{}", fields: [field("photo", "/blob/SECRET-photo"), field("scan", "/blob/ok-scan")] },
  });
  assert.doesNotMatch(markup, /SECRET-photo/);
  assert.match(markup, /ok-scan/);
});

test("a record whose read address is unavailable shows no read request under Details", () => {
  Object.assign(globalThis, { React: { createElement } });
  const markup = renderToStaticMarkup(
    createElement(RecordInspector, {
      record: { ...RECORD, readUrl: "" },
      recordHref: null,
      streamRecordsHref: null,
    })
  );
  assert.doesNotMatch(markup, /Read request/);
  assert.doesNotMatch(markup, /GET /);
});

test("a failed image preview leaves the file link usable and a new file gets a fresh preview", async () => {
  const { JSDOM } = await import("jsdom");
  const React = await import("react");
  const dom = new JSDOM("<main></main>");
  const globals = { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.querySelector("main")!;
  const root = createRoot(container);
  const show = (href: string) => React.act(async () => {
    const record: ExplorerPeekData = {
      ...RECORD,
      bodyJson: JSON.stringify({ photo: { mime_type: "image/png" } }),
      fields: [{
        blobAffordance: { fieldName: "photo", href, state: "available" },
        name: "photo", state: "visible", type: "blob", valueJson: null,
      }],
    };
    root.render(createElement(RecordInspector, { record }));
  });
  try {
    await show("/blob/first");
    const image = container.querySelector(".rr-x-blob img");
    assert.ok(image);
    await React.act(async () => { image.dispatchEvent(new dom.window.Event("error")); });
    assert.equal(container.querySelector(".rr-x-blob img"), null);
    assert.equal(container.querySelector('.rr-x-blob [role="status"]')?.textContent, "Image preview unavailable.");
    assert.equal(container.querySelector(".rr-x-blob a")?.getAttribute("href"), "/blob/first");
    await show("/blob/second");
    assert.equal(container.querySelector(".rr-x-blob img")?.getAttribute("src"), "/blob/second");
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    for (const name of Object.keys(globals)) {
      const descriptor = previous[name];
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
