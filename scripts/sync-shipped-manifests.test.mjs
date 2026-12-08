// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), "dc-snapshot-test-"));
  const snapshot = join(root, "reference-implementation/test/fixtures/shipped-manifests");
  try {
    mkdirSync(join(root, "scripts"));
    copyFileSync(new URL("./sync-shipped-manifests.mjs", import.meta.url), join(root, "scripts/sync-shipped-manifests.mjs"));
    mkdirSync(join(snapshot, "connectors/example"), { recursive: true });
    const bytes = JSON.stringify({ version: "1.2.3", source: { id: "https://example.org/source" }, streams: [], runtime_requirements: {} });
    writeFileSync(join(snapshot, "connectors/example/manifest.json"), bytes);
    writeFileSync(join(snapshot, "provenance.json"), JSON.stringify({ commit: "a".repeat(40), release: { catalog: { source: "registry", digest: `sha256:${"b".repeat(64)}`, generated_at: "2026-12-05T00:00:00.000Z" }, versions: { example: "1.2.3" }, unpublished: [] }, files: { "connectors/example/manifest.json": createHash("sha256").update(bytes).digest("hex") } }));
    const invoke = (...args) => spawnSync(process.execPath, [join(root, "scripts/sync-shipped-manifests.mjs"), ...args], {
      env: { ...process.env, DATA_CONNECTORS_REMOTE: join(root, "missing-remote"), DATA_CONNECTORS_REPO: root }, encoding: "utf8", timeout: 15000,
    });
    run({ root, snapshot, invoke });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("integrity check succeeds offline and rejects changed bytes", () => fixture(({ snapshot, invoke }) => {
  assert.equal(invoke("--check").status, 0);
  writeFileSync(join(snapshot, "connectors/example/manifest.json"), "{}");
  assert.notEqual(invoke("--check").status, 0);
}));

test("check names the connector and both versions when a vendored copy is behind the release", () => fixture(({ snapshot, invoke }) => {
  const manifestPath = join(snapshot, "connectors/example/manifest.json");
  const behind = JSON.stringify({ version: "1.2.2", source: { id: "https://example.org/source" }, streams: [], runtime_requirements: {} });
  writeFileSync(manifestPath, behind);
  const provenancePath = join(snapshot, "provenance.json");
  const provenance = JSON.parse(readFileSync(provenancePath, "utf8"));
  provenance.files["connectors/example/manifest.json"] = createHash("sha256").update(behind).digest("hex");
  writeFileSync(provenancePath, JSON.stringify(provenance));
  const result = invoke("--check");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /example: vendored 1\.2\.2, released 1\.2\.3/);
}));

const rewriteRelease = (snapshot, change) => {
  const provenancePath = join(snapshot, "provenance.json");
  const provenance = JSON.parse(readFileSync(provenancePath, "utf8"));
  change(provenance.release);
  writeFileSync(provenancePath, JSON.stringify(provenance));
};

test("check fails when a vendored connector is in neither released nor unpublished", () => fixture(({ snapshot, invoke }) => {
  rewriteRelease(snapshot, (release) => { release.versions = { other: "1.0.0" }; });
  const result = invoke("--check");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /example: in neither release\.versions nor release\.unpublished/);
}));

test("check fails when a vendored connector is in both released and unpublished", () => fixture(({ snapshot, invoke }) => {
  rewriteRelease(snapshot, (release) => { release.unpublished = ["example"]; });
  const result = invoke("--check");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /example: listed as both released and unpublished/);
}));

test("check accepts an unpublished connector that is vendored", () => fixture(({ snapshot, invoke }) => {
  rewriteRelease(snapshot, (release) => { release.versions = { example: "1.2.3" }; });
  assert.equal(invoke("--check").status, 0);
}));

test("check requires a recorded release", () => fixture(({ snapshot, invoke }) => {
  const provenancePath = join(snapshot, "provenance.json");
  const provenance = JSON.parse(readFileSync(provenancePath, "utf8"));
  delete provenance.release;
  writeFileSync(provenancePath, JSON.stringify(provenance));
  const result = invoke("--check");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /release\.catalog needs a generated_at/);
}));

const stubVerifier = (root, body) => {
  const dir = join(root, "node_modules/@opendatalabs/data-connectors-tools");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@opendatalabs/data-connectors-tools", type: "module", exports: { "./installer-core": "./core.mjs" } }));
  writeFileSync(join(dir, "core.mjs"), body);
};

test("registry network and 5xx failures warn", () => fixture(({ root, invoke }) => {
  for (const thrown of [
    'Object.assign(new Error("getaddrinfo ENOTFOUND ghcr.io"), { code: "ENOTFOUND" })',
    'Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })',
    'Object.assign(new Error("manifest request failed: HTTP 503"), { name: "OciRegistryError" })',
  ]) {
    stubVerifier(root, `export const fetchCatalog = async () => { throw ${thrown}; };`);
    const result = invoke("--check", "--freshness");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /catalog freshness lookup failed/);
  }
}));

test("a verifier signature rejection fails freshness", () => fixture(({ root, invoke }) => {
  stubVerifier(root, 'export const fetchCatalog = async () => { throw Object.assign(new Error("signature does not verify"), { name: "OciRegistryError", reason: "tampered" }); };');
  const result = invoke("--check", "--freshness");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /signature does not verify/);
}));

test("a verifier module without a callable fetchCatalog fails freshness", () => fixture(({ root, invoke }) => {
  stubVerifier(root, "export const fetchCatalog = 42;");
  const result = invoke("--check", "--freshness");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no callable fetchCatalog/);
}));

test("check rejects an impossible generated_at instant", () => fixture(({ snapshot, invoke }) => {
  for (const generated_at of ["2026-13-05T00:00:00Z", "2026-02-30T00:00:00Z", "2026-12-05T25:00:00Z", "2026-12-05T00:61:00Z"]) {
    rewriteRelease(snapshot, (release) => { release.catalog.generated_at = generated_at; });
    const result = invoke("--check");
    assert.notEqual(result.status, 0, generated_at);
    assert.match(result.stderr, /generated_at/);
  }
}));

test("freshness fails when the catalog verifier cannot be loaded", () => fixture(({ invoke }) => {
  const result = invoke("--check", "--freshness");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cannot load the catalog verifier/);
}));

test("check requires a registry catalog identity with a digest and timestamp", () => fixture(({ snapshot, invoke }) => {
  for (const catalog of [undefined, { source: "registry", digest: null, generated_at: "2026-12-05T00:00:00Z" }, { source: "registry", digest: "sha256:abc", generated_at: "2026-12-05T00:00:00Z" }, { source: "registry", digest: `sha256:${"b".repeat(64)}` }]) {
    rewriteRelease(snapshot, (release) => { if (catalog === undefined) delete release.catalog; else release.catalog = catalog; });
    assert.notEqual(invoke("--check").status, 0, JSON.stringify(catalog));
  }
}));

test("check rejects a local override unless scratch use is explicit", () => fixture(({ snapshot, invoke }) => {
  rewriteRelease(snapshot, (release) => { release.catalog = { source: "local-override", digest: null, generated_at: "2026-12-05T00:00:00Z" }; });
  const refused = invoke("--check");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /local override/);
  assert.equal(invoke("--check", "--allow-local-override").status, 0);
}));


test("invalid upstream regeneration preserves the complete previous snapshot", () => fixture(({ root, snapshot, invoke }) => {
  const before = ["provenance.json", "connectors/example/manifest.json"].map((path) => readFileSync(join(snapshot, path)));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "--quiet");
  mkdirSync(join(root, "connectors/first"), { recursive: true });
  mkdirSync(join(root, "connectors/last"), { recursive: true });
  writeFileSync(join(root, "connectors/first/manifest.json"), before[1]);
  writeFileSync(join(root, "connectors/last/manifest.json"), "{}");
  git("add", "connectors");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture");
  const catalog = (commit, version) => {
    const file = join(root, "catalog.json");
    writeFileSync(file, JSON.stringify({ source_commit: commit, generated_at: "2026-12-05T00:00:00Z", connectors: [{ connector_key: "first", latest: { version } }] }));
    return file;
  };
  const result = invoke("--release", catalog(git("rev-parse", "HEAD"), "1.2.3"));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /missing source.id/);
  for (const [index, path] of ["provenance.json", "connectors/example/manifest.json"].entries()) {
    assert.deepEqual(readFileSync(join(snapshot, path)), before[index], path);
  }
  git("rm", "--quiet", "connectors/last/manifest.json");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "valid fixture");
  const commit = git("rev-parse", "HEAD");
  const mismatched = invoke("--release", catalog(commit, "9.9.9"));
  assert.notEqual(mismatched.status, 0);
  assert.match(mismatched.stderr, /first: catalog lists 9\.9\.9 but .* has 1\.2\.3/);
  const valid = invoke("--release", catalog(commit, "1.2.3"));
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(readFileSync(join(snapshot, "provenance.json"))).commit, commit);
  assert.deepEqual(JSON.parse(readFileSync(join(snapshot, "provenance.json"))).release.versions, { first: "1.2.3" });
  const release = JSON.parse(readFileSync(join(snapshot, "provenance.json"))).release;
  assert.deepEqual(release.unpublished, ["last"].filter(() => false));
  assert.deepEqual(release.catalog, { source: "local-override", digest: null, generated_at: "2026-12-05T00:00:00Z" });
  assert.equal(existsSync(join(snapshot, "connectors/example")), false);
  assert.deepEqual(readFileSync(join(snapshot, "connectors/first/manifest.json")), before[1]);
}));
