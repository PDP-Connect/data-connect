// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { FetchFn } from "./registry.ts";
import { fetchDownloads } from "./releases.ts";
import { createSite, type Env, type SiteCache } from "./worker.ts";

const RELEASES = "https://github.com/PDP-Connect/data-connect/releases";
const file = (name: string, version = "0.10.0") => `/download/DataConnect_${version}_${name}`;
const onGitHub = (name: string, version = "0.10.0") => `${RELEASES}/download/v${version}/DataConnect_${version}_${name}`;
/** What a release has when it is published. The signed Mac files are added later. */
const PUBLISHED = ["aarch64.dmg", "x86_64.dmg", "x64-setup.exe", "amd64.deb", "amd64.AppImage"];
const SIGNED = ["aarch64_signed.dmg", "x86_64_signed.dmg"];

/**
 * GitHub's public release addresses: the latest release (v0.10.0, with `names`) redirects to its tag; a file redirects when it exists; the fallback history API names every
 * release. `odd` replaces the answer for one file of v0.10.0, for "latest" or for "feed". `others` are the other releases' files, by tag, in the history's order.
 */
function github(names: readonly string[], odd: Readonly<Record<string, number>> = {}, others: Readonly<Record<string, readonly string[]>> = {}, prereleases: readonly string[] = []): { calls: string[]; fetch: FetchFn } {
  const calls: string[] = [];
  const fetch: FetchFn = async (url, init) => {
    calls.push(url);
    if (url === "https://api.github.com/repos/PDP-Connect/data-connect/releases?per_page=30")
      return odd.feed ? new Response(null, { status: odd.feed }) : Response.json(["v0.10.0", ...Object.keys(others)].map((tag_name) => ({ tag_name, draft: false, prerelease: prereleases.includes(tag_name) })));
    assert.deepEqual(init, { method: "HEAD", redirect: "manual" }, "a file is never downloaded to see whether it exists");
    const to = (location: string) => new Response(null, { headers: { Location: location }, status: 302 });
    if (url === `${RELEASES}/latest`) return odd.latest ? new Response(null, { status: odd.latest }) : to(`${RELEASES}/tag/v0.10.0`);
    const [, version = "", name = ""] = /\/DataConnect_(\d+\.\d+\.\d+)_(.+)$/.exec(url) ?? [];
    assert.equal(url, onGitHub(name, version));
    if (version === "0.10.0" && odd[name]) return new Response(null, { status: odd[name] });
    const files = version === "0.10.0" ? names : (others[`v${version}`] ?? []);
    return files.includes(name) ? to("https://release-assets.githubusercontent.com/x") : new Response(null, { status: 404 });
  };
  return { calls, fetch };
}

const ALL = [...PUBLISHED, ...SIGNED];
const OTHERS = { linuxAppImage: { url: file("amd64.AppImage") }, linuxDeb: { url: file("amd64.deb") }, windows: { url: file("x64-setup.exe") } };
const mac = (version: string) => ({ macApple: { url: file("aarch64_signed.dmg", version) }, macIntel: { url: file("x86_64_signed.dmg", version) } });

test("a release with its signed Mac files gives everything itself, and the releases before it are not read", async () => {
  const upstream = github(ALL, { feed: 429 });
  assert.deepEqual(await fetchDownloads(upstream.fetch), { ...OTHERS, ...mac("0.10.0") });
  assert.ok(!upstream.calls.includes("https://api.github.com/repos/PDP-Connect/data-connect/releases?per_page=30"));
});

test("until a release is signed a Mac gets the newest signed files, and the others the new release", async () => {
  const before = { "npm-v2.9.0": [], "v0.9.2": PUBLISHED, "v0.9.10": ALL, "v0.9.9": ALL };
  assert.deepEqual(await fetchDownloads(github(PUBLISHED, {}, before).fetch), { ...OTHERS, ...mac("0.9.10") });
  // v0.9.11 is newer than both but was never signed.
  assert.deepEqual(await fetchDownloads(github(PUBLISHED, {}, { "v0.9.11": PUBLISHED, ...before }).fetch), { ...OTHERS, ...mac("0.9.10") });
});

test("both chips are given the same version: one signed file alone does not count", async () => {
  assert.deepEqual(await fetchDownloads(github([...PUBLISHED, "aarch64_signed.dmg"], {}, { "v0.9.0": ALL }).fetch), { ...OTHERS, ...mac("0.9.0") });
});

test("a release newer than the latest one is never given", async () => {
  assert.deepEqual(await fetchDownloads(github(PUBLISHED, {}, { "v0.11.0": ALL, "v0.9.0": ALL }).fetch), { ...OTHERS, ...mac("0.9.0") });
});

test("an unsigned Mac file is never given, even when no release has a signed one", async () => {
  assert.deepEqual(await fetchDownloads(github(PUBLISHED, {}, { "v0.9.0": PUBLISHED }).fetch), OTHERS);
});

test("when the feed names only the packages' releases a Mac has no file, and Windows and Linux keep theirs", async () => {
  const packages = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`npm-v2.${index}.0`, []]));
  assert.deepEqual(await fetchDownloads(github(PUBLISHED, {}, packages).fetch), OTHERS);
});

test("a file the release lacks is left out", async () => {
  assert.deepEqual(await fetchDownloads(github([]).fetch), {});
});

test("an answer that says nothing about a file is an error, never a missing file", async () => {
  const answers: Record<string, number>[] = [{ "aarch64_signed.dmg": 429 }, { latest: 503 }, { feed: 429 }];
  for (const odd of answers) await assert.rejects(fetchDownloads(github(PUBLISHED, odd).fetch));
});

const env: Env = { ASSETS: { fetch: async () => new Response("page") }, SITE_GATE: "open-preview" };
const request = () => new Request("https://dataconnectapp.com/downloads.json");

function memoryCache(): SiteCache & { stored: Map<string, Response> } {
  const stored = new Map<string, Response>();
  return { match: async (key) => stored.get(key.url)?.clone(), put: async (key, response) => void stored.set(key.url, response), stored };
}

test("the Worker answers /downloads.json, and asks GitHub once for five minutes of visitors", async () => {
  const cache = memoryCache();
  const upstream = github(ALL);
  const site = createSite({ cache: () => cache, fetch: upstream.fetch });
  const waiting: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => void waiting.push(promise) };
  const first = await site.fetch(request(), env, ctx);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("Cache-Control"), "public, max-age=300");
  assert.deepEqual(await first.json(), { ...OTHERS, ...mac("0.10.0") });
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

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const LINUX = "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1";

const follow = (path: string, fetch: FetchFn, settings = env, agent = "") =>
  createSite({ cache: memoryCache, fetch }).fetch(new Request(`https://dataconnectapp.com${path}`, { headers: { "User-Agent": agent } }), settings, { waitUntil: () => assert.fail("nothing is kept") });
const leadsTo = async (path: string, fetch: FetchFn, agent = "") => {
  const response = await follow(path, fetch, env, agent);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  return response.headers.get("Location");
};

test("a download address leads to the file, asked about when it is followed", async () => {
  for (const name of ["x64-setup.exe", "amd64.deb", "amd64.AppImage", ...SIGNED]) {
    const upstream = github([name]);
    assert.equal(await leadsTo(file(name), upstream.fetch), onGitHub(name));
    assert.deepEqual(upstream.calls, [onGitHub(name)]);
  }
});

test("an unsigned Mac file's address leads to the signed file for the same chip", async () => {
  const signed = github(ALL).fetch;
  assert.equal(await leadsTo(file("aarch64.dmg"), signed), onGitHub("aarch64_signed.dmg"));
  assert.equal(await leadsTo(file("x86_64.dmg"), signed), onGitHub("x86_64_signed.dmg"));
  assert.equal(await leadsTo(file("x86_64.dmg"), github(PUBLISHED, {}, { "v0.9.0": ALL }).fetch), onGitHub("x86_64_signed.dmg", "0.9.0"));
  assert.equal(await leadsTo(file("aarch64.dmg"), github(PUBLISHED).fetch), `${RELEASES}/latest`);
});

test("a file that went after the page was opened leads to the one that took its place", async () => {
  assert.equal(await leadsTo(file("x64-setup.exe", "0.9.0"), github(ALL).fetch), onGitHub("x64-setup.exe"));
  assert.equal(await leadsTo(file("x64-setup.exe", "0.9.0"), github([]).fetch), `${RELEASES}/latest`);
});

test("when GitHub does not say whether the file is there, the visitor goes to the release's page", async () => {
  assert.equal(await leadsTo(file("amd64.deb"), github(ALL, { "amd64.deb": 429 }).fetch), `${RELEASES}/latest`);
  assert.equal(await leadsTo(file("amd64.deb"), () => Promise.reject(new Error("no network"))), `${RELEASES}/latest`);
});

test("/download/latest leads each computer to its own file, and a Mac only to a signed one", async () => {
  const waiting = github(PUBLISHED, {}, { "v0.9.0": ALL }).fetch;
  assert.equal(await leadsTo("/download/latest", github(ALL).fetch, MAC), onGitHub("aarch64_signed.dmg"));
  assert.equal(await leadsTo("/download/latest", waiting, MAC), onGitHub("aarch64_signed.dmg", "0.9.0"));
  assert.equal(await leadsTo("/download/latest", waiting, WINDOWS), onGitHub("x64-setup.exe"));
  assert.equal(await leadsTo("/download/latest", waiting, LINUX), onGitHub("amd64.deb"));
  assert.equal(await leadsTo("/download/latest", github(["amd64.AppImage"]).fetch, LINUX), onGitHub("amd64.AppImage"));
  assert.equal(await leadsTo("/download/latest", github(ALL, { latest: 429 }).fetch, MAC), `${RELEASES}/latest`);
});

test("when GitHub does not answer about the Mac files, Windows and Linux still get theirs", async () => {
  const noMac = github(PUBLISHED, { "aarch64_signed.dmg": 429, "x86_64_signed.dmg": 429, feed: 429 }).fetch;
  assert.equal(await leadsTo("/download/latest", noMac, WINDOWS), onGitHub("x64-setup.exe"));
  assert.equal(await leadsTo("/download/latest", noMac, LINUX), onGitHub("amd64.deb"));
  assert.equal(await leadsTo("/download/latest", noMac, MAC), `${RELEASES}/latest`);
});

test("/download/latest leads a phone back to the page and an unknown visitor to the release's page, and GitHub is not asked", async () => {
  const nobody: FetchFn = () => assert.fail("not asked");
  assert.equal(await leadsTo("/download/latest", nobody, IPHONE), "/");
  assert.equal(await leadsTo("/download/latest", nobody, "Googlebot/2.1"), `${RELEASES}/latest`);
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

test("the signed fallback never selects a waiting or historical prerelease", async () => {
  const upstream = github(PUBLISHED, {}, { "v0.9.10": ALL, "v0.9.9": ALL }, ["v0.9.10"]);
  assert.deepEqual(await fetchDownloads(upstream.fetch), { ...OTHERS, ...mac("0.9.9") });
});
