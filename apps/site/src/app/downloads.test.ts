// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Which file each visitor is offered, with every file there, with some missing, and when nobody can tell.

import assert from "node:assert/strict";
import test from "node:test";
import { type Downloads, INSTALLERS, LATEST_DOWNLOAD, type Offer, offerFor, PLAIN, readDownloads, RELEASES } from "./downloads.ts";

const at = (name: string) => `/download/DataConnect_1.2.3_${name}`;
const OTHERS = { linuxAppImage: { url: at("amd64.AppImage") }, linuxDeb: { url: at("amd64.deb") }, windows: { url: at("x64-setup.exe") } };
const SIGNED: Downloads = { ...OTHERS, macApple: { url: at("aarch64_signed.dmg") }, macIntel: { url: at("x86_64_signed.dmg") } };

const words = (offer: Offer) => offer.line.map((part) => (typeof part === "string" ? part : `[${part.label}]`)).join(" ");
const ANYWHERE = "Free and open source. Runs on your computer or your own server.";

const links = (offer: Offer) => offer.line.flatMap((part) => (typeof part === "string" ? [] : [part.href]));

test("a Mac gets the signed Apple chip file, with the signed Intel one beside it", () => {
  const offer = offerFor("Mac", false, SIGNED);
  assert.deepEqual(offer.button, { href: at("aarch64_signed.dmg"), label: "Download for Mac" });
  assert.equal(words(offer), "Free and open source. For Apple chip Macs. [Get the Intel version]");
  assert.deepEqual(links(offer), [at("x86_64_signed.dmg")]);
});

test("a Mac whose browser says it is Intel gets the two the other way round", () => {
  const offer = offerFor("Mac", true, SIGNED);
  assert.equal(offer.button.href, at("x86_64_signed.dmg"));
  assert.equal(words(offer), "Free and open source. For Intel Macs. [Get the Apple chip version]");
  assert.deepEqual(links(offer), [at("aarch64_signed.dmg")]);
});

test("a Mac whose browser does not tell its chip gets the Apple chip file and where to look", () => {
  const offer = offerFor("Mac", undefined, SIGNED);
  assert.equal(offer.button.href, at("aarch64_signed.dmg"));
  assert.equal(words(offer), "Free and open source. For Apple chip Macs. Not sure? Apple menu > About This Mac. [Get the Intel version]");
  assert.equal(words(offerFor("Mac", undefined, { ...OTHERS, macIntel: SIGNED.macIntel })), "Free and open source. [Get the Intel version]");
});

test("a Mac file the release lacks is never linked: the button goes to the release's page", () => {
  const offer = offerFor("Mac", false, { ...OTHERS, macIntel: SIGNED.macIntel });
  assert.deepEqual(offer.button, { href: RELEASES, label: "See all downloads" });
  assert.equal(words(offer), "Free and open source. [Get the Intel version]");
  const none = offerFor("Mac", false, OTHERS);
  assert.deepEqual(none.button, { href: RELEASES, label: "See all downloads" });
  assert.equal(words(none), ANYWHERE);
});

test("Windows and Linux get their own files", () => {
  assert.deepEqual(offerFor("Windows", false, SIGNED).button, { href: at("x64-setup.exe"), label: "Download for Windows" });
  assert.equal(words(offerFor("Windows", false, SIGNED)), ANYWHERE);
  const linux = offerFor("Linux", false, SIGNED);
  assert.deepEqual(linux.button, { href: at("amd64.deb"), label: "Download for Linux" });
  assert.equal(words(linux), "Free and open source. For Debian and Ubuntu. [Get the AppImage]");
  assert.equal(offerFor("Linux", false, { linuxAppImage: OTHERS.linuxAppImage }).button.href, at("amd64.AppImage"));
  assert.equal(offerFor("Windows", false, {}).button.href, RELEASES);
  assert.equal(offerFor("Linux", false, {}).button.href, RELEASES);
});

test("a phone is never given an installer, whatever the release has", () => {
  for (const files of [SIGNED, null]) {
    const offer = offerFor("phone", false, files);
    assert.equal(offer.button.label, "Send link to your computer");
    assert.equal(offer.button.href, "mailto:?subject=DataConnect&body=https%3A%2F%2Fdataconnectapp.com");
    assert.deepEqual(links(offer), []);
  }
});

test("until the files are known, and when they cannot be, the button goes where the Worker chooses", () => {
  assert.deepEqual(PLAIN, { button: { href: LATEST_DOWNLOAD, label: "Download DataConnect" }, line: [ANYWHERE] });
  for (const device of ["Mac", "Windows", "Linux"] as const) assert.deepEqual(offerFor(device, false, null).button, { href: LATEST_DOWNLOAD, label: `Download for ${device}` });
});

test("for a device no installer fits the button goes to the release's page", () => {
  assert.deepEqual(offerFor(null, false, null).button, { href: RELEASES, label: "Download DataConnect" });
  assert.deepEqual(offerFor(null, false, SIGNED).button, { href: RELEASES, label: "Download DataConnect" });
});

test("every address offered is the release's page or a file the release has", () => {
  // Every subset of the five installers, for every visitor.
  for (let mask = 0; mask < 2 ** INSTALLERS.length; mask += 1) {
    const files = Object.fromEntries(INSTALLERS.filter((_, bit) => mask & (1 << bit)).map((name) => [name, SIGNED[name]])) as Downloads;
    const real = new Set([RELEASES, ...Object.values(files).map((file) => file?.url)]);
    for (const device of ["Mac", "Windows", "Linux", null] as const) {
      for (const intel of [true, false, undefined]) {
        const offer = offerFor(device, intel, files);
        for (const href of [offer.button.href, ...links(offer)]) assert.ok(real.has(href), `${device} ${mask}: ${href}`);
      }
    }
  }
});

test("only our own release files are read from the answer", () => {
  assert.deepEqual(readDownloads(JSON.parse(JSON.stringify(SIGNED)))?.macApple, SIGNED.macApple);
  assert.deepEqual(readDownloads({ macApple: { url: "https://example.com/x.dmg" }, macIntel: { url: 7 }, windows: null, zip: OTHERS.windows }), {});
  for (const bad of [null, "text", [], 3]) assert.equal(readDownloads(bad), null);
});
