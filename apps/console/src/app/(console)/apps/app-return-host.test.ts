// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { isSharedReturnHost } from "./app-access.ts";

test("a return host that many programs can use is never evidence of who an app is", () => {
  for (const host of [
    "localhost", "localhost.", "app.localhost", "127.0.0.1", "127.1.2.3", "[::1]", "::1", "[::]",
    "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.1.1", "100.64.0.1", "0.0.0.0",
    "[fd00::1]", "[fe80::1]", "[::ffff:7f00:1]", "[::ffff:c0a8:101]",
    "printer", "nas.local", "build.internal", "router.lan", "x.home.arpa", "box.localdomain", "wiki.intranet",
    "this computer", "no address given", "", "user@host.example", "host.example/path",
  ]) {
    assert.equal(isSharedReturnHost(host), true, `"${host}" is shared`);
  }
});

test("a public host is evidence, because the sign-in goes to whoever runs it", () => {
  for (const host of [
    "claude.ai", "www.chatgpt.com", "app.example.org", "example.test:8443", "8.8.8.8", "172.32.0.1", "172.15.0.1",
    "100.63.0.1", "100.128.0.1", "[2606:4700::1111]",
  ]) {
    assert.equal(isSharedReturnHost(host), false, `"${host}" is public`);
  }
});
