// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { stagedConsentHref } from "./authorization-link.ts";

const AS = "https://as.example.test";
const REQUEST = "urn:pdpp:pending-consent:abc";
const canonical = `${AS}/consent?request_uri=${encodeURIComponent(REQUEST)}`;

test("the staged link is the authorization server's own consent page with exactly the staged request", () => {
  assert.equal(stagedConsentHref(AS, REQUEST), canonical);
  // Only the origin of the server counts: a path, query or fragment on it is not carried into the link.
  assert.equal(stagedConsentHref(`${AS}/some/path?a=1#frag`, REQUEST), canonical);
  // Sign-in details on the configured origin are not carried either.
  assert.equal(stagedConsentHref("https://user:pw@as.example.test", REQUEST), canonical);
  const link = new URL(stagedConsentHref(AS, REQUEST) ?? "");
  assert.deepEqual([...link.searchParams.keys()], ["request_uri"]);
  assert.equal(link.hash, "");
  assert.equal(link.username, "");
});

test("a request uri with characters that need quoting stays one request_uri", () => {
  const odd = "urn:pdpp:x&request_uri=evil#frag y";
  const link = new URL(stagedConsentHref(AS, odd) ?? "");
  assert.deepEqual([...link.searchParams.entries()], [["request_uri", odd]]);
  assert.equal(link.hash, "");
});

test("without a usable authorization server origin or a staged request there is no link", () => {
  assert.equal(stagedConsentHref(null, REQUEST), null);
  assert.equal(stagedConsentHref("not a url", REQUEST), null);
  assert.equal(stagedConsentHref("javascript:alert(1)", REQUEST), null);
  assert.equal(stagedConsentHref(AS, null), null);
  assert.equal(stagedConsentHref(AS, ""), null);
});

test("plain http is a link only on this computer", () => {
  assert.equal(stagedConsentHref("http://127.0.0.1:7662", REQUEST), `http://127.0.0.1:7662/consent?request_uri=${encodeURIComponent(REQUEST)}`);
  assert.equal(stagedConsentHref("http://localhost:7662", REQUEST), `http://localhost:7662/consent?request_uri=${encodeURIComponent(REQUEST)}`);
  assert.equal(stagedConsentHref("http://[::1]:7662", REQUEST), `http://[::1]:7662/consent?request_uri=${encodeURIComponent(REQUEST)}`);
  assert.equal(stagedConsentHref("http://as.example.test", REQUEST), null);
});

// Risk: a host name that only starts with "127." (a name anyone can register) counted as this computer, so a plain
// http link to another machine was offered. Oracle: only 127.0.0.0/8 addresses, "localhost" and ::1 qualify.
test("a host name that only begins with 127. is not this computer", () => {
  for (const origin of ["http://127.example.com", "http://127.0.0.1.example.com", "http://127.0.0.1.nip.io:7662", "http://127.evil.test"]) {
    assert.equal(stagedConsentHref(origin, REQUEST), null, origin);
  }
  assert.equal(stagedConsentHref("http://127.0.0.2:7662", REQUEST), `http://127.0.0.2:7662/consent?request_uri=${encodeURIComponent(REQUEST)}`);
  assert.equal(stagedConsentHref("http://127.1:7662", REQUEST), `http://127.0.0.1:7662/consent?request_uri=${encodeURIComponent(REQUEST)}`);
  assert.equal(stagedConsentHref("http://128.0.0.1:7662", REQUEST), null);
});
