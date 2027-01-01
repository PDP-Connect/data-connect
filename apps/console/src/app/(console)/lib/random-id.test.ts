// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomId } from "./random-id.ts";

test("an id is made where the browser has no crypto.randomUUID", (t) => {
  // An own property hides the method, as on a page served over plain http.
  Object.defineProperty(crypto, "randomUUID", { configurable: true, value: undefined });
  t.after(() => Reflect.deleteProperty(crypto, "randomUUID"));
  const first = randomId();
  assert.match(first, /^[0-9a-f]{32}$/);
  assert.notEqual(randomId(), first);
});
