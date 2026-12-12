// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CredentialFields } from "./credential-fields.tsx";
import { firstEmptyRequiredField, splitHelpText } from "./credential-help.ts";

Object.assign(globalThis, { React });

const LONG = "Enter your 17-digit SteamID64, or the custom profile name from your Steam profile URL. Use https://steamcommunity.com/my/profile while logged in: copy the number after '/profiles/', or the name after '/id/'. Do not enter your Steam login username or display name.";

test("long help separates the first sentence from the additional instructions", () => {
  const { more, short } = splitHelpText(LONG);
  assert.equal(short, "Enter your 17-digit SteamID64, or the custom profile name from your Steam profile URL.");
  assert.match(more ?? "", /^Use https:\/\/steamcommunity\.com/);
  assert.equal(splitHelpText("One short line.").more, null);
});

test("the field shows the complete instructions beside the input", () => {
  const html = renderToStaticMarkup(
    React.createElement(CredentialFields, { fields: [{ autocomplete: null, helpText: LONG, label: "Steam identity", name: "steamid", placeholder: null, required: true, secret: false, type: "text" }], idPrefix: "key", required: true }),
  );
  assert.match(html, /id="key-steamid-help">Enter your 17-digit SteamID64/);
  assert.match(html, /href="https:\/\/steamcommunity\.com\/my\/profile"[^>]*>steamcommunity\.com<\/a>/);
  assert.match(html.replace(/<[^>]+>/g, ""), /Use steamcommunity\.com while logged in/);
  assert.doesNotMatch(html, />Open steamcommunity/);
  assert.doesNotMatch(html.replace(/<[^>]+>/g, ""), /https:\/\//);
  assert.doesNotMatch(html, /<details/);
});

const FIELDS = [
  { label: "Username", name: "username", required: true },
  { label: "Password", name: "password", required: true },
  { label: "Note", name: "note", required: false },
];
const reading = (values: Record<string, string>) => (name: string) => values[name] ?? "";

test("a required capture waits for its first empty required field", () => {
  assert.equal(firstEmptyRequiredField(FIELDS, reading({}), true)?.name, "username");
  assert.equal(firstEmptyRequiredField(FIELDS, reading({ username: "a", password: "  " }), true)?.name, "password");
  assert.equal(firstEmptyRequiredField(FIELDS, reading({ username: "a", password: "b" }), true), null);
});

test("an optional capture accepts a blank form but needs every required field once one is filled", () => {
  assert.equal(firstEmptyRequiredField(FIELDS, reading({}), false), null);
  assert.equal(firstEmptyRequiredField(FIELDS, reading({ username: "  ", note: "" }), false), null);
  assert.equal(firstEmptyRequiredField(FIELDS, reading({ username: "a" }), false)?.name, "password");
  assert.equal(firstEmptyRequiredField(FIELDS, reading({ note: "x" }), false)?.name, "username");
  assert.equal(firstEmptyRequiredField(FIELDS, reading({ username: "a", password: "b" }), false), null);
});
