// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSupportDetails, redactForSupport } from "./support-details.ts";

const SECRET = "ZXQ9-kd83HJ2mnP0aBcDe7Fg5Rt";

test("a message with a token and a URL with ?token= copies neither", () => {
  const error = Object.assign(new Error(`fetch https://user:pw@example.test/api/x?token=${SECRET} failed; Authorization: Bearer ${SECRET}; api_key=${SECRET}`), { digest: "d123" });
  const text = buildSupportDetails({ error, now: new Date("2026-12-01T00:00:00Z"), page: "Settings", version: "1.2.3" });
  assert.doesNotMatch(text, new RegExp(SECRET));
  assert.doesNotMatch(text, /user:pw|token=|pw@/);
  assert.match(text, /example\.test\/api\/x/);
  assert.match(text, /Page: Settings/);
  assert.match(text, /Time: 2026-12-01T00:00:00\.000Z/);
  assert.match(text, /Version: 1\.2\.3/);
  assert.match(text, /Digest: d123/);
});

test("without a digest the error name stands in, and cookies are removed", () => {
  const text = buildSupportDetails({ error: new TypeError("bad cookie: sid=abc123"), page: "Explore" });
  assert.match(text, /Error: TypeError/);
  assert.doesNotMatch(text, /abc123/);
});

test("ordinary words survive", () => {
  assert.equal(redactForSupport("Network request failed"), "Network request failed");
});
