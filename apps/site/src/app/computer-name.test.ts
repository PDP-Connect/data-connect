// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What the download button says on each kind of device, from real user agent strings. The rule: never a phone or a tablet a desktop build by an operating system's name.

import assert from "node:assert/strict";
import test from "node:test";
import { computerName } from "./computer-name.ts";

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
  assert.equal(computerName(AGENTS.mac, 0), "Mac");
  assert.equal(computerName(AGENTS.macChrome, 0), "Mac");
  assert.equal(computerName(AGENTS.windows, 0), "Windows");
  assert.equal(computerName(AGENTS.linux, 0), "Linux");
  assert.equal(computerName(AGENTS.linuxFirefox, 0), "Linux");
});

test("a touch-screen Windows computer is still a Windows computer", () => {
  assert.equal(computerName(AGENTS.windows, 10), "Windows");
});

test("a phone or a tablet is never named: the button stays plain", () => {
  assert.equal(computerName(AGENTS.iPhoneSafari, 5), null);
  assert.equal(computerName(AGENTS.iPadChrome, 5), null);
  // Android's agent says Linux, and it must still be plain.
  assert.match(AGENTS.androidChrome, /Linux/);
  assert.equal(computerName(AGENTS.androidChrome, 5), null);
  assert.equal(computerName(AGENTS.androidTablet, 5), null);
  assert.equal(computerName(AGENTS.windowsPhone, 5), null);
});

test("iPadOS Safari sends the agent of a Mac: a Mac agent with touch points is an iPad", () => {
  assert.equal(computerName(AGENTS.iPadMacAgent, 5), null);
  assert.equal(computerName(AGENTS.iPadMacAgent, 2), null);
  // A Mac has no touch screen; one touch point is how some desktop browsers report a mouse.
  assert.equal(computerName(AGENTS.iPadMacAgent, 1), "Mac");
  assert.equal(computerName(AGENTS.iPadMacAgent, 0), "Mac");
});

test("ChromeOS gets the plain button: no installer runs there, though its agent says X11", () => {
  assert.match(AGENTS.chromeOS, /X11/);
  assert.equal(computerName(AGENTS.chromeOS, 0), null);
});

test("an empty or unknown agent gets the plain button", () => {
  assert.equal(computerName("", 0), null);
  assert.equal(computerName("curl/8.0", 0), null);
});
