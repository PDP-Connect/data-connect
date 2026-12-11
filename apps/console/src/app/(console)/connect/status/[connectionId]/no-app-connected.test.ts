// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { noAppConnected } from "./no-app-connected.ts";

test("an empty app list means no app is connected", async () => {
  assert.equal(await noAppConnected(async () => []), true);
});

test("a failed or unavailable read says nothing", async () => {
  assert.equal(await noAppConnected(async () => null), false);
  assert.equal(await noAppConnected(async () => { throw new Error("down"); }), false);
});

test("a slow read does not hold the page: it falls back to unknown", async () => {
  const started = Date.now();
  const never = new Promise<never>(() => undefined);
  assert.equal(await noAppConnected(() => never, 20), false);
  assert.ok(Date.now() - started < 1000);
});

test("a read that answers inside the limit is used", async () => {
  const quick = new Promise<[]>((resolve) => setTimeout(resolve, 5, []));
  assert.equal(await noAppConnected(() => quick, 500), true);
});
