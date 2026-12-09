// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildRecordPreview, classifyRecordKind, parseFieldRole } from "@pdpp/display";
import { exploreRecordSecond } from "../explore/explore-presentation.ts";
import * as detail from "../sources/[connector]/[stream]/[recordKey]/record-title.ts";
import { navTrail } from "./navigation-trail.ts";
import { RecordPage } from "./record-page.tsx";

Object.assign(globalThis, { React });
const stamp = "2026-12-06T18:00:00.000Z";
const written = "Dec 6, 2026";
const fixture = { message_id: "fixture-id", subject: "Confirm the library pickup", sender: "Taylor Reed", snippet: "The front desk has your package." };
const exhibit = {
  subject: { x_pdpp_role: "primary-title" }, sender: { x_pdpp_role: "actor" }, snippet: { x_pdpp_role: "secondary" },
};
const dataSource = "Mail account";
const streamLabel = "Your mail";

function render(data: Record<string, unknown>, properties?: Record<string, unknown>, capabilities?: Record<string, { granted?: boolean; role?: string }>, stream = "messages") {
  const from = { displayAt: stamp, language: "en-US", now: Date.UTC(2026, 11, 7), sourceName: dataSource, zone: 0 };
  const trail = navTrail("/data-sources", { label: dataSource }, { label: streamLabel });
  const model = detail.recordDetailModel?.(data, capabilities, properties, stream, "Message", from);
  // Until the route gains the shared detail model, render its exact existing list-origin path.
  if (!model) {
    const roles = Object.fromEntries(Object.entries(capabilities ?? {}).flatMap(([name, field]) => {
      const role = parseFieldRole(field.role);
      return role ? [[name, role]] : [];
    }));
    const kind = classifyRecordKind(stream, data, undefined, undefined, roles).kind;
    const preview = detail.recordTitlePreview(buildRecordPreview(kind, data, undefined, roles), kind, stream, "Message", from);
    const second = exploreRecordSecond({ stream, preview, recordLabel: "Message", connectionDisplayName: dataSource }, { account: dataSource });
    return renderToStaticMarkup(React.createElement(RecordPage, { title: preview.title ?? "Record", origin: [second, written].join(" · "), trail, technical: "/details", foldFields: false, fields: React.createElement("p", null, String(data.snippet ?? "")) }));
  }
  return renderToStaticMarkup(React.createElement(RecordPage, {
    title: model.preview.title ?? "Record", origin: written, sender: model.sender, body: model.body,
    trail, technical: "/details", foldFields: false,
  }));
}

test("individual mail: the declared subject is the H1; attributed sender and date are grey; body is rendered once", () => {
  const html = render(fixture, exhibit, { snippet: { role: "secondary" } });
  assert.match(html, /<h1[^>]*>Confirm the library pickup<\/h1>/);
  assert.match(html, /From Taylor Reed · Dec 6, 2026/);
  assert.equal(html.split(fixture.snippet).length - 1, 1);
  assert.equal(html.split(dataSource).length - 1, 1);
});

test("ordinary record origin is only its date; its breadcrumb information is not echoed", () => {
  const html = render({ order_name: "Winter coat" }, { order_name: { x_pdpp_role: "primary-title" } }, undefined, "orders");
  assert.equal(html.split(dataSource).length - 1, 1);
  assert.equal(html.split(streamLabel).length - 1, 1);
  assert.match(html, />Dec 6, 2026<\/p>/);
});

test("an explicit denied role never becomes a title, sender, or body through the manifest fallback", () => {
  const html = render(fixture, exhibit, { subject: { granted: false }, sender: { granted: false }, snippet: { granted: false } });
  assert.doesNotMatch(html, /Confirm the library pickup|Taylor Reed|The front desk has your package/);
});

test("a declared subject stays visible beyond the generic preview field limit", () => {
  const data = {
    labels: ["INBOX"], attachment_count: 0, is_draft: false, is_important: false,
    is_archived: false, is_muted: false, is_starred: false, ...fixture,
    snippet: "See the update at https://example.invalid/pickup.",
  };
  const html = render(data, exhibit, { snippet: { role: "secondary" } });
  assert.match(html, /<h1[^>]*>Confirm the library pickup<\/h1>/);
  assert.equal(html.split(data.snippet).length - 1, 1);
});

test("the detail model keeps manifest roles only for visible fields", () => {
  const model = detail.recordDetailModel(
    { label: "Example library", additional: true, marker: true },
    { label: { granted: true }, marker: { granted: false } },
    { label: { x_pdpp_role: "primary-title" }, marker: { x_pdpp_role: "secondary" } },
    "libraries",
    "Library",
    { displayAt: stamp, language: "en-US", sourceName: dataSource, zone: 0 },
  );
  assert.deepEqual(model.visible, { label: "Example library", additional: true });
  assert.equal(model.declaredRoles.label, "primary-title");
  assert.equal(model.declaredRoles.marker, undefined);
  assert.equal(model.preview.title, "Example library");
});

test("the detail model has no record values when the field policy is unknown", () => {
  const model = detail.recordDetailModel(
    { label: "Example library" },
    undefined,
    { label: { x_pdpp_role: "primary-title" } },
    "libraries",
    "Library",
    { displayAt: stamp, language: "en-US", sourceName: dataSource, zone: 0 },
  );
  assert.deepEqual(model.visible, {});
  assert.deepEqual(model.declaredRoles, {});
  assert.equal(model.body, undefined);
  assert.equal(model.sender, undefined);
});
