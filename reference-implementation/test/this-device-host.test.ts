// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Risk: a gate decides "this request comes from this device" from the text of a host name, so a public name
 * that only starts with 127. (127.evil.example, 127.0.0.1.nip.io) or ends with .localhost passes as the device.
 * Oracle: the address rules themselves. Only `localhost`, 127.0.0.0/8 and ::1 (and the IPv4-mapped form of
 * 127.0.0.0/8) written as literals name this device; every DNS name that is not exactly `localhost` does not,
 * whatever it resolves to, and neither does shorthand IPv4.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { isThisDeviceHost } from "../server/this-device-host.ts";

test("loopback addresses and the exact name localhost are this device", () => {
  for (const host of [
    "localhost",
    "LOCALHOST",
    "127.0.0.1",
    "127.1.2.3",
    "127.255.255.254",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "::ffff:127.0.0.1",
    "[::ffff:7f00:1]",
  ]) {
    assert.equal(isThisDeviceHost(host), true, host);
  }
});

test("a name is not this device because of how it starts or ends, nor because it resolves to loopback", () => {
  for (const host of [
    "127.evil.example",
    "localhost.",
    "[localhost]",
    "[127.0.0.1]",
    "127.1",
    "0x7f.1",
    "2130706433",
    "127.0.0.256",
    "127.0.0.01",
    "::ffff:10.0.0.1",
    "fe80::1%eth0",
    "127.0.0.1.nip.io",
    "127.0.0.1.evil.example",
    "localtest.me",
    "attacker.example",
    "x.localhost",
    "localhost.evil.example",
    "abc-123.lhr.life",
    "my-laptop",
    "printer.local",
    "0.0.0.0",
    "::",
    "10.0.0.1",
    "192.168.1.20",
    "128.0.0.1",
    "127.0.0.1:80",
    "[::1",
    "",
    "   ",
    "127.0.0.1/x",
    "user@127.0.0.1",
  ]) {
    assert.equal(isThisDeviceHost(host), false, host);
  }
  assert.equal(isThisDeviceHost(undefined), false);
  assert.equal(isThisDeviceHost(null), false);
});
