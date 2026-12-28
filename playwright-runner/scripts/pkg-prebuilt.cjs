// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Release-only guard for the resolved pkg/pkg-fetch pair. Never build Node.
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { createReadStream } = require("node:fs");
const { lstat } = require("node:fs/promises");
const { createRequire } = require("node:module");
const path = require("node:path");

const ATTEMPTS = 3;
const ATTEMPT_MS = 70_000;
const TARGETS = new Set([
  "node22-linux-x64", "node22-macos-arm64", "node22-macos-x64", "node22-win-x64",
]);

function loadTools() {
  const pkgManifest = require.resolve("@yao-pkg/pkg/package.json");
  const pkgRequire = createRequire(pkgManifest);
  const fetchManifest = pkgRequire("@yao-pkg/pkg-fetch/package.json");
  const pkgVersion = require(pkgManifest).version;
  // This wrapper relies on the audited need() interface and package-private
  // cache/hash table of these exact resolved versions.
  if (pkgVersion !== "6.27.0" || fetchManifest.version !== "3.6.11") {
    throw new Error("pkg version changed: review the release-only prebuilt Node guard before building.");
  }
  return {
    pkgVersion,
    fetchVersion: fetchManifest.version,
    fetch: pkgRequire("@yao-pkg/pkg-fetch"),
    places: pkgRequire("@yao-pkg/pkg-fetch/lib-es5/places.js"),
    hashes: pkgRequire("@yao-pkg/pkg-fetch/lib-es5/expected-shas.json"),
  };
}

function describe(target, tools, cache = process.env.PKG_CACHE_PATH) {
  if (!TARGETS.has(target)) throw new Error(`Unsupported release pkg target: ${target}`);
  if (!cache) throw new Error("PKG_CACHE_PATH must name the release cache.");
  const [nodeRange, platform, arch] = target.split("-");
  const nodeVersion = tools.fetch.getNodeVersion(nodeRange);
  const inputs = { version: tools.fetchVersion, nodeVersion, platform, arch };
  const remote = tools.places.remotePlace(inputs);
  const cachePath = tools.places.localPlace({ ...inputs, from: "fetched" });
  const wanted = path.resolve(cache, remote.tag, `fetched-${nodeVersion}-${platform}-${arch}`);
  const sha256 = tools.hashes[remote.name];
  if (cachePath !== wanted || !/^[a-f0-9]{64}$/.test(sha256 ?? "")) {
    throw new Error(`No verified prebuilt Node location/hash for ${target}.`);
  }
  return {
    target, nodeRange, platform, arch, cachePath, sha256,
    key: `pkg-node-v1-${tools.pkgVersion}-${tools.fetchVersion}-${remote.name}-${sha256}`,
  };
}

async function cacheMatches(meta) {
  try {
    if (!(await lstat(meta.cachePath)).isFile()) return false;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(meta.cachePath)) hash.update(chunk);
    return hash.digest("hex") === meta.sha256;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

// The helper has no whole-download deadline. A child process keeps retries
// bounded on macOS, Linux and Windows alike, even if a download stalls.
function runBoundedChild(args, ms) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: "inherit" });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, ms);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`prebuilt Node fetch exceeded ${ms}ms`));
      else if (code !== 0) reject(new Error(`prebuilt Node fetch exited ${code ?? signal}`));
      else resolve();
    });
  });
}

async function prepare(meta, runAttempt, {
  attempts = ATTEMPTS, attemptMs = ATTEMPT_MS, pauseMs = 1000, log = console.log,
} = {}) {
  if (await cacheMatches(meta)) {
    log(`[pkg-node] Verified cached prebuilt Node for ${meta.target}`);
    return;
  }
  for (let i = 1; i <= attempts; i++) {
    try {
      log(`[pkg-node] Fetching prebuilt Node for ${meta.target} (${i}/${attempts})`);
      await runAttempt(attemptMs);
      if (!(await cacheMatches(meta))) throw new Error("missing or mismatched SHA256");
      log(`[pkg-node] Verified prebuilt Node for ${meta.target}`);
      return;
    } catch (error) {
      log(`[pkg-node] Attempt ${i} failed: ${error.message}`);
      if (i < attempts) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
  throw new Error(`Prebuilt Node unavailable for ${meta.target} after ${attempts} bounded attempts; not compiling Node from source.`);
}

// pkg's own CLI does not pass forceFetch to its helper. Guard the same
// dependency instance before importing pkg; every actual or dry-run request
// must use a verified cached release binary, and cannot fall back to a build.
function installNoBuild(fetchModule, describeOptions, check = cacheMatches) {
  const original = fetchModule.need;
  fetchModule.need = async (options) => {
    if (options.forceBuild) throw new Error("Source Node builds are disabled in releases.");
    const meta = describeOptions(options);
    if (!(await check(meta))) {
      throw new Error(`Verified prebuilt Node unavailable for ${meta.target}; not compiling Node from source.`);
    }
    const answer = await original({ ...options, forceFetch: true, forceBuild: false });
    if (!options.dryRun && path.resolve(answer) !== meta.cachePath) {
      throw new Error(`Unexpected prebuilt Node location for ${meta.target}.`);
    }
    return answer;
  };
}

async function main([mode, ...args]) {
  const tools = loadTools();
  if (mode === "pkg") {
    installNoBuild(tools.fetch, ({ nodeRange, platform, arch }) =>
      describe(`${nodeRange}-${platform}-${arch}`, tools));
    await require("@yao-pkg/pkg").exec(args);
    return;
  }
  const meta = describe(args[0], tools);
  if (mode === "describe") {
    console.log(`cache_key=${meta.key}`);
    console.log(`cache_path=${meta.cachePath}`);
  } else if (mode === "prepare") {
    await prepare(meta, (ms) => runBoundedChild([__filename, "fetch-once", meta.target], ms));
  } else if (mode === "fetch-once") {
    const actual = await tools.fetch.need({
      nodeRange: meta.nodeRange, platform: meta.platform, arch: meta.arch,
      forceFetch: true, forceBuild: false,
    });
    if (path.resolve(actual) !== meta.cachePath || !(await cacheMatches(meta))) {
      throw new Error(`Prebuilt Node checksum or cache location did not match for ${meta.target}.`);
    }
  } else {
    throw new Error("Expected describe, prepare, fetch-once or pkg.");
  }
}

module.exports = { describe, cacheMatches, prepare, runBoundedChild, installNoBuild };
if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[pkg-node] ${error.message}`);
    process.exitCode = 1;
  });
}
