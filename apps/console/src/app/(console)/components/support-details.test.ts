// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSupportClipboard, buildSupportDetails, redactSupportText, safeDigest, supportRouteLabel } from "./support-details.ts";

const FAKE = "fake-secret-value-0000";
const NOW = new Date("2026-12-01T00:00:00Z");

test("a message with URLs, headers, emails and keys copies none of them", () => {
  const error = Object.assign(
    new Error(
      `fetch https://user:pw@example.test/api/x?token=${FAKE} failed; Authorization: Bearer ${FAKE}; ` +
        `Authorization: Digest username="u", response="${FAKE}"; owner mail ada@example.test; api_key=${FAKE}`
    ),
    { digest: "1234567890" }
  );
  const text = buildSupportDetails({ error, now: NOW, page: "Settings", version: "1.2.3" });
  assert.doesNotMatch(text, new RegExp(FAKE));
  assert.doesNotMatch(text, /example\.test|user:pw|token=|ada@/);
  assert.match(text, /Page: Settings/);
  assert.match(text, /Time: 2026-12-01T00:00:00\.000Z/);
  assert.match(text, /Version: 1\.2\.3/);
  assert.match(text, /Digest: 1234567890/);
});

test("the route is a fixed label: ids and emails in the path never leave", () => {
  const out = JSON.parse(buildSupportClipboard({ details: "x", now: NOW, pathname: "/sources/acct-12345/ada@example.test/records" }));
  assert.equal(out.page, "Data sources");
  assert.doesNotMatch(JSON.stringify(out), /acct-12345|ada@/);
  assert.equal(supportRouteLabel("/"), "Home");
  assert.equal(supportRouteLabel("/who-knows/ada@example.test"), "Other page");
});

test("a digest is copied only when it has the shape of one; the error name is never copied", () => {
  assert.equal(safeDigest("1234567890"), "1234567890");
  assert.equal(safeDigest("a1b2c3d4e5f6a7b8"), "a1b2c3d4e5f6a7b8");
  assert.equal(safeDigest("ada@example.test"), null);
  assert.equal(safeDigest(undefined), null);
  const text = buildSupportDetails({ error: Object.assign(new TypeError("boom"), { digest: "not a digest" }), page: "Explore" });
  assert.doesNotMatch(text, /Digest|TypeError|not a digest/);
});

test("a secret that straddles the cut is removed before the cut", () => {
  const filler = "x".repeat(285);
  const message = `${filler} api_key=${FAKE}`;
  const out = redactSupportText(message);
  assert.doesNotMatch(out, /api_key=fake|fake-sec|secret-value/);
  assert.ok(out.length <= 300);
});

test("the clipboard text redacts the details line by line and keeps the lines", () => {
  const out = JSON.parse(buildSupportClipboard({ details: `Server diagnostics. Error: password=${FAKE}\nMail: ada@example.test`, now: NOW, pathname: "/deployment/technical" }));
  assert.doesNotMatch(out.details, new RegExp(`${FAKE}|ada@`));
  assert.match(out.details, /\n/);
  assert.equal(out.page, "Server checks");
});

test("ordinary words survive", () => {
  assert.equal(redactSupportText("Network request failed"), "Network request failed");
});
