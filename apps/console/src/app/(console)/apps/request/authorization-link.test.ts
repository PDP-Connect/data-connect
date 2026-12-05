// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { stagedConsentHref } from "./authorization-link.ts";

const REQUEST = "urn:pdpp:pending-consent:abc";
const LINK = `/consent?request_uri=${encodeURIComponent(REQUEST)}`;
const offered = (origin: string) => `${origin}/consent?request_uri=${encodeURIComponent(REQUEST)}`;

test("the link is the console's own consent path, whichever host the server named", () => {
  for (const origin of [
    "https://vault.example.com",
    "http://localhost:3002",
    "http://127.0.0.1:7662",
    "http://reference:7662",
    "http://[::1]:7662",
    "https://as.example.test:8443",
  ]) {
    assert.equal(stagedConsentHref(offered(origin), REQUEST), LINK, origin);
  }
});

test("nothing the server sent is copied into the link", () => {
  const link = stagedConsentHref(offered("https://evil.example.test"), REQUEST) ?? "";
  assert.ok(link.startsWith("/consent?"), link);
  assert.ok(!link.includes("evil"), link);
  const parsed = new URL(link, "https://console.test");
  assert.equal(parsed.origin, "https://console.test");
  assert.deepEqual([...parsed.searchParams.entries()], [["request_uri", REQUEST]]);
});

test("an address that is not exactly the consent page for this request has no link", () => {
  const AS = "https://as.example.test";
  const bad = [
    `${offered(AS)}&request_uri=urn%3Apdpp%3Apending-consent%3Aevil`,
    `${offered(AS)}&next=https%3A%2F%2Fevil.example.test`,
    `${offered(AS)}#fragment`,
    `https://user:pw@as.example.test/consent?request_uri=${encodeURIComponent(REQUEST)}`,
    `${AS}/authorize?request_uri=${encodeURIComponent(REQUEST)}`,
    `${AS}/consent/extra?request_uri=${encodeURIComponent(REQUEST)}`,
    `${AS}/consent?request_uri=${encodeURIComponent("urn:pdpp:pending-consent:other")}`,
    `${AS}/consent`,
    `javascript:alert(1)`,
    `data:text/html,<b>x</b>`,
    "/consent?request_uri=urn%3Apdpp%3Apending-consent%3Aabc",
    "not an address",
    "",
  ];
  for (const url of bad) {
    assert.equal(stagedConsentHref(url, REQUEST), null, url);
  }
});

test("with no staged request there is no link", () => {
  assert.equal(stagedConsentHref(offered("https://as.example.test"), null), null);
  assert.equal(stagedConsentHref(offered("https://as.example.test"), ""), null);
});

test("a request uri with characters that need quoting stays one request_uri", () => {
  const odd = "urn:pdpp:x&request_uri=evil#frag y";
  const href = stagedConsentHref(`https://as.example.test/consent?request_uri=${encodeURIComponent(odd)}`, odd) ?? "";
  const parsed = new URL(href, "https://console.test");
  assert.deepEqual([...parsed.searchParams.entries()], [["request_uri", odd]]);
  assert.equal(parsed.hash, "");
});
