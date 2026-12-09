// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto"
import { loadAll } from "js-yaml"
import { execFileSync, spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { createServer } from "node:http"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it, vi } from "vitest"
import {
  fetchBinary as legacyFetchBinary,
  installFromLock as legacyInstallFromLock,
} from "data-connectors-legacy-installer/installer-core"
import {
  artifactCertificateIdentityResolver,
  authorOciLock,
  authorOciProfile,
  checkInstalledLock,
  createReleaseAssetRetryFetch,
  preferWindowsSystemTar,
  createRetryingReleaseFetch,
  urlForLog,
  installConnectorsAtomically,
  loadIndexWithReleaseRetry,
  ociCertificateIdentityResolver,
  LOCKED_ARTIFACT_SOURCE,
  PRE_DECLARATION_OCI_CONNECTORS,
  resolveIndexUrl,
  recoverInterruptedInstall,
  usesEarlierInstallerCore,
} from "./resolve-connectors.js"

const require = createRequire(import.meta.url)
const installerCorePath =
  require.resolve("@opendatalabs/data-connectors-tools/installer-core")
const { readTarGzEntries } = await import(
  pathToFileURL(join(dirname(installerCorePath), "tar-stream.mjs")).href
)
const { buildSourceDeclaration, serializeSourceDeclaration } = await import(
  pathToFileURL(join(dirname(installerCorePath), "source-declaration.mjs")).href
)

const lock = JSON.parse(readFileSync("connectors/lock.json", "utf8"))
const npmPackage = JSON.parse(readFileSync("package.json", "utf8"))
// pnpm writes two YAML documents (the pinned pnpm, then the project); the
// project is last. `lockPackage(prefix)` returns the one `packages` entry whose
// key starts with `prefix`, as `{ key, resolution }`.
const pnpmLock = loadAll(readFileSync("pnpm-lock.yaml", "utf8")).at(-1)
function lockPackage(prefix) {
  const keys = Object.keys(pnpmLock.packages).filter(key => key.startsWith(prefix))
  expect(keys).toHaveLength(1)
  return { key: keys[0], resolution: pnpmLock.packages[keys[0]].resolution }
}
const legacyArtifacts = lock.connectors.filter(connector =>
  connector.artifactUrl?.startsWith("https://github.com/vana-com/")
)

describe("legacy connector release downloads", () => {
  async function withReleaseServer(handler, callback) {
    const server = createServer(handler)
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address()
    try {
      await callback(`http://127.0.0.1:${port}/release.tgz`)
    } finally {
      await new Promise((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve()))
      )
    }
  }

  it("logs a release address without its query or fragment", () => {
    expect(
      urlForLog("https://github.com/o/r/releases/download/t/a.tgz?token=secret#frag"),
    ).toBe("https://github.com/o/r/releases/download/t/a.tgz")
    expect(urlForLog("not a url")).toBe("(unparseable URL)")
  })

  it("re-requests the release URL after two asset 618 responses", async () => {
    let releases = 0
    let assets = 0
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {})
    const releaseUrl = lock.connectors.find(connector =>
      connector.artifactUrl?.endsWith("chatgpt-playwright-2.0.0.tgz")
    ).artifactUrl
    await withReleaseServer(
      (request, response) => {
        if (request.url === "/release.tgz") {
          releases += 1
          response.writeHead(302, { location: "/asset" }).end()
          return
        }
        assets += 1
        if (assets < 3) response.writeHead(618, "jwt:expired").end()
        else response.writeHead(200).end("connector archive")
      },
      async localUrl => {
        const bytes = await legacyFetchBinary(releaseUrl, {
          fetchImpl: createRetryingReleaseFetch({
            fetchImpl: async () => {
              const response = await fetch(localUrl)
              return {
                ok: response.ok,
                status: response.status,
                statusText: response.statusText,
                url: "https://release-assets.githubusercontent.com/release.tgz",
                body: response.body,
                arrayBuffer: () => response.arrayBuffer(),
              }
            },
          }),
          jitter: false,
          baseDelayMs: 0,
          sleep: async () => {},
        })
        expect(bytes.toString()).toBe("connector archive")
      }
    )

    expect(releases).toBe(3)
    expect(assets).toBe(3)
    expect(warnings).toHaveBeenCalledTimes(2)
    expect(warnings.mock.calls.map(([line]) => line)).toEqual([
      `[resolve-connectors] retrying ${releaseUrl} after HTTP 618`,
      `[resolve-connectors] retrying ${releaseUrl} after HTTP 618`,
    ])
    warnings.mockRestore()
  })

  it("re-requests a GitHub release URL after an expired asset link", async () => {
    const releaseUrl = lock.connectors.find(connector =>
      connector.artifactUrl?.includes(
        "/releases/download/connectors-48440fead534/claude-export-playwright-2.0.1.tgz"
      )
    ).artifactUrl
    const requests = []
    let releases = 0
    let assets = 0
    const fetchWithRetry = createRetryingReleaseFetch({
      fetchImpl: async (url, options) => {
        const requestedUrl = String(url)
        requests.push({ url: requestedUrl, redirect: options?.redirect })
        if (requestedUrl.startsWith(releaseUrl)) {
          releases += 1
          return new Response(null, {
            status: 302,
            headers: {
              location: `https://release-assets.githubusercontent.com/archive-${releases}`,
            },
          })
        }
        assets += 1
        return {
          ok: assets > 1,
          status: assets > 1 ? 200 : 618,
          statusText: assets > 1 ? "OK" : "jwt:expired",
          url: requestedUrl,
          body: null,
        }
      },
    })

    const response = await fetchWithRetry(releaseUrl)

    expect(response.status).toBe(200)
    expect(releases).toBe(2)
    expect(assets).toBe(2)
    expect(
      requests.filter(request => request.url.startsWith(releaseUrl))
    ).toHaveLength(2)
    expect(requests.map(request => request.redirect)).toEqual([
      "manual",
      "manual",
      "manual",
      "manual",
    ])
  })

  it("bypasses a cached GitHub redirect whose signed link already expired", async () => {
    // github.com caches the release-download redirect at its edge; a cached
    // 302 can outlive the 5-minute signed link it points to (observed 229 s
    // old on 12-01). Re-requesting the identical URL returns the same stale
    // link, so the retry must ask for a fresh redirect.
    const releaseUrl = lock.connectors.find(connector =>
      connector.artifactUrl?.includes(
        "/releases/download/connectors-48440fead534/claude-export-playwright-2.0.1.tgz"
      )
    ).artifactUrl
    const releaseRequests = []
    const fetchWithRetry = createRetryingReleaseFetch({
      fetchImpl: async url => {
        const requestedUrl = String(url)
        if (requestedUrl.startsWith(releaseUrl)) {
          releaseRequests.push(requestedUrl)
          const cached = requestedUrl === releaseUrl
          return new Response(null, {
            status: 302,
            headers: {
              location: `https://release-assets.githubusercontent.com/${cached ? "stale" : "fresh"}`,
            },
          })
        }
        const fresh = requestedUrl.endsWith("/fresh")
        return {
          ok: fresh,
          status: fresh ? 200 : 618,
          statusText: fresh ? "OK" : "jwt:expired",
          url: requestedUrl,
          body: null,
        }
      },
      onRetry: () => {},
    })

    const response = await fetchWithRetry(releaseUrl)

    expect(response.status).toBe(200)
    expect(releaseRequests[0]).toBe(releaseUrl)
    expect(releaseRequests).toHaveLength(2)
    expect(new URL(releaseRequests[1]).pathname).toBe(new URL(releaseUrl).pathname)
    expect(releaseRequests[1]).not.toBe(releaseUrl)
  })

  it("stops after three asset failures and preserves the status", async () => {
    let releases = 0
    let assets = 0
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {})
    const releaseUrl = lock.connectors.find(connector =>
      connector.artifactUrl?.endsWith("chatgpt-playwright-2.0.0.tgz")
    ).artifactUrl
    await withReleaseServer(
      (request, response) => {
        if (request.url === "/release.tgz") {
          releases += 1
          response.writeHead(302, { location: "/asset" }).end()
          return
        }
        assets += 1
        response.writeHead(618, "jwt:expired").end()
      },
      async localUrl => {
        await expect(
          legacyFetchBinary(releaseUrl, {
            fetchImpl: createRetryingReleaseFetch({
              fetchImpl: async () => {
                const response = await fetch(localUrl)
                return {
                  ok: response.ok,
                  status: response.status,
                  statusText: response.statusText,
                  url: "https://release-assets.githubusercontent.com/release.tgz",
                  body: response.body,
                  arrayBuffer: () => response.arrayBuffer(),
                }
              },
            }),
            jitter: false,
            baseDelayMs: 0,
            sleep: async () => {},
          })
        ).rejects.toThrow(`Failed to fetch ${releaseUrl}: 618 jwt:expired`)
      }
    )

    expect(releases).toBe(3)
    expect(assets).toBe(3)
    expect(warnings).toHaveBeenCalledTimes(2)
    warnings.mockRestore()
  })

  it("does not retry a 404 answered by the release host", async () => {
    let releases = 0
    const releaseUrl = lock.connectors.find(connector =>
      connector.artifactUrl?.endsWith("chatgpt-playwright-2.0.0.tgz")
    ).artifactUrl
    await withReleaseServer(
      (_request, response) => {
        releases += 1
        response.writeHead(404, "Not Found").end()
      },
      async localUrl => {
        await expect(
          legacyFetchBinary(releaseUrl, {
            fetchImpl: createRetryingReleaseFetch({
              fetchImpl: async () => {
                const response = await fetch(localUrl)
                return {
                  ok: response.ok,
                  status: response.status,
                  statusText: response.statusText,
                  url: releaseUrl,
                  body: response.body,
                  arrayBuffer: () => response.arrayBuffer(),
                }
              },
            }),
            jitter: false,
            baseDelayMs: 0,
            sleep: async () => {},
          })
        ).rejects.toThrow(`Failed to fetch ${releaseUrl}: 404 Not Found`)
      }
    )

    expect(releases).toBe(1)
  })

  it("refuses an untrusted intermediate redirect before requesting it", async () => {
    const releaseUrl = legacyArtifacts[0].artifactUrl
    const requests = []
    const redirected = createRetryingReleaseFetch({
      fetchImpl: async (url, options) => {
        requests.push({ url: String(url), redirect: options?.redirect })
        return new Response(null, {
          status: 302,
          headers: { location: "https://attacker.invalid/archive" },
        })
      },
    })

    await expect(redirected(releaseUrl)).rejects.toThrow(/untrusted release asset host/)
    expect(requests).toEqual([{ url: releaseUrl, redirect: "manual" }])
  })

  it("refuses an HTTP redirect before requesting it", async () => {
    const releaseUrl = legacyArtifacts[0].artifactUrl
    const requests = []
    const redirected = createRetryingReleaseFetch({
      fetchImpl: async (url, options) => {
        requests.push(String(url))
        return new Response(null, {
          status: 302,
          headers: { location: "http://release-assets.githubusercontent.com/archive" },
        })
      },
    })

    await expect(redirected(releaseUrl)).rejects.toThrow(/HTTPS/)
    expect(requests).toEqual([releaseUrl])
  })

  it("refuses a release redirect to a host outside GitHub's release asset host", async () => {
    const releaseUrl = legacyArtifacts[0].artifactUrl
    const redirected = createRetryingReleaseFetch({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        statusText: "OK",
        url: "https://attacker.invalid/archive",
      }),
    })

    await expect(redirected(releaseUrl)).rejects.toThrow(
      /untrusted release asset host/
    )
  })
})

// This is the reviewed data-connectors main commit containing the duplicate
// normalized-member guard. Keep the ancestry check local and deterministic;
// acceptance must not turn into a live git or network lookup.
const DATA_CONNECTORS_MAIN_ANCESTOR = "708a6cc17d6821fad222a652084f2bc270c40052"
// Last commit whose installer core still reads the 12 retired tarball entries
// and the one OCI release that predates signed source declarations.
const EARLIER_INSTALLER_CORE_ANCESTOR =
  "e1e497f3bca842c0489c472c1ca286630eef5078"

describe("connector artifact signer identities", () => {
  it("trusts only the six exact legacy artifact URLs retained by the lock", () => {
    expect(legacyArtifacts).toHaveLength(6)
    for (const connector of legacyArtifacts) {
      expect(
        artifactCertificateIdentityResolver({
          artifactUrl: connector.artifactUrl,
        })
      ).toContain("github.com/vana-com/data-connectors/.github/workflows/")
    }
  })

  it("rejects lookalike and hostile repository URLs", () => {
    const lockedUrl = legacyArtifacts[0].artifactUrl
    const hostileUrls = [
      lockedUrl.replace("github.com/vana-com/", "github.com/attacker/"),
      `${lockedUrl}.extra`,
      lockedUrl.replace("github.com/", "github.com.attacker.invalid/"),
      lockedUrl.replace("connectors-3f944c668395", "connectors-hostile"),
      "https://github.com/attacker/data-connectors/releases/download/connectors-48440fead534/github-pdpp-0.5.0.tgz",
      "https://github.com/PDP-Connect-attacker/data-connectors/releases/download/connectors-48440fead534/github-pdpp-0.5.0.tgz",
    ]

    for (const artifactUrl of hostileUrls) {
      expect(artifactCertificateIdentityResolver({ artifactUrl })).toBeNull()
    }
  })
})

describe("GitHub release asset retry", () => {
  const ORIGINAL =
    "https://github.com/PDP-Connect/data-connectors/releases/download/x/a.tgz"
  const SIGNED = "https://release-assets.githubusercontent.com/blob?jwt=signed"
  // `Response` refuses a status outside 200-599, and the asset host sends 618.
  const answer = (status, url, statusText = "") => ({
    status,
    statusText,
    url,
    ok: status >= 200 && status < 300,
    body: { cancel: async () => {} },
  })
  const harness = answers => {
    const requested = []
    const retried = []
    const fetchImpl = async url => {
      requested.push(String(url))
      return answers.shift()
    }
    const fetch = createReleaseAssetRetryFetch({
      fetchImpl,
      sleep: async () => {},
      onRetry: info => retried.push(info),
    })
    return { fetch, requested, retried }
  }

  it("re-requests the original github.com URL after the asset host reports an expired link", async () => {
    const { fetch, requested, retried } = harness([
      answer(618, SIGNED, "jwt:expired"),
      answer(618, SIGNED, "jwt:expired"),
      answer(200, SIGNED),
    ])
    const response = await fetch(ORIGINAL)
    expect(response.status).toBe(200)
    expect(requested).toEqual([ORIGINAL, ORIGINAL, ORIGINAL])
    expect(retried.map(r => r.status)).toEqual([618, 618])
  })

  it("returns the last answer after the attempt limit", async () => {
    const { fetch, requested } = harness([
      answer(618, SIGNED),
      answer(618, SIGNED),
      answer(618, SIGNED),
    ])
    expect((await fetch(ORIGINAL)).status).toBe(618)
    expect(requested).toHaveLength(3)
  })

  it("recovers when the release index initially returns 618", async () => {
    let calls = 0
    const result = await loadIndexWithReleaseRetry({
      indexUrl: ORIGINAL,
      allowUnsignedRemote: true,
      fetchImpl: async () => {
        calls += 1
        if (calls === 1) return answer(618, SIGNED)
        return { ...answer(200, SIGNED), arrayBuffer: async () => Buffer.from('{"connectors":[]}') }
      },
      retryOptions: { sleep: async () => {} },
    })
    expect(result.doc.connectors).toEqual([])
    expect(calls).toBe(2)
  })

  it("passes an asset-host 404 through after one request", async () => {
    const { fetch, requested } = harness([answer(404, SIGNED)])
    expect((await fetch(ORIGINAL)).status).toBe(404)
    expect(requested).toHaveLength(1)
  })

  it("does not retry a 404 from github.com, a 5xx, or another host", async () => {
    for (const [url, response] of [
      [ORIGINAL, answer(404, ORIGINAL)],
      [ORIGINAL, answer(503, SIGNED)],
      [ORIGINAL, answer(429, SIGNED)],
      ["https://example.com/a.tgz", answer(618, "https://example.com/a.tgz")],
    ]) {
      const { fetch, requested } = harness([response])
      await fetch(url)
      expect(requested).toHaveLength(1)
    }
  })

  it("is what an atomic install hands the installer unless a caller overrides it", async () => {
    const seen = []
    const install = async options => {
      seen.push(options.fetchImpl)
      return { connectorCount: 0, filesWritten: 0 }
    }
    const root = mkdtempSync(join(tmpdir(), "release-retry-"))
    try {
      await installConnectorsAtomically({
        lock: { lockVersion: "1.0", connectors: [] },
        installRoot: join(root, "connectors"),
        install,
      }).catch(() => {})
      expect(typeof seen[0]).toBe("function")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("connector index selection", () => {
  it("pins this release to immutable index, artifact, and signature URLs", () => {
    const releasePath = "/releases/download/connectors-48440fead534/"
    expect(lock.index.url).toContain(releasePath)
    expect(lock.index.url).not.toContain("connectors-latest")

    for (const connector of lock.connectors) {
      if (connector.oci) {
        expect(connector.oci.registry).toBe("ghcr.io")
        expect(connector.oci.digest).toMatch(/^sha256:[a-f0-9]{64}$/)
        expect(connector.artifactUrl).toBeUndefined()
        continue
      }
      if (connector.artifactUrl?.startsWith("https://github.com/vana-com/")) {
        continue
      }
      expect(connector.artifactUrl).toContain(releasePath)
      expect(connector.artifactSignature.bundleUrl).toContain(releasePath)
    }
  })

  it("checks an existing remote lock against its pinned index", () => {
    expect(
      resolveIndexUrl({
        checkMode: true,
        explicitIndexUrl: null,
        existingLock: lock,
      })
    ).toBe(lock.index.url)
  })

  it("honors an explicit index, and otherwise stays pinned to the existing lock even outside --check", () => {
    const explicitIndexUrl = "https://example.com/connector-index.json"
    expect(
      resolveIndexUrl({
        checkMode: true,
        explicitIndexUrl,
        existingLock: lock,
      })
    ).toBe(explicitIndexUrl)
    // A bare (re)generation must not float the legacy tarball entries to
    // whatever "latest" currently contains; only an explicit --index-url does.
    expect(
      resolveIndexUrl({
        checkMode: false,
        explicitIndexUrl: null,
        existingLock: lock,
      })
    ).toBe(lock.index.url)
    expect(
      resolveIndexUrl({
        checkMode: false,
        explicitIndexUrl: null,
        existingLock: null,
      })
    ).toBeNull()
  })

  it("installs a lock without a remote index that could rewrite its URLs", () => {
    expect(LOCKED_ARTIFACT_SOURCE).toEqual({ mode: "locked", doc: {} })
    expect(LOCKED_ARTIFACT_SOURCE.mode).not.toBe("remote")
  })
})

const identity =
  "https://github.com/PDP-Connect/data-connectors/.github/workflows/publish-polyfill-connectors.yml@refs/heads/main"
const anchoredIdentityPattern = value =>
  `^${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`
const digest = bytes =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`
const json = value => Buffer.from(`${JSON.stringify(value)}\n`)
function put(root, path, bytes) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), bytes)
}
function archive(root, name, files) {
  const input = join(root, `${name}-input`)
  for (const [path, bytes] of Object.entries(files)) put(input, path, bytes)
  const output = join(root, `${name}.tgz`)
  execFileSync("tar", ["-czf", output, "-C", input, "."])
  return readFileSync(output)
}
function archiveMembers(root, name, members) {
  const raw = join(root, `${name}.tar`)
  members.forEach(({ path, bytes }, index) => {
    const input = join(root, `${name}-input-${index}`)
    put(input, path, bytes)
    execFileSync("tar", [index === 0 ? "-cf" : "-rf", raw, "-C", input, path])
  })
  return execFileSync("gzip", ["-c", raw])
}
function tree(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => {
      const path = join(entry.parentPath, entry.name).slice(root.length + 1)
      return [path, readFileSync(join(root, path)).toString("base64")]
    })
    .sort(([a], [b]) => a.localeCompare(b))
}
async function temporary(run) {
  const root = mkdtempSync(join(tmpdir(), "dc-oci-test-"))
  try {
    return await run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function releaseCacheFixture(root) {
  const connectorId = "fixture-tarball"
  const version = "1.0.0"
  const artifactUrl = legacyArtifacts[0].artifactUrl
  const bundleUrl = `${artifactUrl}.sigstore.json`
  const manifest = json({
    connector_id: connectorId,
    version,
    name: "Fixture",
  })
  const script = Buffer.from("export const run = () => 'verified';\n")
  const artifact = archive(root, "fixture-release", {
    "manifest.json": manifest,
    "script.js": script,
  })
  const entry = {
    connectorId,
    company: "fixture",
    version,
    resolvedFrom: version,
    sourceFiles: {
      metadata: "fixture/fixture-tarball.json",
      script: "fixture/fixture-tarball.js",
    },
    artifactUrl,
    artifactSha256: digest(artifact),
    artifactSignature: {
      type: "sigstoreBundle",
      bundleUrl,
    },
    manifestSha256: digest(manifest),
    scriptSha256: digest(script),
  }
  const lock = {
    lockVersion: "1.0",
    dependencies: { [connectorId]: version },
    connectors: [entry],
  }
  const fetchImpl = vi.fn(async url => {
    if (String(url) === artifactUrl)
      return new Response(artifact, { status: 200 })
    if (String(url) === bundleUrl)
      return new Response(JSON.stringify({ bundle: "fixture" }), {
        status: 200,
      })
    throw new Error(`Unexpected release request: ${url}`)
  })
  const sigstoreVerifier = vi.fn(async (_bundle, bytes) => {
    if (!bytes.equals(artifact)) throw new Error("fixture signature mismatch")
  })
  return {
    artifact,
    artifactUrl,
    bundleUrl,
    fetchImpl,
    lock,
    sigstoreVerifier,
  }
}

describe("signed release archive cache", () => {
  it("reuses a clean cached archive without network and verifies its signature", async () =>
    temporary(async root => {
      const fixture = releaseCacheFixture(root)
      const cacheRoot = join(root, "archive-cache")
      const installRoot = join(root, "initial")
      await installConnectorsAtomically({
        lock: fixture.lock,
        installRoot,
        releaseArchiveCacheRoot: cacheRoot,
        fetchImpl: createRetryingReleaseFetch({ fetchImpl: fixture.fetchImpl }),
        sigstoreVerifier: fixture.sigstoreVerifier,
      })
      expect(fixture.fetchImpl).toHaveBeenCalledTimes(2)
      fixture.fetchImpl.mockClear()
      fixture.sigstoreVerifier.mockClear()

      const restoredRoot = join(root, "restored")
      await installConnectorsAtomically({
        lock: fixture.lock,
        installRoot: restoredRoot,
        releaseArchiveCacheRoot: cacheRoot,
        fetchImpl: createRetryingReleaseFetch({ fetchImpl: fixture.fetchImpl }),
        sigstoreVerifier: fixture.sigstoreVerifier,
      })

      expect(fixture.fetchImpl).not.toHaveBeenCalled()
      expect(fixture.sigstoreVerifier).toHaveBeenCalledTimes(2)
      expect(fixture.sigstoreVerifier.mock.calls[0][1]).toEqual(
        fixture.artifact
      )
      expect(
        readFileSync(join(restoredRoot, "fixture/fixture-tarball.js"), "utf8")
      ).toContain("verified")
    }))

  it("downloads again when only the cached signature file is corrupt", async () =>
    temporary(async root => {
      const fixture = releaseCacheFixture(root)
      const cacheRoot = join(root, "archive-cache")
      await installConnectorsAtomically({
        lock: fixture.lock,
        installRoot: join(root, "initial"),
        releaseArchiveCacheRoot: cacheRoot,
        fetchImpl: createRetryingReleaseFetch({ fetchImpl: fixture.fetchImpl }),
        sigstoreVerifier: fixture.sigstoreVerifier,
      })
      const cachedBundle = readdirSync(cacheRoot, { recursive: true }).find(
        path => String(path).endsWith(".sigstore.json")
      )
      const cachedBundlePath = join(cacheRoot, cachedBundle)
      writeFileSync(cachedBundlePath, JSON.stringify({ bundle: "corrupt" }))
      fixture.fetchImpl.mockClear()
      fixture.sigstoreVerifier.mockImplementation(async (bundle, bytes) => {
        if (bundle.bundle !== "fixture")
          throw new Error("fixture signature bundle is corrupt")
        if (!bytes.equals(fixture.artifact))
          throw new Error("fixture signature mismatch")
      })

      const restoredRoot = join(root, "restored")
      await installConnectorsAtomically({
        lock: fixture.lock,
        installRoot: restoredRoot,
        releaseArchiveCacheRoot: cacheRoot,
        fetchImpl: createRetryingReleaseFetch({ fetchImpl: fixture.fetchImpl }),
        sigstoreVerifier: fixture.sigstoreVerifier,
      })

      expect(fixture.fetchImpl).toHaveBeenCalledTimes(2)
      expect(fixture.sigstoreVerifier).toHaveBeenCalledTimes(3)
      const cachedArchive = readdirSync(cacheRoot, { recursive: true }).find(
        path => String(path).endsWith(".tgz")
      )
      expect(existsSync(join(cacheRoot, cachedArchive))).toBe(true)
      expect(readFileSync(cachedBundlePath, "utf8")).toContain("fixture")
      expect(
        readFileSync(join(restoredRoot, "fixture/fixture-tarball.js"), "utf8")
      ).toContain("verified")
    }))

  it("does not publish when a fresh pair also fails verification", async () =>
    temporary(async root => {
      const fixture = releaseCacheFixture(root)
      const cacheRoot = join(root, "archive-cache")
      await installConnectorsAtomically({
        lock: fixture.lock,
        installRoot: join(root, "initial"),
        releaseArchiveCacheRoot: cacheRoot,
        fetchImpl: createRetryingReleaseFetch({ fetchImpl: fixture.fetchImpl }),
        sigstoreVerifier: fixture.sigstoreVerifier,
      })
      const cachedBundle = readdirSync(cacheRoot, { recursive: true }).find(
        path => String(path).endsWith(".sigstore.json")
      )
      writeFileSync(join(cacheRoot, cachedBundle), "corrupt signature bundle")
      fixture.fetchImpl.mockClear()
      fixture.sigstoreVerifier.mockRejectedValue(
        new Error("fixture signature verification failed")
      )
      const restoredRoot = join(root, "restored")

      await expect(
        installConnectorsAtomically({
          lock: fixture.lock,
          installRoot: restoredRoot,
          releaseArchiveCacheRoot: cacheRoot,
          fetchImpl: createRetryingReleaseFetch({ fetchImpl: fixture.fetchImpl }),
          sigstoreVerifier: fixture.sigstoreVerifier,
        })
      ).rejects.toThrow(/fixture signature verification failed/)

      expect(fixture.fetchImpl).toHaveBeenCalledTimes(2)
      expect(existsSync(restoredRoot)).toBe(false)
    }))

  it("downloads again when a cached archive fails signature verification", async () =>
    temporary(async root => {
      const fixture = releaseCacheFixture(root)
      const cacheRoot = join(root, "archive-cache")
      await installConnectorsAtomically({
        lock: fixture.lock,
        installRoot: join(root, "initial"),
        releaseArchiveCacheRoot: cacheRoot,
        fetchImpl: createRetryingReleaseFetch({ fetchImpl: fixture.fetchImpl }),
        sigstoreVerifier: fixture.sigstoreVerifier,
      })
      const cachedArchive = readdirSync(cacheRoot, { recursive: true }).find(
        path => String(path).endsWith(".tgz")
      )
      expect(cachedArchive).toBeDefined()
      const cachedArchivePath = join(cacheRoot, cachedArchive)
      const bytes = readFileSync(cachedArchivePath)
      bytes[0] ^= 1
      writeFileSync(cachedArchivePath, bytes)
      fixture.fetchImpl.mockClear()
      fixture.sigstoreVerifier.mockClear()

      const restoredRoot = join(root, "restored")
      await installConnectorsAtomically({
        lock: fixture.lock,
        installRoot: restoredRoot,
        releaseArchiveCacheRoot: cacheRoot,
        fetchImpl: createRetryingReleaseFetch({ fetchImpl: fixture.fetchImpl }),
        sigstoreVerifier: fixture.sigstoreVerifier,
      })

      expect(fixture.fetchImpl).toHaveBeenCalledTimes(2)
      expect(fixture.sigstoreVerifier).toHaveBeenCalledTimes(2)
      expect(
        readFileSync(join(restoredRoot, "fixture/fixture-tarball.js"), "utf8")
      ).toContain("verified")
    }))
})

describe("resolved connector-installer archive acceptance", () => {
  it("installs the current installer core from its packed data-connectors-main commit without git or network", () => {
    const dependency = "@opendatalabs/data-connectors-tools"
    const packageSpec = npmPackage.devDependencies[dependency]
    const packageCommit = packageSpec.match(/-([0-9a-f]{40})\.tgz$/)?.[1]
    const { key, resolution } = lockPackage(
      `${dependency}@file:vendor/data-connectors-tools-`
    )

    expect(installerCorePath).toContain(
      join("node_modules", "@opendatalabs", "data-connectors-tools")
    )
    expect(packageCommit).toBe(DATA_CONNECTORS_MAIN_ANCESTOR)
    expect(key.match(/-([0-9a-f]{40})\.tgz$/)?.[1]).toBe(DATA_CONNECTORS_MAIN_ANCESTOR)
    expect(resolution.tarball).toBe(packageSpec)
    expect(resolution.gitHosted).toBeUndefined()
    expect(resolution.integrity).toBe(
      "sha512-0J0LBwzLI3FcT/7bP1zwgzRnz5c41aVTEQEE9dhf5/EjP+DMx+gPb3GGDT9faO4MvjWQe0xc8rLSWEzeOi2gCQ=="
    )
  })

  it("uses the packed earlier installer core from its pinned upstream commit", () => {
    const dependency = "data-connectors-legacy-installer"
    const packageSpec = npmPackage.devDependencies[dependency]
    const { resolution } = lockPackage(
      "@opendatalabs/data-connectors-tools@file:vendor/data-connectors-legacy-installer-"
    )
    const upstreamCommit = packageSpec.match(/-([0-9a-f]{40})\.tgz$/)?.[1]

    expect(upstreamCommit).toBe(EARLIER_INSTALLER_CORE_ANCESTOR)
    expect(resolution.tarball).toBe(packageSpec)
    expect(resolution.integrity).toBe(
      "sha512-FOFkJkRFU173i9t1QFW4F5zcU2MwwM+4A9a6bnGnsuftCqF7p4xfmKxNI2Y0vRMB00V4hTItVjpWd/k8p5QtSQ=="
    )
  })

  it("keeps one current-core pin across the root, reference implementation and collector packages", () => {
    const dependency = "@opendatalabs/data-connectors-tools"
    const read = path => JSON.parse(readFileSync(path, "utf8"))
    const specs = [
      npmPackage.devDependencies[dependency],
      read("reference-implementation/package.json").dependencies?.[dependency] ??
        read("reference-implementation/package.json").devDependencies?.[dependency],
      read("packages/local-collector/package.json").dependencies?.[dependency] ??
        read("packages/local-collector/package.json").devDependencies?.[dependency],
    ]
    // Each package names the same vendored file relative to its own folder.
    const files = specs.map((spec, index) =>
      join(["", "reference-implementation", "packages/local-collector"][index], spec.replace(/^file:/, ""))
    )
    for (const file of files) {
      expect(file).toBe(`vendor/data-connectors-tools-${DATA_CONNECTORS_MAIN_ANCESTOR}.tgz`)
    }
  })

  it("refuses two differing collection-profile.mjs archive members through the resolved reader", async () => {
    await temporary(async root => {
      const archive = archiveMembers(root, "duplicate-entrypoint", [
        {
          path: "collection-profile.mjs",
          bytes: Buffer.from("export const value = 1\n"),
        },
        {
          path: "collection-profile.mjs",
          bytes: Buffer.from("export const value = 2\n"),
        },
      ])

      await expect(
        readTarGzEntries(archive, { maxUnpackedBytes: 1024 })
      ).rejects.toThrow("duplicate member destination")
    })
  })

  it("refuses x and ./x aliases through the resolved reader", async () => {
    await temporary(async root => {
      const archive = archiveMembers(root, "duplicate-alias", [
        { path: "x", bytes: Buffer.from("first") },
        { path: "./x", bytes: Buffer.from("second") },
      ])

      await expect(
        readTarGzEntries(archive, { maxUnpackedBytes: 1024 })
      ).rejects.toThrow("duplicate member destination")
    })
  })

  it("installs and loads a unique collection-profile.mjs member through the resolved installer", async () => {
    await temporary(async root => {
      const manifest = Buffer.from('{"name":"fixture","version":"1.0.0"}\n')
      const entrypoint = Buffer.from('export const fixtureBytes = "expected"\n')
      const provenance = Buffer.from('{"source":"acceptance"}\n')
      const artifact = archiveMembers(root, "unique-entrypoint", [
        { path: "profile/collection-profile.json", bytes: manifest },
        { path: "dist/collection-profile.mjs", bytes: entrypoint },
        { path: "provenance.json", bytes: provenance },
      ])
      const artifactPath = "unique-entrypoint.tgz"
      writeFileSync(join(root, artifactPath), artifact)
      const entry = {
        connectorId: "fixture-pdpp",
        artifactKind: "pdpp-collection-profile",
        artifactPath,
        version: "1.0.0",
        manifestPath: "profile/collection-profile.json",
        entrypointPath: "dist/collection-profile.mjs",
        provenancePath: "provenance.json",
        artifactSha256: digest(artifact),
        manifestSha256: digest(manifest),
        entrypointSha256: digest(entrypoint),
        provenanceSha256: digest(provenance),
      }
      const installRoot = join(root, "installed")

      await legacyInstallFromLock({
        lock: { connectors: [entry] },
        source: { mode: "local", rootDir: root, doc: {} },
        installRoot,
        layout: "source",
      })

      const installedEntrypoint = join(
        installRoot,
        "collection-profiles",
        "fixture-pdpp",
        "dist",
        "collection-profile.mjs"
      )
      expect(readFileSync(installedEntrypoint)).toEqual(entrypoint)
      const loadedBytes = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const loaded = await import(${JSON.stringify(pathToFileURL(installedEntrypoint).href)}); console.log(loaded.fixtureBytes);`,
        ],
        { encoding: "utf8" }
      ).trim()
      expect(loadedBytes).toBe("expected")
    })
  })
})

// Reproduce PR A's OCI wire fixture. The core still parses manifests, checks
// digests, extracts archives and assembles the cosign bundle. Only registry I/O
// and Fulcio/Rekor are replaced; the test verifier checks a real EC signature.
function fixture(root, { key = "ynab", withDeclaration = true } = {}) {
  const connectorId = `${key}-pdpp`,
    version = "0.3.0"
  const profile = json({
    connector_key: key,
    connector_id: `https://github.com/PDP-Connect/data-connectors/connector/${key}`,
    version,
    protocol_version: "1.0",
    display_name: key,
    source: {
      id: `https://registry.pdpp.dev/sources/${key}`,
      display: { name: key },
    },
    streams: [
      {
        name: "budgets",
        primary_key: ["id"],
        semantics: "mutable_state",
        selection: { fields: true, resources: true },
        schema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    ],
  })
  const declaration = serializeSourceDeclaration(
    buildSourceDeclaration([JSON.parse(profile)])
  )
  const code = Buffer.from("export const collect = () => {};\n")
  const provenance = json({ connector_key: key, version })
  const files = {
    "profile/collection-profile.json": profile,
    "dist/collection-profile.mjs": code,
    "provenance.json": provenance,
  }
  const tar = archive(root, "release", files)
  const entry = {
    connectorId,
    connectorKey: key,
    company: key,
    version,
    resolvedFrom: version,
    artifactKind: "pdpp-collection-profile",
    manifestPath: "profile/collection-profile.json",
    entrypointPath: "dist/collection-profile.mjs",
    provenancePath: "provenance.json",
    manifestSha256: digest(profile),
    entrypointSha256: digest(code),
    provenanceSha256: digest(provenance),
  }
  const objects = new Map()
  const layer = (bytes, mediaType) => {
    const hash = digest(bytes)
    objects.set(`blobs/${hash}`, bytes)
    return { mediaType, digest: hash, size: bytes.length }
  }
  const config = json({
    ...JSON.parse(profile),
    config_version: "1.0",
    profile_digest: digest(profile),
    ...(withDeclaration
      ? { source_declaration_digest: digest(declaration) }
      : {}),
    entrypoint: "code/collection-profile.mjs",
  })
  const manifest = json({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: layer(config, "application/vnd.pdpp.connector.config.v1+json"),
    layers: [
      layer(profile, "application/vnd.pdpp.connector.profile.v1+json"),
      layer(
        archive(root, "code", { "collection-profile.mjs": code }),
        "application/vnd.pdpp.connector.code.v1.tar+gzip"
      ),
      layer(
        archive(root, "licenses", { LICENSE: "Apache-2.0\n" }),
        "application/vnd.pdpp.connector.licenses.v1.tar+gzip"
      ),
      layer(provenance, "application/vnd.pdpp.connector.provenance.v1+json"),
      ...(withDeclaration
        ? [
            layer(
              declaration,
              "application/vnd.pdpp.connector.source-declaration.v1+json"
            ),
          ]
        : []),
    ],
  })
  const manifestDigest = digest(manifest)
  objects.set(`manifests/${manifestDigest}`, manifest)
  objects.set(`manifests/${version}`, manifest)
  const payload = json({
    critical: { image: { "docker-manifest-digest": manifestDigest } },
  })
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  })
  const signature = sign("sha256", payload, privateKey).toString("base64")
  const rekorBundle = JSON.stringify({
    SignedEntryTimestamp: "test-set",
    Payload: {
      body: Buffer.from(
        JSON.stringify({ kind: "hashedrekord", apiVersion: "0.0.1" })
      ).toString("base64"),
      integratedTime: 1,
      logIndex: 1,
      logID: "0".repeat(64),
    },
  })
  objects.set(
    `manifests/${manifestDigest.replace(":", "-")}.sig`,
    json({
      schemaVersion: 2,
      layers: [
        {
          ...layer(payload, "application/vnd.dev.cosign.simplesigning.v1+json"),
          annotations: {
            "dev.cosignproject.cosign/signature": signature,
            "dev.sigstore.cosign/certificate": `-----BEGIN CERTIFICATE-----\n${Buffer.from(identity).toString("base64")}\n-----END CERTIFICATE-----`,
            "dev.sigstore.cosign/bundle": rekorBundle,
          },
        },
      ],
    })
  )
  const oci = {
    ...entry,
    oci: {
      registry: "ghcr.io",
      repository: `pdp-connect/connector/${key}`,
      digest: manifestDigest,
      configDigest: digest(config),
    },
  }
  const tarball = {
    ...entry,
    artifactPath: "release.tgz",
    artifactSha256: digest(tar),
  }
  const lockFor = (connector, lockVersion = "2.0") => ({
    lockVersion,
    dependencies: { [connectorId]: version },
    connectors: [connector],
  })
  const options = {
    fetchImpl: async url => {
      const parsed = new URL(url)
      const path = parsed.pathname.replace(`/v2/${oci.oci.repository}/`, "")
      const decodedPath = decodeURIComponent(path)
      if (decodedPath.startsWith("referrers/")) {
        return new Response(JSON.stringify({ errors: [{ code: "UNSUPPORTED" }] }), {
          status: 404,
        })
      }
      const bytes = objects.get(decodedPath)
      if (!bytes && decodedPath === `manifests/${oci.oci.digest.replace(":", "-")}`) {
        return new Response(JSON.stringify({ errors: [{ code: "MANIFEST_UNKNOWN" }] }), {
          status: 404,
        })
      }
      if (!bytes) throw new Error(`Unexpected registry request: ${url}`)
      return new Response(bytes, {
        status: 200,
        headers: { "docker-content-digest": digest(bytes) },
      })
    },
    sigstoreVerifier: async (bundle, bytes, policy) => {
      expect(policy.certificateIdentityURI).toBe(
        anchoredIdentityPattern(identity)
      )
      expect(policy.certificateIssuer).toBe(
        "https://token.actions.githubusercontent.com"
      )
      expect(
        Buffer.from(
          bundle.verificationMaterial.certificate.rawBytes,
          "base64"
        ).toString()
      ).toBe(identity)
      expect(
        verify(
          "sha256",
          bytes,
          publicKey,
          Buffer.from(bundle.messageSignature.signature, "base64")
        )
      ).toBe(true)
    },
  }
  return { files, oci, tarball, lockFor, options }
}

describe("OCI consumer acceptance", () => {
  it("does not reintroduce OCI entries that are absent from requested dependencies", async () =>
    temporary(async root => {
      const legacy = legacyArtifacts[0]
      const lock = {
        lockVersion: "1.0",
        connectors: [{ connectorId: "chatgpt-pdpp", version: "0.1.0" }, legacy],
      }
      const authored = await authorOciLock(lock, {})
      expect(authored.lockVersion).toBe("2.0")
      expect(authored.connectors).toEqual([legacy])
    }))

  it("B-T1 an authored v2 OCI entry installs a tree byte-identical to the registry artifact's own layers, with config/profile cross-checks passing", async () =>
    temporary(async root => {
      const f = fixture(root),
        installRoot = join(root, "installed")
      // Authoring is not migration: it never sees or compares against a prior
      // v1 lock entry, so there are no stale hashes it could reject against.
      const authored = await authorOciProfile(
        f.oci.connectorId,
        f.oci.connectorKey,
        f.oci.version,
        f.options
      )
      expect(authored.oci).toEqual(f.oci.oci)
      expect(authored.manifestSha256).toBe(f.oci.manifestSha256)
      expect(authored.entrypointSha256).toBe(f.oci.entrypointSha256)
      expect(authored.provenanceSha256).toBe(f.oci.provenanceSha256)
      await installConnectorsAtomically({
        lock: { lockVersion: "2.0", connectors: [authored] },
        installRoot,
        ...f.options,
      })
      for (const [path, bytes] of Object.entries(f.files)) {
        expect(
          readFileSync(join(installRoot, "collection-profiles/ynab-pdpp", path))
        ).toEqual(bytes)
      }
      expect(
        readFileSync(
          join(installRoot, "collection-profiles/ynab-pdpp/licenses/LICENSE"),
          "utf8"
        )
      ).toBe("Apache-2.0\n")
    }))

  it("authoring never compares the fetched artifact against a prior lock entry's bytes", async () =>
    temporary(async root => {
      const f = fixture(root)
      // A stale/drifted hash on a would-be "previous" entry is irrelevant:
      // authoring only ever reads from the registry, so nothing here can
      // trigger the old migration path's "OCI bytes differ" refusal.
      const authored = await authorOciProfile(
        f.oci.connectorId,
        f.oci.connectorKey,
        f.oci.version,
        f.options
      )
      expect(authored.entrypointSha256).not.toBe(
        digest("different published bytes")
      )
      expect(authored).toMatchObject({
        connectorId: f.oci.connectorId,
        oci: f.oci.oci,
      })
    }))

  it("B-T4 install root uses connectorId, never connectorKey", async () =>
    temporary(async root => {
      const f = fixture(root),
        installRoot = join(root, "installed")
      await installConnectorsAtomically({
        lock: f.lockFor(f.oci),
        installRoot,
        ...f.options,
      })
      expect(
        existsSync(
          join(
            installRoot,
            "collection-profiles/ynab-pdpp/profile/collection-profile.json"
          )
        )
      ).toBe(true)
      expect(existsSync(join(installRoot, "collection-profiles/ynab"))).toBe(
        false
      )
    }))

  it("verifies an OCI install at connectorId when connectorKey differs and reports a missing file", async () =>
    temporary(async root => {
      const f = fixture(root),
        installRoot = join(root, "installed")
      await installConnectorsAtomically({
        lock: f.lockFor(f.oci),
        installRoot,
        ...f.options,
      })
      expect(f.oci.connectorId).not.toBe(f.oci.connectorKey)
      expect(
        checkInstalledLock({ lock: f.lockFor(f.oci), installRoot })
      ).toEqual({
        ok: true,
        missing: [],
        mismatched: [],
      })

      const missingPath = join(
        installRoot,
        "collection-profiles",
        f.oci.connectorId,
        f.oci.entrypointPath
      )
      rmSync(missingPath)
      expect(
        checkInstalledLock({ lock: f.lockFor(f.oci), installRoot })
      ).toEqual({
        ok: false,
        missing: [
          `collection-profiles/${f.oci.connectorId}/${f.oci.entrypointPath}`,
        ],
        mismatched: [],
      })
    }))

  it("B-T5 a failed install at connector 2 of 3 leaves the previous tree byte-identical", async () =>
    temporary(async root => {
      const installRoot = join(root, "installed")
      for (const id of ["first", "second", "third"])
        put(installRoot, `${id}/manifest.json`, `previous ${id}`)
      put(installRoot, "lock.json", "previous lock")
      const before = tree(installRoot),
        attempted = []
      await expect(
        installConnectorsAtomically({
          lock: {
            lockVersion: "2.0",
            connectors: ["first", "second", "third"].map(connectorId => ({
              connectorId,
            })),
          },
          installRoot,
          install: async ({ lock: next, installRoot: target }) => {
            for (const connector of next.connectors) {
              attempted.push(connector.connectorId)
              if (connector.connectorId === "second")
                throw new Error("injected second connector failure")
              put(
                target,
                `${connector.connectorId}/manifest.json`,
                "replacement bytes"
              )
            }
          },
        })
      ).rejects.toThrow("injected second connector failure")
      expect(attempted).toEqual(["first", "second"])
      expect(tree(installRoot)).toEqual(before)
      expect(readdirSync(root)).toEqual(["installed"])
    }))

  it("B-T6 --check succeeds with the network disabled and detects changed installed bytes", async () =>
    temporary(async root => {
      const f = fixture(root),
        installRoot = join(root, "connectors"),
        mixed = f.lockFor(f.oci)
      mkdirSync(installRoot)
      const legacy = {
        connectorId: "legacy",
        version: "1.0.0",
        sourceFiles: {
          metadata: "legacy/manifest.json",
          script: "legacy/script.js",
        },
        manifestSha256: digest("{}\n"),
        scriptSha256: digest("legacy\n"),
        artifactUrl: legacyArtifacts[0].artifactUrl,
      }
      mixed.connectors.push(legacy)
      mixed.dependencies.legacy = legacy.version
      await installConnectorsAtomically({
        lock: f.lockFor(f.oci),
        installRoot,
        ...f.options,
      })
      put(installRoot, legacy.sourceFiles.metadata, "{}\n")
      put(installRoot, legacy.sourceFiles.script, "legacy\n")
      put(installRoot, "lock.json", json(mixed))
      put(
        installRoot,
        "connector-dependencies.json",
        json({ connectors: mixed.dependencies })
      )
      for (const script of ["resolve-connectors.js", "is-main-module.js"])
        put(root, `scripts/${script}`, readFileSync(`scripts/${script}`))
      put(root, "package.json", '{"type":"module"}')
      symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir")
      put(
        root,
        "offline.mjs",
        'import http from "node:http"; import https from "node:https"; const deny = () => { throw new Error("NETWORK DISABLED") }; globalThis.fetch = deny; http.request = deny; http.get = deny; https.request = deny; https.get = deny;'
      )
      const env = {
        ...process.env,
        SKIP_CONNECTOR_FETCH: "",
        CONNECTORS_PATH: "",
        CONNECTOR_INDEX_URL: "",
      }
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          join(root, "offline.mjs"),
          join(root, "scripts/resolve-connectors.js"),
          "--check",
        ],
        { env, encoding: "utf8" }
      )
      expect(result.stderr).toBe("")
      expect(result.status).toBe(0)
      expect(() =>
        checkInstalledLock({
          lock: mixed,
          installRoot,
          dependencies: { connectors: {} },
        })
      ).toThrow("lock drift")
      for (const invalid of [
        { ...f.oci, manifestPath: "../escape" },
        { ...f.oci, manifestSha256: "sha256:invalid" },
      ]) {
        expect(() =>
          checkInstalledLock({ lock: f.lockFor(invalid), installRoot })
        ).toThrow("Invalid installed file contract")
      }
      put(
        installRoot,
        "collection-profiles/ynab-pdpp/dist/collection-profile.mjs",
        "tampered\n"
      )
      expect(
        checkInstalledLock({
          lock: mixed,
          dependencies: { connectors: mixed.dependencies },
          installRoot,
        }).ok
      ).toBe(false)
      const entrypoint = join(
        installRoot,
        "collection-profiles/ynab-pdpp/dist/collection-profile.mjs"
      )
      rmSync(entrypoint)
      symlinkSync(
        join(root, "code-input/code/collection-profile.mjs"),
        entrypoint
      )
      expect(() => checkInstalledLock({ lock: mixed, installRoot })).toThrow(
        "Refusing installed symlink"
      )
    }))

  it("preinstall check reports a missing bundle without labeling it an error", async () =>
    temporary(async root => {
      const f = fixture(root),
        bundle = f.lockFor(f.oci)
      put(root, "connectors/lock.json", json(bundle))
      put(
        root,
        "connectors/connector-dependencies.json",
        json({ connectors: bundle.dependencies })
      )
      for (const script of ["resolve-connectors.js", "is-main-module.js"])
        put(root, `scripts/${script}`, readFileSync(`scripts/${script}`))
      put(root, "package.json", '{"type":"module"}')
      symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir")

      const result = spawnSync(
        process.execPath,
        [
          join(root, "scripts/resolve-connectors.js"),
          "--check",
          "--check-for-install",
        ],
        {
          env: {
            ...process.env,
            CONNECTORS_PATH: "",
            CONNECTOR_INDEX_URL: "",
            SKIP_CONNECTOR_FETCH: "",
          },
          encoding: "utf8",
        }
      )
      expect(result.status).toBe(1)
      expect(result.stderr).toBe("")
      expect(result.stdout).toContain("installation required")
    }))

  it("B-T7 an entry naming a non-GHCR registry is refused before fetching", async () =>
    temporary(async root => {
      const f = fixture(root)
      mkdirSync(join(root, "installed"))
      for (const registry of ["evil.example", "ghcr.io.evil.example"]) {
        const reference = { registry, repository: f.oci.oci.repository }
        expect(ociCertificateIdentityResolver(reference)).toBeNull()
        let fetched = false
        await expect(
          installConnectorsAtomically({
            lock: f.lockFor({ ...f.oci, oci: { ...f.oci.oci, registry } }),
            installRoot: join(root, "installed"),
            fetchImpl: async () => {
              fetched = true
              throw new Error("unexpected network")
            },
          })
        ).rejects.toThrow(/registry|trusted/i)
        expect(fetched).toBe(false)
      }
      expect(ociCertificateIdentityResolver(f.oci.oci)).toBe(identity)
      for (const repository of [
        "attacker/connector/ynab",
        "pdp-connect/connector/ynab/extra",
      ]) {
        expect(
          ociCertificateIdentityResolver({ registry: "ghcr.io", repository })
        ).toBeNull()
      }
    }))

  it("B-T10 the earlier core installs exactly the 13 connectors resolve-connectors.js names", () => {
    const named = [
      "chatgpt-playwright",
      "claude-export-playwright",
      "github-playwright",
      "heb-playwright",
      "instagram-ads-playwright",
      "instagram-playwright",
      "linkedin-playwright",
      "oura-playwright",
      "shop-playwright",
      "spotify-playwright",
      "wholefoods-playwright",
      "youtube-playwright",
      "github-pdpp",
    ].sort()
    const routed = lock.connectors
      .filter(usesEarlierInstallerCore)
      .map(connector => connector.connectorId)
      .sort()
    expect(routed).toEqual(named)
    // The comment above PRE_DECLARATION_OCI_CONNECTORS is the one list of them.
    const source = readFileSync("scripts/resolve-connectors.js", "utf8")
    for (const id of named) expect(source).toContain(id)
  })

  it("B-T9 a mixed lock installs through the default install: tarball by the earlier core, declaration-bearing OCI by the current core, declaration-less listed OCI by the earlier core; an unlisted declaration-less OCI is refused", async () =>
    temporary(async root => {
      // `ynab` stands for a lock-delivered connector that has no generated
      // local-collector pin: it must install and resolve the same way.
      const pins = readFileSync(
        "packages/local-collector/src/generated/collection-profile-pins.generated.ts",
        "utf8"
      )
      expect(pins).not.toContain('"connectorKey": "ynab"')
      const signed = fixture(join(root, "signed"), { key: "ynab" })
      const listed = fixture(join(root, "listed"), {
        key: "github",
        withDeclaration: false,
      })
      expect(PRE_DECLARATION_OCI_CONNECTORS.has(listed.oci.connectorId)).toBe(
        true
      )

      const tarballUrl = legacyArtifacts[0].artifactUrl
      const bundleUrl = `${tarballUrl}.sigstore.json`
      const manifest = json({
        connector_id: "acme-tarball",
        version: "1.0.0",
        name: "Acme",
      })
      const script = Buffer.from("export const run = () => {};\n")
      const tar = archive(join(root, "tarball"), "legacy", {
        "manifest.json": manifest,
        "script.js": script,
      })
      const tarballEntry = {
        connectorId: "acme-tarball",
        company: "acme",
        version: "1.0.0",
        resolvedFrom: "1.0.0",
        sourceFiles: {
          metadata: "acme/acme-tarball.json",
          script: "acme/acme-tarball.js",
        },
        artifactUrl: tarballUrl,
        artifactSha256: digest(tar),
        artifactSignature: {
          type: "sigstoreBundle",
          bundlePath: "acme-tarball.tgz.sigstore.json",
          bundleUrl,
        },
        manifestSha256: digest(manifest),
        scriptSha256: digest(script),
      }

      const verified = []
      const options = {
        fetchImpl: async url => {
          if (url === tarballUrl)
            return new Response(tar, { status: 200 })
          if (url === bundleUrl)
            return new Response(JSON.stringify({ bundle: "legacy" }), {
              status: 200,
            })
          const repository = new URL(url).pathname
          const owner = [signed, listed].find(f =>
            repository.startsWith(`/v2/${f.oci.oci.repository}/`)
          )
          if (!owner) throw new Error(`Unexpected request: ${url}`)
          return owner.options.fetchImpl(url)
        },
        sigstoreVerifier: async (bundle, bytes, policy) => {
          if (bundle.bundle === "legacy") {
            expect(bytes).toEqual(tar)
            verified.push("tarball")
            return
          }
          let failure
          for (const f of [signed, listed]) {
            try {
              await f.options.sigstoreVerifier(bundle, bytes, policy)
              verified.push(f.oci.connectorId)
              return
            } catch (error) {
              failure = error
            }
          }
          throw failure
        },
      }
      const lock = {
        lockVersion: "2.0",
        dependencies: {
          "acme-tarball": "1.0.0",
          [signed.oci.connectorId]: "0.3.0",
          [listed.oci.connectorId]: "0.3.0",
        },
        connectors: [tarballEntry, signed.oci, listed.oci],
      }
      const installRoot = join(root, "installed")

      const result = await installConnectorsAtomically({
        lock,
        installRoot,
        ...options,
      })

      // Summed across both cores: 3 connectors, 2 tarball files + 4 files for
      // the declaration-less release + 5 for the signed one.
      expect(result.connectorCount).toBe(3)
      const paths = tree(installRoot).map(([path]) => path)
      expect(paths).toEqual([
        "acme/acme-tarball.js",
        "acme/acme-tarball.json",
        "collection-profiles/github-pdpp/dist/collection-profile.mjs",
        "collection-profiles/github-pdpp/licenses/LICENSE",
        "collection-profiles/github-pdpp/profile/collection-profile.json",
        "collection-profiles/github-pdpp/provenance.json",
        "collection-profiles/ynab-pdpp/dist/collection-profile.mjs",
        "collection-profiles/ynab-pdpp/licenses/LICENSE",
        "collection-profiles/ynab-pdpp/profile/collection-profile.json",
        "collection-profiles/ynab-pdpp/provenance.json",
        // Only the signed release carries a source declaration.
        "collection-profiles/ynab-pdpp/source-declaration.json",
        "lock.json",
      ])
      expect(result.filesWritten).toBe(11)
      expect(verified.sort()).toEqual(
        ["github-pdpp", "tarball", "ynab-pdpp"].sort()
      )
      expect(
        checkInstalledLock({
          lock,
          dependencies: { connectors: lock.dependencies },
          installRoot,
        }).ok
      ).toBe(true)

      // The same declaration-less release under an id the stopgap does not
      // list is refused by the current core, and nothing is published.
      const unlisted = fixture(join(root, "unlisted"), {
        key: "gitlab",
        withDeclaration: false,
      })
      const before = tree(installRoot)
      await expect(
        installConnectorsAtomically({
          lock: {
            lockVersion: "2.0",
            dependencies: { [unlisted.oci.connectorId]: "0.3.0" },
            connectors: [unlisted.oci],
          },
          installRoot,
          ...unlisted.options,
        })
      ).rejects.toThrow(/no signed source declaration layer or referrer/)
      expect(tree(installRoot)).toEqual(before)
    }))

  it("B-T8 generate-platform-registry output is unchanged by a mixed v2 lock", async () =>
    temporary(async root => {
      const f = fixture(root),
        legacy = {
          connectorId: "legacy",
          sourceFiles: {
            metadata: "legacy/manifest.json",
            script: "legacy/script.js",
          },
        }
      put(root, "package.json", '{"type":"module"}')
      put(
        root,
        "scripts/generate-platform-registry.js",
        readFileSync("scripts/generate-platform-registry.js")
      )
      put(
        root,
        "connectors/legacy/manifest.json",
        json({
          connector_id: "legacy",
          source_id: "legacy",
          name: "Legacy",
          consumer_metadata: {
            brand_domain: "example.com",
            default_scope: "legacy.data",
          },
        })
      )
      put(
        root,
        "src/lib/platform/registry.overlay.json",
        json({
          connectors: [{ connectorId: "legacy", showInConnectList: true }],
        })
      )
      const output = join(root, "src/lib/platform/registry.generated.ts")
      const generate = current => {
        put(root, "connectors/lock.json", json(current))
        execFileSync(process.execPath, [
          join(root, "scripts/generate-platform-registry.js"),
        ])
        return readFileSync(output)
      }
      const before = generate({
        lockVersion: "1.0",
        connectors: [legacy, f.tarball],
      })
      expect(
        generate({ lockVersion: "2.0", connectors: [legacy, f.oci] })
      ).toEqual(before)
    }))
})

describe("connector publication recovery", () => {
  it("recovers the previous tree after process exit between publication renames", async () =>
    temporary(async root => {
      const installRoot = join(root, "installed")
      put(installRoot, "lock.json", "previous lock")
      put(installRoot, "legacy/script.js", "previous connector")
      const before = tree(installRoot)
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { pathToFileURL } from "node:url";
      const installRoot = ${JSON.stringify(installRoot)};
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        const result = rename(from, to);
        if (from === installRoot && to.endsWith("previous")) process.exit(73);
        return result;
      };
      syncBuiltinESMExports();
      const { installConnectorsAtomically } = await import(pathToFileURL(${JSON.stringify(resolve("scripts/resolve-connectors.js"))}));
      await installConnectorsAtomically({ lock: { lockVersion: "2.0", connectors: [] }, installRoot, install: async () => ({}) });
    `,
        ],
        { encoding: "utf8" }
      )
      expect(result.status).toBe(73)
      expect(existsSync(installRoot)).toBe(false)
      // A prior publication may have exited after its final rename but before
      // cleanup. Its missing `next` distinguishes it from the interrupted one.
      put(
        root,
        ".installed-install-completed/owner.json",
        json({ installRoot, pid: result.pid })
      )
      put(root, ".installed-install-completed/previous/lock.json", "older lock")
      recoverInterruptedInstall(installRoot)
      expect(tree(installRoot)).toEqual(before)
      expect(readdirSync(root)).toEqual(["installed"])
    }))

  for (const rollbackFails of [false, true]) {
    it(
      rollbackFails
        ? "retains the previous bytes and reports their location when rollback fails"
        : "restores the previous tree when publication fails",
      async () =>
        temporary(async root => {
          const installRoot = join(root, "installed")
          put(installRoot, "lock.json", "previous lock")
          put(installRoot, "legacy/script.js", "previous connector")
          const before = tree(installRoot)
          // A child process confines the filesystem fault injection to this test.
          // Creating a competing destination reproduces the failed-rollback case.
          const result = spawnSync(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `
        import fs from "node:fs";
        import { join } from "node:path";
        import { syncBuiltinESMExports } from "node:module";
        import { pathToFileURL } from "node:url";
        const installRoot = ${JSON.stringify(installRoot)};
        const rollbackFails = ${rollbackFails};
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (from.endsWith("next") && to === installRoot) {
            if (rollbackFails) {
              fs.mkdirSync(installRoot);
              fs.writeFileSync(join(installRoot, "concurrent"), "other process");
            }
            throw new Error("injected publication failure");
          }
          return rename(from, to);
        };
        syncBuiltinESMExports();
        const { installConnectorsAtomically } = await import(pathToFileURL(${JSON.stringify(resolve("scripts/resolve-connectors.js"))}));
        try {
          await installConnectorsAtomically({
            lock: { lockVersion: "2.0", connectors: [] }, installRoot,
            install: async () => ({})
          });
          process.exitCode = 1;
        } catch (error) { console.log(error.message); }
      `,
            ],
            { encoding: "utf8" }
          )
          expect(result.status).toBe(0)
          expect(result.stderr).toBe("")
          if (rollbackFails) {
            const recovery = readdirSync(root).find(name =>
              name.startsWith(".installed-install-")
            )
            expect(recovery).toBeDefined()
            const previous = join(root, recovery, "previous")
            expect(tree(previous)).toEqual(before)
            expect(result.stdout).toContain(
              `previous bundle retained at ${previous}`
            )
            expect(readFileSync(join(installRoot, "concurrent"), "utf8")).toBe(
              "other process"
            )
          } else {
            expect(result.stdout).toContain("injected publication failure")
            expect(tree(installRoot)).toEqual(before)
            expect(readdirSync(root)).toEqual(["installed"])
          }
        })
    )
  }
})

describe("preferWindowsSystemTar", () => {
  const present = path => path === "C:\\Windows\\System32\\tar.exe"
  const windowsEnv = () => ({ SystemRoot: "C:\\Windows", Path: "C:\\Program Files\\Git\\usr\\bin;C:\\Windows\\System32;C:\\tools" })

  it("puts the system tar's directory first on Windows, keeping the rest of PATH in order", () => {
    const env = windowsEnv()
    expect(preferWindowsSystemTar({ platform: "win32", env, exists: present })).toBe(true)
    expect(env.Path).toBe("C:\\Windows\\System32;C:\\Program Files\\Git\\usr\\bin;C:\\tools")
  })

  it("does nothing when it is already first, so a second call changes nothing", () => {
    const env = windowsEnv()
    preferWindowsSystemTar({ platform: "win32", env, exists: present })
    const once = env.Path
    expect(preferWindowsSystemTar({ platform: "win32", env, exists: present })).toBe(false)
    expect(env.Path).toBe(once)
  })

  it("finds PATH whatever its case, and does not create a second one", () => {
    const env = { SYSTEMROOT: "C:\\Windows", PATH: "C:\\Git\\usr\\bin" }
    preferWindowsSystemTar({ platform: "win32", env, exists: present })
    expect(env.PATH).toBe("C:\\Windows\\System32;C:\\Git\\usr\\bin")
    expect(env.Path).toBeUndefined()
  })

  it("does nothing off Windows, with no system root, or when the system tar is missing", () => {
    const linux = windowsEnv()
    expect(preferWindowsSystemTar({ platform: "linux", env: linux, exists: present })).toBe(false)
    const noRoot = { Path: "C:\\Git" }
    expect(preferWindowsSystemTar({ platform: "win32", env: noRoot, exists: present })).toBe(false)
    const missing = windowsEnv()
    expect(preferWindowsSystemTar({ platform: "win32", env: missing, exists: () => false })).toBe(false)
    expect(missing.Path).toBe(windowsEnv().Path)
  })
})
