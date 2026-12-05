// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { stagedAuthorizationHref } from "./authorization-link.ts";

const AS = "https://as.example.test";
const REQUEST = "urn:pdpp:pending-consent:abc";
const good = `${AS}/consent?request_uri=${encodeURIComponent(REQUEST)}`;

test("the staged authorization link is the authorization server's own consent page for this request", () => {
  assert.equal(stagedAuthorizationHref(good, AS, REQUEST), good);
});

test("a link that is not the authorization server's consent page for this request is plain text", () => {
  const refused = [
    "javascript:alert(1)",
    "data:text/html,<script>1</script>",
    "not a url",
    "/consent?request_uri=x",
    "//as.example.test/consent",
    `http://as.example.test/consent?request_uri=${encodeURIComponent(REQUEST)}`,
    `https://evil.example.test/consent?request_uri=${encodeURIComponent(REQUEST)}`,
    `https://as.example.test.evil.test/consent?request_uri=${encodeURIComponent(REQUEST)}`,
    `https://user:pw@as.example.test/consent?request_uri=${encodeURIComponent(REQUEST)}`,
    `${AS}/other?request_uri=${encodeURIComponent(REQUEST)}`,
    `${AS}/consent?request_uri=${encodeURIComponent("urn:pdpp:pending-consent:other")}`,
    `${AS}/consent`,
  ];
  for (const url of refused) {
    assert.equal(stagedAuthorizationHref(url, AS, REQUEST), null, url);
  }
});

test("without a known authorization server origin or request there is no link", () => {
  assert.equal(stagedAuthorizationHref(good, null, REQUEST), null);
  assert.equal(stagedAuthorizationHref(good, "not a url", REQUEST), null);
  assert.equal(stagedAuthorizationHref(good, AS, null), null);
});

test("plain http is a link only on this computer, and only to this computer's authorization server", () => {
  const local = "http://127.0.0.1:7662";
  const url = `${local}/consent?request_uri=${encodeURIComponent(REQUEST)}`;
  assert.equal(stagedAuthorizationHref(url, local, REQUEST), url);
  const localhost = "http://localhost:7662";
  assert.equal(
    stagedAuthorizationHref(`${localhost}/consent?request_uri=${encodeURIComponent(REQUEST)}`, localhost, REQUEST),
    `${localhost}/consent?request_uri=${encodeURIComponent(REQUEST)}`
  );
  // A server named by an ordinary host is https only, even if the staged link and the origin agree on http.
  const lan = "http://as.example.test";
  assert.equal(stagedAuthorizationHref(`${lan}/consent?request_uri=${encodeURIComponent(REQUEST)}`, lan, REQUEST), null);
  // A loopback link does not match a different server's origin.
  assert.equal(stagedAuthorizationHref(url, AS, REQUEST), null);
});
