// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { mkdtemp, writeFile, rm, readFile } = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { describe, prepare, cacheMatches, runBoundedChild, installNoBuild } = require("./pkg-prebuilt.cjs");

const bytes = Buffer.from("invented prebuilt Node fixture\n");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const now = () => performance.now();
const timed = (label, start) => console.log(`[synthetic] ${label}: ${Math.round(now() - start)} ms`);
const quiet = { attempts: 2, attemptMs: 500, pauseMs: 0, log: () => {} };

// The child stands in for pkg-fetch, using an invented loopback response.
// These tests exercise our deadline/retry/hash guard, not an upstream download.
const child = `
(async () => {
  const [url, file] = process.argv.slice(1);
  const res = await fetch(url);
  if (!res.ok) throw new Error("fixture response not OK");
  const bytes = Buffer.from(await res.arrayBuffer());
  require("node:fs").writeFileSync(file, bytes);
})().catch(() => { process.exitCode = 2 })
`;

test("bounded synthetic fetch: empty, full, cut, offline, and stuck child", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "pkg-prebuilt-proof-"));
  const meta = { target: "invented", cachePath: path.join(folder, "fetched"), sha256 };
  let server;
  try {
    server = http.createServer((req, res) => {
      if (req.url === "/cut") {
        res.setHeader("Content-Length", bytes.length + 10);
        res.end(bytes.subarray(0, 3));
      } else {
        res.end(bytes);
      }
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const url = `http://127.0.0.1:${server.address().port}`;
    let calls = 0;
    const invoke = (resource) => (ms) => {
      calls++;
      return runBoundedChild(["-e", child, url + resource, meta.cachePath], ms);
    };

    let start = now();
    await prepare(meta, invoke("/ok"), quiet);
    assert.equal(calls, 1);
    assert.equal(await cacheMatches(meta), true);
    timed("empty cache + successful fetch", start);

    start = now();
    await prepare(meta, () => { throw new Error("full cache must not fetch"); }, quiet);
    assert.equal(calls, 1);
    timed("full verified cache", start);

    // An existing cut file is not a cache hit. The first response is itself
    // cut, then the second request returns the correct invented bytes.
    await writeFile(meta.cachePath, bytes.subarray(0, 3));
    start = now();
    calls = 0;
    await prepare(meta, (ms) => invoke(calls ? "/ok" : "/cut")(ms), quiet);
    assert.equal(calls, 2);
    assert.deepEqual(await readFile(meta.cachePath), bytes);
    timed("cut file and cut response, then retry", start);

    await new Promise((resolve) => server.close(resolve));
    server = null;
    await writeFile(meta.cachePath, Buffer.from("cut"));
    start = now();
    calls = 0;
    await assert.rejects(prepare(meta, invoke("/ok"), quiet), /not compiling Node from source/);
    assert.equal(calls, 2);
    timed("offline, no valid cache", start);

    start = now();
    await assert.rejects(prepare(meta, (ms) =>
      runBoundedChild(["-e", "setInterval(() => {}, 1000)"], ms),
    { ...quiet, attemptMs: 100 }), /not compiling Node from source/);
    assert.ok(now() - start < 2000, "stalled child must be bounded");
    timed("two stalled children killed by deadline", start);
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await rm(folder, { recursive: true, force: true });
  }
});

test("release wrapper checks cache and forces fetch-only, never build", async () => {
  const meta = { target: "invented", cachePath: path.resolve("verified-fixture"), sha256 };
  const calls = [];
  const helper = { need: async (opts) => {
    calls.push(opts);
    return opts.dryRun ? "exists" : meta.cachePath;
  }};
  let verified = true;
  installNoBuild(helper, () => meta, async () => verified);
  assert.equal(await helper.need({ dryRun: true }), "exists");
  assert.equal(await helper.need({ dryRun: false }), meta.cachePath);
  assert.ok(calls.every((opts) => opts.forceFetch === true && opts.forceBuild === false));
  verified = false;
  await assert.rejects(helper.need({ dryRun: false }), /Verified prebuilt Node unavailable/);
  await assert.rejects(helper.need({ forceBuild: true }), /Source Node builds are disabled/);
  assert.equal(calls.length, 2);
});

test("cache key varies with resolved package versions, exact Node, platform and hash", () => {
  const base = path.resolve("fixture-cache");
  const fake = {
    pkgVersion: "6.27.0", fetchVersion: "3.6.11",
    fetch: { getNodeVersion: () => "v22.24.0" },
    places: {
      remotePlace: ({ nodeVersion, platform, arch }) => ({
        tag: "v3.6", name: `node-${nodeVersion}-${platform}-${arch}`,
      }),
      localPlace: ({ nodeVersion, platform, arch }) =>
        path.join(base, "v3.6", `fetched-${nodeVersion}-${platform}-${arch}`),
    },
    hashes: Object.fromEntries(["linux-x64", "macos-arm64", "macos-x64", "win-x64"]
      .map((target) => [`node-v22.24.0-${target}`, sha256])),
  };
  const keys = ["linux-x64", "macos-arm64", "macos-x64", "win-x64"].map((target) =>
    describe(`node22-${target}`, fake, base).key);
  assert.equal(new Set(keys).size, 4);
  assert.ok(keys.every((key) => key.includes("6.27.0-3.6.11-node-v22.24.0")));
  assert.ok(keys.every((key) => key.endsWith(sha256)));
  assert.notEqual(describe("node22-linux-x64", { ...fake, pkgVersion: "6.27.1" }, base).key, keys[0]);
  assert.throws(() => describe("node22-linux-x64", fake, path.resolve("other-cache")), /No verified/);
});
