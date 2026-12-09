// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CredentialFields } from "./credential-fields.tsx";
import { splitHelpText } from "./credential-help.ts";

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
  assert.match(html, /href="https:\/\/steamcommunity\.com\/my\/profile"[^>]*>Open steamcommunity\.com<\/a>/);
  assert.doesNotMatch(html.replace(/<[^>]+>/g, ""), /https:\/\//);
  assert.doesNotMatch(html, /<details/);
});
