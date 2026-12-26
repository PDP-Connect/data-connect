// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { FetchFn } from "./registry.ts";
import { fetchDownloads } from "./releases.ts";
import { createSite, type Env, type SiteCache } from "./worker.ts";

const RELEASES = "https://github.com/PDP-Connect/data-connect/releases";
const file = (name: string) => `/download/DataConnect_0.10.0_${name}`;
const onGitHub = (name: string) => `${RELEASES}/download/v0.10.0/DataConnect_0.10.0_${name}`;
/** The files of v0.10.0 as published on 11 December 2026, before the signed Mac files. */
const PUBLISHED = ["aarch64.dmg", "x86_64.dmg", "x64-setup.exe", "amd64.deb", "amd64.AppImage"];

/** Where a file's address leads. */
const STORED = "https://release-assets.githubusercontent.com/";

/** GitHub's public release addresses: the latest release redirects to its tag; a file redirects when it exists, to an address that gives its size when `size` has one. `odd` replaces the answer for one. */
function github(names: readonly string[], odd: Readonly<Record<string, number>> = {}, sizes: Readonly<Record<string, number>> = {}): { calls: string[]; fetch: FetchFn } {
  const calls: string[] = [];
  const fetch: FetchFn = async (url, init) => {
    calls.push(url);
    assert.deepEqual(init, { method: "HEAD", redirect: "manual" }, "a file is never downloaded to see whether it exists");
    const to = (location: string) => new Response(null, { headers: { Location: location }, status: 302 });
    if (url === `${RELEASES}/latest`) return odd.latest ? new Response(null, { status: odd.latest }) : to(`${RELEASES}/tag/v0.10.0`);
    if (url.startsWith(STORED)) {
      const stored = url.slice(STORED.length);
      return new Response(null, { headers: sizes[stored] === undefined ? {} : { "Content-Length": String(sizes[stored]) }, status: odd[url] ?? 200 });
    }
    const name = url.replace(onGitHub(""), "");
    if (odd[name]) return new Response(null, { status: odd[name] });
    return names.includes(name) ? to(`${STORED}${name}`) : new Response(null, { status: 404 });
  };
  return { calls, fetch };
}

test("with no signed Mac file the unsigned ones are given, marked so", async () => {
  assert.deepEqual(await fetchDownloads(github(PUBLISHED).fetch), {
    linuxAppImage: { url: file("amd64.AppImage") },
    linuxDeb: { url: file("amd64.deb") },
    macApple: { signed: false, url: file("aarch64.dmg") },
    macIntel: { signed: false, url: file("x86_64.dmg") },
    windows: { url: file("x64-setup.exe") },
  });
});

test("a signed Mac file is given as soon as the release has it, chip by chip", async () => {
  const one = await fetchDownloads(github([...PUBLISHED, "aarch64_signed.dmg"]).fetch);
  assert.deepEqual(one.macApple, { signed: true, url: file("aarch64_signed.dmg") });
  assert.deepEqual(one.macIntel, { signed: false, url: file("x86_64.dmg") });
  // The unsigned files may go once the signed ones are there.
  const only = await fetchDownloads(github(["aarch64_signed.dmg", "x86_64_signed.dmg"]).fetch);
  assert.deepEqual(only, { macApple: { signed: true, url: file("aarch64_signed.dmg") }, macIntel: { signed: true, url: file("x86_64_signed.dmg") } });
});

test("a file's size is what GitHub stores it with; with none given, or an error, the file is offered without one", async () => {
  const sizes = { "aarch64_signed.dmg": 711_701_820, "amd64.deb": 466_573_916, "x64-setup.exe": 0 };
  const found = await fetchDownloads(github([...PUBLISHED, "aarch64_signed.dmg"], { [`${STORED}amd64.deb`]: 503 }, sizes).fetch);
  assert.deepEqual(found.macApple, { signed: true, size: 711_701_820, url: file("aarch64_signed.dmg") });
  assert.deepEqual(found.linuxDeb, { url: file("amd64.deb") });
  assert.deepEqual(found.windows, { url: file("x64-setup.exe") });
  const { fetch } = github(PUBLISHED);
  const cut = await fetchDownloads((url, init) => (url.startsWith(STORED) ? Promise.reject(new Error("no network")) : fetch(url, init)));
  assert.deepEqual(cut.windows, { url: file("x64-setup.exe") });
});

test("a file the release lacks is left out", async () => {
  assert.deepEqual(await fetchDownloads(github([]).fetch), {});
});

test("an answer that says nothing about a file is an error, never a missing file", async () => {
  await assert.rejects(fetchDownloads(github(PUBLISHED, { "aarch64_signed.dmg": 429 }).fetch));
  await assert.rejects(fetchDownloads(github(PUBLISHED, { latest: 503 }).fetch));
});

test("once the signed file is seen, the unsigned one is not asked about", async () => {
  const found = await fetchDownloads(github([...PUBLISHED, "aarch64_signed.dmg"], { "aarch64.dmg": 429 }).fetch);
  assert.deepEqual(found.macApple, { signed: true, url: file("aarch64_signed.dmg") });
});

const env: Env = { ASSETS: { fetch: async () => new Response("page") }, SITE_GATE: "open-preview" };
const request = () => new Request("https://dataconnectapp.com/downloads.json");

function memoryCache(): SiteCache & { stored: Map<string, Response> } {
  const stored = new Map<string, Response>();
  return { match: async (key) => stored.get(key.url)?.clone(), put: async (key, response) => void stored.set(key.url, response), stored };
}

test("the Worker answers /downloads.json, and asks GitHub once for five minutes of visitors", async () => {
  const cache = memoryCache();
  const upstream = github(PUBLISHED);
  const site = createSite({ cache: () => cache, fetch: upstream.fetch });
  const waiting: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => void waiting.push(promise) };
  const first = await site.fetch(request(), env, ctx);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("Cache-Control"), "public, max-age=300");
  assert.equal(((await first.json()) as { macApple: { signed: boolean } }).macApple.signed, false);
  await Promise.all(waiting);
  const asked = upstream.calls.length;
  assert.equal((await site.fetch(request(), env, ctx)).status, 200);
  assert.equal(upstream.calls.length, asked);
});

test("when GitHub cannot be read the Worker says so and keeps nothing", async () => {
  const cache = memoryCache();
  const site = createSite({ cache: () => cache, fetch: github(PUBLISHED, { latest: 429 }).fetch });
  const response = await site.fetch(request(), env, { waitUntil: () => assert.fail("nothing is kept") });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(cache.stored.size, 0);
});

test("behind the password /downloads.json needs it too, and is never kept in a shared cache", async () => {
  const cache = memoryCache();
  const site = createSite({ cache: () => cache, fetch: github(PUBLISHED).fetch });
  const gated: Env = { ...env, SITE_GATE: "password", SITE_PASSWORD: "open sesame" };
  const ctx = { waitUntil: () => assert.fail("nothing is kept") };
  assert.equal((await site.fetch(request(), gated, ctx)).status, 401);
  const response = await site.fetch(new Request(request(), { headers: { Authorization: `Basic ${btoa("a:open sesame")}` } }), gated, ctx);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
});

const follow = (path: string, fetch: FetchFn, settings = env) =>
  createSite({ cache: memoryCache, fetch }).fetch(new Request(`https://dataconnectapp.com${path}`), settings, { waitUntil: () => assert.fail("nothing is kept") });

test("a download address leads to the file, asked about when it is followed", async () => {
  for (const name of [...PUBLISHED, "aarch64_signed.dmg", "x86_64_signed.dmg"]) {
    const upstream = github([name]);
    const response = await follow(file(name), upstream.fetch);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("Location"), onGitHub(name));
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(upstream.calls, [onGitHub(name)]);
  }
});

test("a file that went after the page was opened leads to the release's page, never to a missing file", async () => {
  const response = await follow(file("aarch64.dmg"), github(["aarch64_signed.dmg"]).fetch);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("Location"), `${RELEASES}/latest`);
});

test("when GitHub does not say whether the file is there, the visitor goes to the release's page", async () => {
  assert.equal((await follow(file("aarch64.dmg"), github(PUBLISHED, { "aarch64.dmg": 429 }).fetch)).headers.get("Location"), `${RELEASES}/latest`);
  assert.equal((await follow(file("aarch64.dmg"), () => Promise.reject(new Error("no network")))).headers.get("Location"), `${RELEASES}/latest`);
});

test("a download address that names none of our files is the site's own answer, and GitHub is not asked", async () => {
  for (const path of ["/download/", "/download/DataConnect_0.10.0_other.zip", "/download/DataConnect_x_aarch64.dmg", "/download/a/DataConnect_0.10.0_aarch64.dmg", "/download/https://example.com/DataConnect_0.10.0_aarch64.dmg"]) {
    const response = await follow(path, () => assert.fail("not asked"));
    assert.equal(await response.text(), "page", path);
  }
});

test("behind the password a download address needs it too", async () => {
  assert.equal((await follow(file("aarch64.dmg"), () => assert.fail("not asked"), { ...env, SITE_GATE: "password", SITE_PASSWORD: "open sesame" })).status, 401);
});
