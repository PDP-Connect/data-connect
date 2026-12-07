#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SNAPSHOT_DIR = join(ROOT, "reference-implementation", "test", "fixtures", "shipped-manifests")
const REMOTE = process.env.DATA_CONNECTORS_REMOTE ?? "https://github.com/PDP-Connect/data-connectors.git"
const SHA_PATTERN = /^[0-9a-f]{40}$/

const CATALOG_REPOSITORY = "pdp-connect/connector-catalog"
const CATALOG_MEDIA_TYPE = "application/vnd.pdpp.connector-catalog.v1+json"

// The app installs what the published connector catalog (ghcr.io, tag `latest`) lists,
// so that catalog is the release. Its signature is verified by the app at install time;
// here it only names a source commit and versions, and every manifest byte is still
// read from that commit and bound by sha256 in provenance.json.
async function fetchPublishedCatalog() {
  const registry = "https://ghcr.io"
  const tokenResponse = await fetch(`${registry}/token?scope=repository:${CATALOG_REPOSITORY}:pull`)
  if (!tokenResponse.ok) throw new Error(`catalog token request failed: HTTP ${tokenResponse.status}`)
  const headers = { Authorization: `Bearer ${(await tokenResponse.json()).token}` }
  const manifestResponse = await fetch(`${registry}/v2/${CATALOG_REPOSITORY}/manifests/latest`, {
    headers: { ...headers, Accept: "application/vnd.oci.image.manifest.v1+json" },
  })
  if (!manifestResponse.ok) throw new Error(`catalog manifest request failed: HTTP ${manifestResponse.status}`)
  const layers = (await manifestResponse.json()).layers ?? []
  if (layers.length !== 1 || layers[0].mediaType !== CATALOG_MEDIA_TYPE) {
    throw new Error("catalog must contain exactly one catalog layer")
  }
  const blob = await fetch(`${registry}/v2/${CATALOG_REPOSITORY}/blobs/${layers[0].digest}`, { headers })
  if (!blob.ok) throw new Error(`catalog blob request failed: HTTP ${blob.status}`)
  const bytes = Buffer.from(await blob.arrayBuffer())
  if (`sha256:${sha256(bytes)}` !== layers[0].digest) throw new Error("catalog blob does not match its digest")
  return JSON.parse(bytes.toString("utf8"))
}

// Catalog keys use hyphens; connector directories use underscores.
function catalogVersions(catalog) {
  return Object.fromEntries(
    catalog.connectors.map((entry) => [entry.connector_key.replaceAll("-", "_"), entry.latest.version])
  )
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "buffer", stdio: ["ignore", "pipe", "inherit"] })
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

function assertFullManifest(sourcePath, bytes) {
  const manifest = JSON.parse(bytes.toString("utf8"))
  if (typeof manifest.source?.id !== "string" || !Array.isArray(manifest.streams) || !manifest.runtime_requirements) {
    throw new Error(`${sourcePath} is missing source.id, streams, or runtime_requirements`)
  }
  if (!manifest.streams.every((stream) => stream.schema && typeof stream.schema === "object")) {
    throw new Error(`${sourcePath} has a stream without its full schema`)
  }
}

function sourceRepository(commit) {
  const localRepo = process.env.DATA_CONNECTORS_REPO
  if (localRepo) return { cwd: localRepo, cleanup: () => {} }

  const scratchBase = process.env.RUNNER_TEMP ?? tmpdir()
  mkdirSync(scratchBase, { recursive: true })
  const scratch = mkdtempSync(join(scratchBase, "dc-shipped-manifests-"))
  try {
    execFileSync("git", ["init", "--quiet", scratch])
    execFileSync("git", ["-C", scratch, "fetch", "--quiet", "--depth=1", REMOTE, commit])
    return { cwd: scratch, cleanup: () => rmSync(scratch, { recursive: true, force: true }) }
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true })
    throw error
  }
}

function sourceManifestPaths(repo, commit) {
  return git(["ls-tree", "-r", "--name-only", commit, "connectors"], repo)
    .toString("utf8")
    .trim()
    .split("\n")
    .filter((path) => /^connectors\/[^/]+\/manifest\.json$/.test(path))
    .sort()
}

function snapshotDigests(snapshotDir) {
  const connectorsDir = join(snapshotDir, "connectors")
  const digests = {}
  for (const connector of readdirSync(connectorsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    const path = join(connectorsDir, connector.name, "manifest.json")
    const relativePath = relative(snapshotDir, path).split("\\").join("/")
    digests[relativePath] = sha256(readFileSync(path))
  }
  return Object.fromEntries(Object.entries(digests).sort(([left], [right]) => left.localeCompare(right)))
}

async function checkSnapshot(snapshotDir = SNAPSHOT_DIR) {
  const provenance = JSON.parse(readFileSync(join(snapshotDir, "provenance.json"), "utf8"))
  if (!SHA_PATTERN.test(provenance.commit ?? "")) throw new Error("provenance commit must be a full 40-character SHA")
  const actual = snapshotDigests(snapshotDir)
  const expected = provenance.files
  if (!expected || JSON.stringify(actual) !== JSON.stringify(expected)) {
    const missing = Object.keys(expected ?? {}).filter((path) => !(path in actual))
    const unexpected = Object.keys(actual).filter((path) => !(path in (expected ?? {})))
    const changed = Object.keys(expected ?? {}).filter((path) => actual[path] && actual[path] !== expected[path])
    throw new Error(
      `snapshot does not match provenance: ${[
        ...missing.map((path) => `missing ${path}`),
        ...unexpected.map((path) => `unexpected ${path}`),
        ...changed.map((path) => `sha256 mismatch ${path}`),
      ].join(", ")}`
    )
  }

  const released = provenance.release?.versions
  if (!released || Object.keys(released).length === 0) {
    throw new Error("provenance.json has no release.versions; regenerate with --release")
  }
  const behind = []
  for (const [connector, releasedVersion] of Object.entries(released)) {
    const manifestPath = join(snapshotDir, "connectors", connector, "manifest.json")
    let vendoredVersion
    try {
      vendoredVersion = JSON.parse(readFileSync(manifestPath, "utf8")).version
    } catch {
      vendoredVersion = "(missing)"
    }
    if (vendoredVersion !== releasedVersion) {
      behind.push(`${connector}: vendored ${vendoredVersion}, released ${releasedVersion}`)
    }
  }
  if (behind.length > 0) {
    throw new Error(
      `vendored manifests differ from the release recorded in provenance.json (regenerate with --release): ${behind.join("; ")}`
    )
  }

  if (process.argv.includes("--freshness")) {
    try {
      const live = catalogVersions(await fetchPublishedCatalog())
      const newer = Object.entries(live).filter(([connector, version]) => released[connector] && released[connector] !== version)
      for (const [connector, version] of newer) {
        console.warn(`[shipped-manifests] ${connector}: vendored ${released[connector]}, published catalog now ${version}; informational only.`)
      }
    } catch (error) {
      console.warn(`[shipped-manifests] catalog freshness lookup failed; integrity is valid: ${error.message}`)
    }
    try {
      const main = execFileSync("git", ["ls-remote", REMOTE, "refs/heads/main"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }).trim().split(/\s+/)[0]
      if (main && main !== provenance.commit) {
        console.warn(
          `[shipped-manifests] snapshot pin ${provenance.commit} differs from data-connectors main ${main}; informational only. Regenerate with --release when ready.`
        )
      }
    } catch (error) {
      console.warn(`[shipped-manifests] freshness lookup failed; integrity is valid: ${error.message}`)
    }
  }
  console.log(`[shipped-manifests] ${Object.keys(actual).length} manifests match provenance at ${provenance.commit}`)
}

async function syncSnapshot(catalogFile) {
  const catalog = catalogFile ? JSON.parse(readFileSync(catalogFile, "utf8")) : await fetchPublishedCatalog()
  const commit = catalog.source_commit
  if (!SHA_PATTERN.test(commit ?? "")) throw new Error("catalog source_commit must be a full 40-character SHA")
  const released = catalogVersions(catalog)
  const source = sourceRepository(commit)
  let staging
  try {
    staging = mkdtempSync(join(dirname(SNAPSHOT_DIR), ".shipped-manifests-stage-"))
    const paths = sourceManifestPaths(source.cwd, commit)
    if (paths.length === 0) throw new Error(`no connectors/*/manifest.json files found at ${commit}`)

    const files = {}
    const versions = {}
    for (const sourcePath of paths) {
      const bytes = git(["show", `${commit}:${sourcePath}`], source.cwd)
      assertFullManifest(sourcePath, bytes)
      const connector = sourcePath.split("/")[1]
      const version = JSON.parse(bytes.toString("utf8")).version
      if (connector in released) {
        if (released[connector] !== version) {
          throw new Error(`${connector}: catalog lists ${released[connector]} but ${commit} has ${version}`)
        }
        versions[connector] = version
      }
      const targetPath = join(staging, sourcePath)
      mkdirSync(dirname(targetPath), { recursive: true })
      writeFileSync(targetPath, bytes)
      files[relative(staging, targetPath).split("\\").join("/")] = sha256(bytes)
    }
    const missingFromSource = Object.keys(released).filter((connector) => !(connector in versions))
    if (missingFromSource.length > 0) throw new Error(`catalog lists connectors with no manifest at ${commit}: ${missingFromSource.join(", ")}`)
    writeFileSync(
      join(staging, "provenance.json"),
      `${JSON.stringify({ repository: "PDP-Connect/data-connectors", commit, release: { catalog_generated_at: catalog.generated_at, versions: Object.fromEntries(Object.entries(versions).sort(([a], [b]) => a.localeCompare(b))) }, files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) }, null, 2)}\n`
    )
    await checkSnapshot(staging)
    const previous = `${staging}-previous`
    renameSync(SNAPSHOT_DIR, previous)
    try {
      renameSync(staging, SNAPSHOT_DIR)
    } catch (error) {
      renameSync(previous, SNAPSHOT_DIR)
      throw error
    }
    rmSync(previous, { recursive: true, force: true })
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true })
    source.cleanup()
  }
}

const releaseIndex = process.argv.indexOf("--release")
if (releaseIndex !== -1) {
  const file = process.argv[releaseIndex + 1]
  await syncSnapshot(file?.startsWith("--") ? undefined : file)
} else if (process.argv.length === 2 || process.argv[2] === "--check") await checkSnapshot()
else throw new Error("usage: sync-shipped-manifests.mjs [--check [--freshness] | --release [catalog.json]]")
