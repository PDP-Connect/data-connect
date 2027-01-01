// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What each kind of device is taken for, from real user agent strings. The rule: a phone or a tablet is never taken for a computer.

import assert from "node:assert/strict";
import test from "node:test";
import { deviceOf, saysIntel } from "./device.ts";

const AGENTS = {
  androidChrome: "Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
  androidTablet: "Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  chromeOS: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  iPadChrome: "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.153 Mobile/15E148 Safari/604.1",
  iPadMacAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
  iPhoneSafari: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  linuxFirefox: "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
  macChrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  windowsPhone: "Mozilla/5.0 (Windows Phone 10.0; Android 6.0.1; Microsoft; Lumia 950) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/52.0.2743.116 Mobile Safari/537.36 Edge/15.15254",
} as const;

test("a computer is named by its system", () => {
  assert.equal(deviceOf(AGENTS.mac, 0), "Mac");
  assert.equal(deviceOf(AGENTS.macChrome, 0), "Mac");
  assert.equal(deviceOf(AGENTS.windows, 0), "Windows");
  assert.equal(deviceOf(AGENTS.linux, 0), "Linux");
  assert.equal(deviceOf(AGENTS.linuxFirefox, 0), "Linux");
});

test("a touch-screen Windows computer is still a Windows computer", () => {
  assert.equal(deviceOf(AGENTS.windows, 10), "Windows");
});

test("a phone or a tablet is a phone, whatever computer its agent mentions", () => {
  assert.equal(deviceOf(AGENTS.iPhoneSafari, 5), "phone");
  assert.equal(deviceOf(AGENTS.iPadChrome, 5), "phone");
  // Android's agent says Linux.
  assert.match(AGENTS.androidChrome, /Linux/);
  assert.equal(deviceOf(AGENTS.androidChrome, 5), "phone");
  assert.equal(deviceOf(AGENTS.androidTablet, 5), "phone");
  assert.equal(deviceOf(AGENTS.windowsPhone, 5), "phone");
});

test("iPadOS Safari sends the agent of a Mac: a Mac agent with touch points is an iPad", () => {
  assert.equal(deviceOf(AGENTS.iPadMacAgent, 5), "phone");
  assert.equal(deviceOf(AGENTS.iPadMacAgent, 2), "phone");
  // A Mac has no touch screen; one touch point is how some desktop browsers report a mouse.
  assert.equal(deviceOf(AGENTS.iPadMacAgent, 1), "Mac");
  assert.equal(deviceOf(AGENTS.iPadMacAgent, 0), "Mac");
});

test("a Linux agent with touch points may be an Android tablet asking for desktop sites, so it is unknown", () => {
  assert.equal(deviceOf(AGENTS.linux, 5), null);
  assert.equal(deviceOf(AGENTS.linux, 1), "Linux");
});

test("ChromeOS and Linux on another processor are no computer an installer runs on, though their agents say X11", () => {
  assert.match(AGENTS.chromeOS, /X11/);
  assert.equal(deviceOf(AGENTS.chromeOS, 0), null);
  for (const processor of ["aarch64", "arm64", "armv7l", "i686", "riscv64"]) assert.equal(deviceOf(AGENTS.linuxFirefox.replace("x86_64", processor), 0), null, processor);
});

test("an empty or unknown agent is unknown", () => {
  assert.equal(deviceOf("", 0), null);
  assert.equal(deviceOf("curl/8.0", 0), null);
});

test("a Mac is Intel only when the browser's own report says so", async () => {
  const report = (architecture: string) => ({ getHighEntropyValues: async () => ({ architecture }) });
  assert.equal(await saysIntel(report("x86")), true);
  assert.equal(await saysIntel(report("arm")), false);
  assert.equal(await saysIntel(report("")), undefined);
  // Safari and Firefox have no report, and a browser may refuse to give one.
  assert.equal(await saysIntel(undefined), undefined);
  assert.equal(await saysIntel({ getHighEntropyValues: () => Promise.reject(new Error("refused")) }), undefined);
});
