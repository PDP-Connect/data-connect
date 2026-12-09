// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RecordBody } from "@pdpp/brand-react";
import { browseKindLinkText, manifestFieldLabels } from "./record-field-words.ts";

Object.assign(globalThis, { React });

test("a manifest property title becomes the field label", () => {
  const labels = manifestFieldLabels({ schema: { properties: { appid: { title: "Steam app number", type: "integer" }, name: { type: "string" } } } });
  assert.deepEqual(labels, { appid: "Steam app number" });
});

test("the link names the kind", () => {
  assert.equal(browseKindLinkText("Your owned games"), "Browse all owned games →");
  assert.equal(browseKindLinkText("Playtime"), "Browse all playtime →");
});

test("a field without a manifest label reads as words, not run-together ids", () => {
  const html = renderToStaticMarkup(createElement(RecordBody, { data: { appid: 401, userid: "7656" }, stream: "owned_games" }));
  assert.match(html, />App id</);
  assert.match(html, />User id</);
});

test("fieldLabels from the manifest win over the fallback", () => {
  const html = renderToStaticMarkup(createElement(RecordBody, { data: { appid: 401 }, fieldLabels: { appid: "Game number" }, stream: "owned_games" }));
  assert.match(html, />Game number</);
});


test("a schema description never becomes a field label", () => {
  assert.deepEqual(manifestFieldLabels({ schema: { properties: { duration: { description: "Time played in minutes" }, other: { type: "number" } } } }), {});
});

test("Browse all keeps the service spelling and names the saved account when available", () => {
  assert.equal(
    browseKindLinkText("Your Example Mail messages", { serviceName: "Example Mail", line: "Example Mail · Work" }),
    "Browse all Example Mail messages in Example Mail · Work →",
  );
  assert.equal(
    browseKindLinkText("Your Example Mail messages", { serviceName: "Example Mail", line: "Example Mail" }),
    "Browse all Example Mail messages →",
  );
});
