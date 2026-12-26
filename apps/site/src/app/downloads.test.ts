// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Which file each visitor is offered, for a release with signed Mac files, with unsigned ones, with some missing, and when nobody can tell.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { type Downloads, INSTALLERS, type Offer, offerFor, readDownloads, RELEASES } from "./downloads.ts";

const at = (name: string) => `/download/DataConnect_1.2.3_${name}`;
const OTHERS = { linuxAppImage: { url: at("amd64.AppImage") }, linuxDeb: { url: at("amd64.deb") }, windows: { url: at("x64-setup.exe") } };
const SIGNED: Downloads = { ...OTHERS, macApple: { signed: true, url: at("aarch64_signed.dmg") }, macIntel: { signed: true, url: at("x86_64_signed.dmg") } };
const UNSIGNED: Downloads = { ...OTHERS, macApple: { signed: false, url: at("aarch64.dmg") }, macIntel: { signed: false, url: at("x86_64.dmg") } };

const words = (offer: Offer) => offer.line.map((part) => (typeof part === "string" ? part : `[${part.label}]`)).join(" ");
const CHIP = "Not sure? Open the Apple menu, then About This Mac.";

const links = (offer: Offer) => offer.line.flatMap((part) => (typeof part === "string" ? [] : [part.href]));

test("a Mac gets the signed Apple chip file, with the signed Intel one beside it and no word about blocking", () => {
  const offer = offerFor("Mac", false, SIGNED);
  assert.deepEqual(offer.button, { href: at("aarch64_signed.dmg"), label: "Download for Mac" });
  assert.equal(words(offer), `For Macs with an Apple chip (M1 or later). [Download for Intel] ${CHIP} Signed, and notarized by Apple. Needs macOS 13.5 or later. Search by meaning may need macOS 14.`);
  assert.deepEqual(links(offer), [at("x86_64_signed.dmg")]);
});

test("a Mac whose browser says it is Intel gets the two the other way round", () => {
  const offer = offerFor("Mac", true, SIGNED);
  assert.equal(offer.button.href, at("x86_64_signed.dmg"));
  assert.equal(words(offer), `For Macs with an Intel chip. [Download for Apple chip] ${CHIP} Signed, and notarized by Apple. Needs macOS 13.5 or later. Search by meaning doesn’t work on an Intel Mac. Search by words does.`);
  assert.deepEqual(links(offer), [at("aarch64_signed.dmg")]);
});

test("a release with no signed Mac file gives the unsigned one, and says so", () => {
  const offer = offerFor("Mac", false, UNSIGNED);
  assert.equal(offer.button.href, at("aarch64.dmg"));
  assert.equal(words(offer), `For Macs with an Apple chip (M1 or later). [Download for Intel] ${CHIP} Needs macOS 13.5 or later. Search by meaning may need macOS 14. This version isn’t signed yet, so macOS will block it at first. [How to open it]`);
});

test("with one Mac file signed, only the other is called unsigned", () => {
  assert.equal(words(offerFor("Mac", false, { ...UNSIGNED, macApple: SIGNED.macApple })), `For Macs with an Apple chip (M1 or later). [Download for Intel (not signed yet)] ${CHIP} Signed, and notarized by Apple. Needs macOS 13.5 or later. Search by meaning may need macOS 14.`);
});

test("a Mac file the release lacks is never linked: the button goes to the release's page", () => {
  const offer = offerFor("Mac", false, { ...OTHERS, macIntel: SIGNED.macIntel });
  assert.deepEqual(offer.button, { href: RELEASES, label: "See all downloads" });
  assert.equal(words(offer), "[Download for Intel] Needs macOS 13.5 or later. Search by meaning may need macOS 14.");
  const none = offerFor("Mac", false, OTHERS);
  assert.deepEqual(none.button, { href: RELEASES, label: "See all downloads" });
  assert.equal(words(none), "For Mac, Windows and Linux computers.");
});

test("Windows and Linux get their own files", () => {
  assert.deepEqual(offerFor("Windows", false, SIGNED).button, { href: at("x64-setup.exe"), label: "Download for Windows" });
  assert.equal(words(offerFor("Windows", false, SIGNED)), "Not signed yet, so Windows may warn you when you open it. Also for Mac and Linux. [See all downloads]");
  const linux = offerFor("Linux", false, SIGNED);
  assert.deepEqual(linux.button, { href: at("amd64.deb"), label: "Download for Linux" });
  assert.equal(words(linux), "For Debian and Ubuntu. [Download the AppImage]");
  assert.equal(offerFor("Linux", false, { linuxAppImage: OTHERS.linuxAppImage }).button.href, at("amd64.AppImage"));
  assert.equal(offerFor("Windows", false, {}).button.href, RELEASES);
  assert.equal(offerFor("Linux", false, {}).button.href, RELEASES);
});

test("the size said is the button's file, in whole MB, and only when it is known", () => {
  const size = (bytes: number) => ({ size: bytes });
  const sized: Downloads = {
    linuxAppImage: { ...OTHERS.linuxAppImage, ...size(486_615_544) },
    linuxDeb: { ...OTHERS.linuxDeb, ...size(466_573_916) },
    macApple: { signed: true, url: at("aarch64_signed.dmg"), ...size(711_701_820) },
    macIntel: { signed: true, url: at("x86_64_signed.dmg"), ...size(733_469_760) },
    windows: { ...OTHERS.windows, ...size(359_556_977) },
  };
  assert.match(words(offerFor("Mac", false, sized)), /Signed, and notarized by Apple\. 712 MB\. Needs macOS/);
  assert.match(words(offerFor("Mac", true, sized)), / 733 MB\. /);
  assert.equal(words(offerFor("Windows", false, sized)), "360 MB. Not signed yet, so Windows may warn you when you open it. Also for Mac and Linux. [See all downloads]");
  assert.equal(words(offerFor("Linux", false, sized)), "For Debian and Ubuntu. 467 MB. [Download the AppImage]");
  for (const device of ["Mac", "Windows", "Linux"] as const) assert.doesNotMatch(words(offerFor(device, false, SIGNED)), / MB/);
  // Read from the Worker's answer too, and a size that is no size is left out.
  assert.equal(readDownloads(sized)?.macApple?.size, 711_701_820);
  for (const bad of [0, -1, "712", null]) assert.equal("size" in (readDownloads({ windows: { ...OTHERS.windows, size: bad } })?.windows ?? {}), false);
});

test("the oldest macOS said was read from the Node.js the app carries now", () => {
  // Node.js 24.24.0 for macOS is built for 13.5 (`otool -l node`, LC_BUILD_VERSION minos), on both chips. With another version, read it again and change both.
  const stage = readFileSync(new URL("../../../../scripts/stage-pdpp-node.mjs", import.meta.url), "utf8");
  assert.match(stage, /RELEASE_NODE_VERSION = "24\.24\.0"/);
});

test("a phone is never given an installer, whatever the release has", () => {
  for (const files of [SIGNED, UNSIGNED, null]) {
    const offer = offerFor("phone", false, files);
    assert.equal(offer.button.label, "Send link to your computer");
    assert.equal(offer.button.href, "mailto:?subject=DataConnect&body=https%3A%2F%2Fdataconnectapp.com");
    assert.deepEqual(links(offer), []);
  }
});

test("until the release is read, and for a device no installer fits, the button goes to the release's page", () => {
  assert.deepEqual(offerFor("Mac", false, null).button, { href: RELEASES, label: "Download for Mac" });
  assert.deepEqual(offerFor(null, false, null).button, { href: RELEASES, label: "Download DataConnect" });
  assert.deepEqual(offerFor(null, false, SIGNED).button, { href: RELEASES, label: "Download DataConnect" });
});

test("every address offered is the release's page or a file the release has", () => {
  // Every subset of the five installers, for every visitor.
  for (let mask = 0; mask < 2 ** INSTALLERS.length; mask += 1) {
    const files = Object.fromEntries(INSTALLERS.filter((_, bit) => mask & (1 << bit)).map((name) => [name, SIGNED[name]])) as Downloads;
    const real = new Set([RELEASES, ...Object.values(files).map((file) => file?.url)]);
    for (const device of ["Mac", "Windows", "Linux", null] as const) {
      for (const intel of [true, false]) {
        const offer = offerFor(device, intel, files);
        for (const href of [offer.button.href, ...links(offer)]) assert.ok(real.has(href), `${device} ${mask}: ${href}`);
      }
    }
  }
});

test("only our own release files are read from the answer", () => {
  assert.deepEqual(readDownloads(JSON.parse(JSON.stringify(SIGNED)))?.macApple, SIGNED.macApple);
  assert.deepEqual(readDownloads({ macApple: { signed: true, url: "https://example.com/x.dmg" }, macIntel: { url: 7 }, windows: null, zip: OTHERS.windows }), {});
  for (const bad of [null, "text", [], 3]) assert.equal(readDownloads(bad), null);
});
