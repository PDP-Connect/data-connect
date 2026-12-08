// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PAGE_FILE = `${HERE}page.tsx`;

const WEB_PUSH_SETTINGS_RE = /<WebPushSettings plain deviceZone=\{deviceZone\} deviceNow=\{deviceNow\} config=\{state\.config\} subscriptions=\{state\.subscriptions\} \/>/;
const WEB_PUSH_CONFIG_RE = /getWebPushConfig\(\)/;
const WEB_PUSH_SUBSCRIPTIONS_RE = /listWebPushSubscriptions\(\)/;
const DEVICE_SCOPED_COPY_RE = /A message on this device when a data source needs you\./;
const OLD_PAGE_COPY_RE = /Enable owner-action alerts|What DataConnect sends/;

test("notifications page renders the Web Push setup surface from live owner state", async () => {
  const src = await readFile(PAGE_FILE, "utf8");

  assert.match(src, WEB_PUSH_CONFIG_RE);
  assert.match(src, WEB_PUSH_SUBSCRIPTIONS_RE);
  assert.match(src, WEB_PUSH_SETTINGS_RE);
  // DIRECTION.md, Notifications: the page says in one short sentence what the person gets.
  assert.match(src, DEVICE_SCOPED_COPY_RE);
  assert.doesNotMatch(src, OLD_PAGE_COPY_RE);
});

test("notifications keeps technical information off the plain page", async () => {
  const page = await readFile(PAGE_FILE, "utf8");
  assert.doesNotMatch(page, /<details/);
  assert.match(page, /<WebPushSettings plain/);
});
