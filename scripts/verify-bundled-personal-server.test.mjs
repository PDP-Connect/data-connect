// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  existsSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { PassThrough } from "node:stream"
import { describe, expect, it } from "vitest"
import { MACOS_NODE_HELPER } from "./package-macos-node-helper.mjs"
import {
  assertBinaryArchitecture,
  assertMacNodeHelperInfo,
  assertMacFrameworkLayout,
  assertPackagedBrowser,
  assertPackagedNode,
  assertPackagedReferenceStacks,
  assertPackagedRuntime,
  attachDmg,
  cleanupDmgMount,
  collectRelevantWindowsInstallerEntries,
  detachDmg,
  listDebEntries,
  listUnpackedWindowsEntries,
  parseArgs,
  readMacBundleExecutable,
  selectMacAppExecutables,
} from "./verify-bundled-personal-server.mjs"
import {
  writeConnectorPackageModules,
  writeConsoleServerBundle,
} from "./staged-console-bundle.fixture.mjs"

const runtimeEntries = [
  "usr/bin/pdpp-node",
  "usr/lib/DataConnect/connectors/lock.json",
  "usr/lib/DataConnect/connectors/collection-profiles/github-pdpp/profile/collection-profile.json",
  "usr/lib/DataConnect/connectors/collection-profiles/github-pdpp/dist/collection-profile.mjs",
  "usr/lib/DataConnect/connectors/collection-profiles/github-pdpp/provenance.json",
  "usr/lib/DataConnect/connectors/collection-profiles/chatgpt-pdpp/profile/collection-profile.json",
  "usr/lib/DataConnect/connectors/collection-profiles/chatgpt-pdpp/dist/collection-profile.mjs",
  "usr/lib/DataConnect/connectors/collection-profiles/chatgpt-pdpp/provenance.json",
  "usr/lib/DataConnect/licenses/pdpp-node-LICENSE",
  "usr/lib/DataConnect/personal-server/dist/personal-server",
  "usr/lib/DataConnect/personal-server/dist/node_modules/better-sqlite3/build/Release/better_sqlite3.node",
  "usr/lib/DataConnect/playwright-runner/dist/playwright-runner",
  "usr/lib/DataConnect/pdpp-runtime/connector-loader.mjs",
  "usr/lib/DataConnect/pdpp-runtime/connector-loader-bootstrap.mjs",
  "usr/lib/DataConnect/pdpp-runtime/node_modules/p-queue/package.json",
  "usr/lib/DataConnect/pdpp-runtime/node_modules/p-queue/dist/index.js",
  "usr/lib/DataConnect/pdpp-runtime/node_modules/patchright/package.json",
  "usr/lib/DataConnect/pdpp-runtime/node_modules/patchright/index.mjs",
]

const windowsRuntimeEntries = runtimeEntries
  .filter(entry => entry !== "usr/bin/pdpp-node")
  .map(entry =>
    entry
      .replace("usr/lib/DataConnect/", "")
      .replace(
        "personal-server/dist/personal-server",
        "personal-server/dist/personal-server.exe"
      )
      .replace(
        "playwright-runner/dist/playwright-runner",
        "playwright-runner/dist/playwright-runner.exe"
      )
  )

const macRuntimeEntries = windowsRuntimeEntries.map(entry =>
  `Contents/Resources/${entry}`
    .replace("personal-server.exe", "personal-server")
    .replace("playwright-runner.exe", "playwright-runner")
)

const linuxBrowserEntry =
  "usr/lib/DataConnect/playwright-runner/dist/browsers/chromium-1228/chrome-linux64/chrome"

function hashFile(contents, prefixed = true) {
  const digest = createHash("sha256").update(contents).digest("hex")
  return prefixed ? `sha256:${digest}` : digest
}

function listFiles(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
}

// A packaged console stack: launcher, server bundle, staged connector
// package, and a manifest.json hashing all of them, as ensure-console-stack.js
// writes it.
function writePackagedConsoleStack(consoleRoot, bundleOptions) {
  const runtimeDirectory = join(consoleRoot, "apps", "console")
  mkdirSync(runtimeDirectory, { recursive: true })
  writeFileSync(join(consoleRoot, "launch.mjs"), "#!/usr/bin/env node\n")
  writeFileSync(join(runtimeDirectory, "server.js"), "operator console")
  writeConsoleServerBundle(runtimeDirectory, bundleOptions)
  writeConnectorPackageModules(
    join(runtimeDirectory, "node_modules", "@pdpp", "polyfill-connectors")
  )
  const hashes = Object.fromEntries(
    listFiles(consoleRoot)
      .map(path => [
        relative(consoleRoot, path).split("\\").join("/"),
        hashFile(readFileSync(path)),
      ])
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  )
  writeFileSync(
    join(consoleRoot, "manifest.json"),
    JSON.stringify({ server: "apps/console/server.js", hashes })
  )
}

describe("bundled personal-server verifier", () => {
  it("hashes a nested manifest.json that the stager recorded; only the root manifest is excluded", () => {
    const root = mkdtempSync(join(tmpdir(), "bundled-reference-stacks-"))
    try {
      const riRoot = join(root, "usr", "lib", "DataConnect", "reference-stack", "ri")
      const consoleRoot = join(root, "usr", "lib", "DataConnect", "reference-stack", "console")
      mkdirSync(join(riRoot, "node_modules", "pkg", "adapters"), { recursive: true })
      mkdirSync(consoleRoot, { recursive: true })
      const launch = "#!/usr/bin/env node\n"
      const nested = '{"adapters":[]}'
      writeFileSync(join(riRoot, "launch.mjs"), launch)
      writeFileSync(join(riRoot, "node_modules", "pkg", "adapters", "manifest.json"), nested)
      writeFileSync(
        join(riRoot, "manifest.json"),
        JSON.stringify({
          files: [
            { path: "launch.mjs", sha256: hashFile(launch, false), size: Buffer.byteLength(launch) },
            {
              path: "node_modules/pkg/adapters/manifest.json",
              sha256: hashFile(nested, false),
              size: Buffer.byteLength(nested),
            },
          ],
        })
      )
      writePackagedConsoleStack(consoleRoot)
      expect(() => assertPackagedReferenceStacks(root, "DataConnect.deb")).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("requires both packaged reference stacks and verifies their manifests", () => {
    const root = mkdtempSync(join(tmpdir(), "bundled-reference-stacks-"))
    try {
      const riRoot = join(
        root,
        "usr",
        "lib",
        "DataConnect",
        "reference-stack",
        "ri"
      )
      const consoleRoot = join(
        root,
        "usr",
        "lib",
        "DataConnect",
        "reference-stack",
        "console"
      )
      mkdirSync(riRoot, { recursive: true })
      mkdirSync(consoleRoot, { recursive: true })

      const riLaunch = "#!/usr/bin/env node\n"
      const riPayload = "reference implementation"
      writeFileSync(join(riRoot, "launch.mjs"), riLaunch)
      writeFileSync(join(riRoot, "payload.txt"), riPayload)
      writeFileSync(
        join(riRoot, "manifest.json"),
        JSON.stringify({
          files: [
            {
              path: "launch.mjs",
              sha256: hashFile(riLaunch, false),
              size: Buffer.byteLength(riLaunch),
            },
            {
              path: "payload.txt",
              sha256: hashFile(riPayload, false),
              size: Buffer.byteLength(riPayload),
            },
          ],
        })
      )

      writePackagedConsoleStack(consoleRoot)

      expect(() =>
        assertPackagedReferenceStacks(root, "DataConnect.deb")
      ).not.toThrow()

      writeFileSync(join(riRoot, "payload.txt"), "tampered")
      expect(() =>
        assertPackagedReferenceStacks(root, "DataConnect.deb")
      ).toThrow("reference-stack/ri manifest hashes do not match")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("rejects a packaged console that resolves the connector package only from the build checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "bundled-reference-stacks-"))
    try {
      const stacksRoot = join(
        root,
        "usr",
        "lib",
        "DataConnect",
        "reference-stack"
      )
      const riRoot = join(stacksRoot, "ri")
      mkdirSync(riRoot, { recursive: true })
      writeFileSync(
        join(riRoot, "manifest.json"),
        JSON.stringify({ files: [] })
      )
      // The build checkout still has the package; the shipped bundle points
      // its createRequire there instead of at the staged copy.
      const buildCheckout = join(root, "build-checkout")
      writeConnectorPackageModules(
        join(buildCheckout, "node_modules", "@pdpp", "polyfill-connectors")
      )
      writePackagedConsoleStack(join(stacksRoot, "console"), {
        resolveFrom: join(
          buildCheckout,
          "reference-implementation/server/polyfill-connectors-runtime.ts"
        ),
      })

      expect(() =>
        assertPackagedReferenceStacks(root, "DataConnect.deb")
      ).toThrow(
        "DataConnect.deb reference-stack/console cannot load @pdpp/polyfill-connectors"
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("accepts an artifact with the helper and native dependency", () => {
    expect(() =>
      assertPackagedRuntime(runtimeEntries, "DataConnect.deb")
    ).not.toThrow()
  })

  it("rejects an artifact missing the native dependency", () => {
    expect(() =>
      assertPackagedRuntime(
        runtimeEntries.filter(entry => !entry.includes("better_sqlite3.node")),
        "DataConnect.exe"
      )
    ).toThrow("better-sqlite3")
  })

  it("accepts either better-sqlite3 addon layout", () => {
    // 12.x builds `build/Release/better_sqlite3.node`; 13.x ships
    // `prebuilds/<platform>-<arch>.node` and builds no `build/Release` at all.
    // Either is an addon the sidecar can open a database with, so requiring one
    // release's filename fails a correct bundle built from the other.
    // `runtimeEntries` already carries the 12.x shape.
    expect(() =>
      assertPackagedRuntime(runtimeEntries, "DataConnect.deb")
    ).not.toThrow()

    const napiEntries = runtimeEntries.map(entry =>
      entry.includes("better_sqlite3.node")
        ? "usr/lib/DataConnect/personal-server/dist/node_modules/better-sqlite3/prebuilds/linux-x64.node"
        : entry
    )
    expect(() =>
      assertPackagedRuntime(napiEntries, "DataConnect.deb")
    ).not.toThrow()
  })

  it("rejects an artifact carrying neither better-sqlite3 addon layout", () => {
    // Still all-or-nothing: an addon in one of its two real shapes, not an
    // addon optionally.
    expect(() =>
      assertPackagedRuntime(
        runtimeEntries.filter(entry => !entry.includes("better-sqlite3")),
        "DataConnect.deb"
      )
    ).toThrow("better-sqlite3")
  })

  it("rejects an addon path that is neither shape", () => {
    const strayEntries = runtimeEntries.map(entry =>
      entry.includes("better_sqlite3.node")
        ? "usr/lib/DataConnect/personal-server/dist/node_modules/better-sqlite3/build/Debug/better_sqlite3.node"
        : entry
    )
    expect(() =>
      assertPackagedRuntime(strayEntries, "DataConnect.deb")
    ).toThrow("better-sqlite3")
  })

  it("rejects an artifact missing a PDPP runtime dependency", () => {
    expect(() =>
      assertPackagedRuntime(
        runtimeEntries.filter(entry => !entry.includes("p-queue/package.json")),
        "DataConnect.deb"
      )
    ).toThrow("p-queue")
  })

  it("rejects an artifact missing a bundled PDPP connector", () => {
    expect(() =>
      assertPackagedRuntime(
        runtimeEntries.filter(entry => !entry.includes("chatgpt-pdpp")),
        "DataConnect.deb"
      )
    ).toThrow("chatgpt-pdpp")
  })

  it("requires packaged runtime paths on exact segment boundaries", () => {
    expect(() =>
      assertPackagedRuntime(
        runtimeEntries.map(entry =>
          entry.endsWith("connectors/lock.json")
            ? entry.replace("connectors/lock.json", "not-connectors/lock.json")
            : entry
        ),
        "DataConnect.deb"
      )
    ).toThrow("connectors/lock.json")
  })

  it("rejects a complete runtime tree under an unrecognized root", () => {
    for (const wrongRoot of ["attacker", "resources-not-really"]) {
      expect(() =>
        assertPackagedRuntime(
          windowsRuntimeEntries.map(entry => `${wrongRoot}/${entry}`),
          "DataConnect.exe"
        )
      ).toThrow("connectors/lock.json")
    }
  })

  it("accepts only the macOS app resource root", () => {
    expect(() =>
      assertPackagedRuntime(macRuntimeEntries, "DataConnect.app")
    ).not.toThrow()
    expect(() =>
      assertPackagedRuntime(
        macRuntimeEntries.map(entry => `attacker/${entry}`),
        "DataConnect.dmg"
      )
    ).toThrow("connectors/lock.json")
  })

  it("requires the platform-native Node sidecar path", () => {
    expect(() =>
      assertPackagedNode(runtimeEntries, "DataConnect.deb", "linux")
    ).not.toThrow()
    expect(() =>
      assertPackagedNode(["pdpp-node.exe"], "DataConnect.exe", "windows")
    ).not.toThrow()
    expect(() =>
      assertPackagedNode([MACOS_NODE_HELPER], "DataConnect.dmg", "macos")
    ).not.toThrow()
    expect(() =>
      assertPackagedNode(runtimeEntries, "DataConnect.exe", "windows")
    ).toThrow("packaged Node.js sidecar")
    expect(() =>
      assertPackagedNode(
        ["attacker/usr/bin/pdpp-node"],
        "DataConnect.deb",
        "linux"
      )
    ).toThrow("packaged Node.js sidecar")
  })

  it("requires Tauri's exact root-installed Windows x64 Node sidecar", () => {
    const tauriNsisListing = [
      "2026-07-31 23:39:00 ....A 124835376 50000000 pdpp-node.exe",
    ]
    expect(() =>
      assertPackagedNode(tauriNsisListing, "DataConnect.exe", "windows")
    ).not.toThrow()

    for (const wrongEntry of [
      "resources/pdpp-node.exe",
      "pdpp-node-x86_64-pc-windows-msvc.exe",
      "not-pdpp-node.exe",
      "pdpp-node-arm64.exe",
    ]) {
      expect(() =>
        assertPackagedNode([wrongEntry], "DataConnect.exe", "windows")
      ).toThrow("packaged Node.js sidecar")
    }
  })

  it("requires a real packaged browser executable", () => {
    expect(() =>
      assertPackagedBrowser(
        [...runtimeEntries, linuxBrowserEntry],
        "DataConnect.deb",
        "linux"
      )
    ).not.toThrow()
    expect(() =>
      assertPackagedBrowser(runtimeEntries, "DataConnect.deb", "linux")
    ).toThrow("packaged Chromium executable")
    expect(() =>
      assertPackagedBrowser(
        [`attacker/${linuxBrowserEntry}`],
        "DataConnect.deb",
        "linux"
      )
    ).toThrow("packaged Chromium executable")
  })

  it("rejects a helper built for the other macOS architecture", () => {
    expect(() =>
      assertBinaryArchitecture(
        "Mach-O 64-bit executable x86_64",
        "arm64",
        "personal-server"
      )
    ).toThrow("expected arm64")
    expect(() =>
      assertBinaryArchitecture(
        "Mach-O 64-bit executable arm64",
        "x86_64",
        "playwright-runner"
      )
    ).toThrow("expected x86_64")
  })

  it("uses CFBundleExecutable when the macOS app contains its Node sidecar", () => {
    const invocation = []
    expect(
      readMacBundleExecutable(
        "DataConnect.app/Contents/Info.plist",
        (command, args) => {
          invocation.push(command, args)
          return "DataConnect\n"
        }
      )
    ).toBe("DataConnect")
    expect(invocation).toEqual([
      "plutil",
      [
        "-extract",
        "CFBundleExecutable",
        "raw",
        "-o",
        "-",
        "DataConnect.app/Contents/Info.plist",
      ],
    ])
    expect(() =>
      readMacBundleExecutable("DataConnect.app/Contents/Info.plist", () => "\n")
    ).toThrow("empty CFBundleExecutable")
    expect(
      selectMacAppExecutables(
        ["DataConnect", MACOS_NODE_HELPER],
        "DataConnect",
        "DataConnect.app"
      )
    ).toEqual({
      appExecutable: "DataConnect",
      nodeSidecar: MACOS_NODE_HELPER,
    })
  })

  it("rejects a missing or ambiguous CFBundleExecutable file", () => {
    expect(() =>
      selectMacAppExecutables(["pdpp-node"], "DataConnect", "DataConnect.app")
    ).toThrow("must identify exactly one app executable")
    expect(() =>
      selectMacAppExecutables(
        ["DataConnect", "DataConnect", MACOS_NODE_HELPER],
        "DataConnect",
        "DataConnect.app"
      )
    ).toThrow("must identify exactly one app executable")
  })

  it("requires a distinct Node helper inside its own macOS bundle", () => {
    expect(() =>
      selectMacAppExecutables(["DataConnect"], "DataConnect", "DataConnect.app")
    ).toThrow("exactly one background Node helper")
    expect(() =>
      selectMacAppExecutables(
        ["pdpp-node", MACOS_NODE_HELPER],
        "pdpp-node",
        "DataConnect.app"
      )
    ).toThrow("must be distinct from pdpp-node")
    expect(() =>
      assertBinaryArchitecture(
        "Mach-O 64-bit executable arm64",
        "arm64",
        "pdpp-node"
      )
    ).not.toThrow()
  })

  it("rejects the old foreground Node path and invalid helper identities", () => {
    expect(() =>
      assertPackagedNode(
        ["Contents/MacOS/pdpp-node"],
        "DataConnect.dmg",
        "macos"
      )
    ).toThrow("packaged Node.js sidecar")
    const info = {
      CFBundleExecutable: "DataConnect",
      CFBundleIdentifier: "dev.dataconnect.node",
      CFBundleName: "DataConnect",
      CFBundleDisplayName: "DataConnect",
      CFBundlePackageType: "APPL",
      LSBackgroundOnly: true,
    }
    expect(() => assertMacNodeHelperInfo(info, "DataConnect.app")).not.toThrow()
    for (const [key, value] of [
      ["LSBackgroundOnly", false],
      ["LSBackgroundOnly", "true"],
      ["CFBundleIdentifier", "dev.dataconnect"],
      ["CFBundleExecutable", "pdpp-node"],
    ]) {
      expect(() =>
        assertMacNodeHelperInfo({ ...info, [key]: value }, "DataConnect.app")
      ).toThrow(key)
    }
  })

  it("enables strict signature checks only when explicitly requested", () => {
    const commonArgs = [
      "--platform",
      "macos",
      "--expected-arch",
      "arm64",
      "--bundle-root",
      "bundle",
    ]
    expect(parseArgs(commonArgs).verifyCodeSignature).toBe(false)
    expect(
      parseArgs([...commonArgs, "--verify-code-signature"]).verifyCodeSignature
    ).toBe(true)
    expect(
      parseArgs([...commonArgs, "--verify-reference-stacks"])
        .verifyReferenceStacks
    ).toBe(true)
  })

  it("accepts --skip-dmg only for macOS and --skip-deb only for Linux", () => {
    const mac = [
      "--platform",
      "macos",
      "--expected-arch",
      "arm64",
      "--bundle-root",
      "bundle",
    ]
    const linux = ["--platform", "linux", "--bundle-root", "bundle"]
    expect(parseArgs(mac).skipDmg).toBe(false)
    expect(parseArgs([...mac, "--skip-dmg"]).skipDmg).toBe(true)
    expect(parseArgs(linux).skipDeb).toBe(false)
    expect(parseArgs([...linux, "--skip-deb"]).skipDeb).toBe(true)
    expect(() => parseArgs([...linux, "--skip-dmg"])).toThrow("--skip-dmg")
    expect(() => parseArgs([...mac, "--skip-deb"])).toThrow("--skip-deb")
  })

  it("accepts --skip-installer only for Windows", () => {
    const windows = ["--platform", "windows", "--bundle-root", "bundle"]
    expect(parseArgs(windows).skipInstaller).toBe(false)
    const unpacked = [...windows, "--skip-installer", "--unpacked-root", "t"]
    expect(parseArgs(unpacked).unpackedRoot).toBe("t")
    expect(() => parseArgs([...windows, "--skip-installer"])).toThrow(
      "--unpacked-root"
    )
    const linux = ["--platform", "linux", "--bundle-root", "bundle"]
    expect(() => parseArgs([...linux, "--skip-installer", "--unpacked-root", "t"])).toThrow(
      "--skip-installer"
    )
  })

  it("checks an unpacked Windows app in its resource folders only", () => {
    const releaseDir = mkdtempSync(join(tmpdir(), "unpacked-windows-"))
    try {
      const write = path => {
        mkdirSync(dirname(join(releaseDir, path)), { recursive: true })
        writeFileSync(join(releaseDir, path), "")
      }
      for (const entry of windowsRuntimeEntries) write(entry)
      write("pdpp-node.exe")
      write("playwright-runner/dist/browsers/chromium-1200/chrome-win/chrome.exe")
      write("deps/noise.rlib")
      write("build/crate/out/personal-server/dist/personal-server.exe")
      const roots = [
        "connectors",
        "personal-server",
        "playwright-runner",
        "pdpp-runtime",
        "licenses",
      ]
      const entries = listUnpackedWindowsEntries(releaseDir, roots)
      expect(entries.filter(entry => /^(deps|build)\//.test(entry))).toEqual([])
      assertPackagedRuntime(entries, "DataConnect.exe")
      assertPackagedNode(entries, "DataConnect.exe", "windows")
      assertPackagedBrowser(entries, "DataConnect.exe", "windows")
      const cli = args =>
        spawnSync(
          process.execPath,
          [
            "scripts/verify-bundled-personal-server.mjs",
            "--platform",
            "windows",
            "--bundle-root",
            join(releaseDir, "bundle"),
            "--skip-installer",
            ...args,
          ],
          { encoding: "utf8" }
        )
      expect(cli(["--unpacked-root", releaseDir]).status).toBe(0)
      expect(cli(["--unpacked-root", join(releaseDir, "deps")]).stderr).toMatch(
        /missing packaged runtime files/
      )
      const withoutNode = entries.filter(entry => entry !== "pdpp-node.exe")
      expect(() =>
        assertPackagedNode(withoutNode, "DataConnect.exe", "windows")
      ).toThrow("Node.js sidecar")
    } finally {
      rmSync(releaseDir, { recursive: true, force: true })
    }
  })

  it("streams a large Windows installer listing and retains only required entries", async () => {
    const entries = await collectRelevantWindowsInstallerEntries(
      process.execPath,
      [
        "-e",
        `
          const noise = "x".repeat(200)
          for (let index = 0; index < 10_000; index += 1) {
            console.log(\`2026-07-31 ..... \${noise}-\${index}\`)
          }
          for (const entry of ${JSON.stringify([
            ...windowsRuntimeEntries,
            "resources/pdpp-node.exe",
            "pdpp-node.exe",
            "playwright-runner/dist/browsers/chromium-1228/chrome-win64/chrome.exe",
          ])}) {
            console.log(\`2026-07-31 ..... \${entry.replaceAll("/", "\\\\")}\`)
          }
        `,
      ]
    )

    expect(entries).toHaveLength(19)
    expect(() =>
      assertPackagedRuntime(entries, "DataConnect.exe")
    ).not.toThrow()
    expect(() =>
      assertPackagedNode(entries, "DataConnect.exe", "windows")
    ).not.toThrow()
    expect(() =>
      assertPackagedBrowser(entries, "DataConnect.exe", "windows")
    ).not.toThrow()
  })

  it("reports a streamed Windows listing command failure", async () => {
    await expect(
      collectRelevantWindowsInstallerEntries(process.execPath, [
        "-e",
        'process.stderr.write("7z failure sentinel"); process.exit(7)',
      ])
    ).rejects.toThrow("7z failure sentinel")
  })

  it("waits for a delayed final listing line after the child exit event", async () => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    const entriesPromise = collectRelevantWindowsInstallerEntries(
      "7z",
      ["l", "fixture.exe"],
      () => child
    )

    child.stdout.write(`${windowsRuntimeEntries.join("\n")}\n`)
    child.stderr.end()
    child.emit("close", 0)
    setImmediate(() => {
      child.stdout.end(
        "pdpp-node.exe\nplaywright-runner/dist/browsers/chromium-1228/chrome-win64/chrome.exe"
      )
    })

    const entries = await entriesPromise
    expect(entries).toHaveLength(19)
    expect(() =>
      assertPackagedNode(entries, "DataConnect.exe", "windows")
    ).not.toThrow()
    expect(() =>
      assertPackagedBrowser(entries, "DataConnect.exe", "windows")
    ).not.toThrow()
  })

  const hasDpkgDeb = spawnSync("dpkg-deb", ["--version"]).status === 0
  it.runIf(hasDpkgDeb)(
    "lists a package with a large payload without buffering its archive",
    () => {
      const temporaryRoot = mkdtempSync(join(tmpdir(), "verify-deb-"))
      try {
        const packageRoot = join(temporaryRoot, "package")
        const resources = join(packageRoot, "usr", "lib", "DataConnect")
        mkdirSync(join(packageRoot, "DEBIAN"), { recursive: true })
        writeFileSync(
          join(packageRoot, "DEBIAN", "control"),
          "Package: data-connect-verifier-test\nVersion: 1.0.0\nArchitecture: all\nMaintainer: test@example.com\nDescription: verifier regression fixture\n"
        )
        for (const entry of runtimeEntries) {
          const file = join(packageRoot, entry)
          mkdirSync(dirname(file), { recursive: true })
          writeFileSync(file, "fixture")
        }
        const browser = join(packageRoot, linuxBrowserEntry)
        mkdirSync(dirname(browser), { recursive: true })
        writeFileSync(browser, "fixture")
        const largePayload = join(resources, "realistic-large-payload.bin")
        writeFileSync(largePayload, "")
        truncateSync(largePayload, 160 * 1024 * 1024)

        const artifact = join(temporaryRoot, "fixture.deb")
        execFileSync("dpkg-deb", ["--build", packageRoot, artifact])
        expect(() =>
          assertPackagedRuntime(listDebEntries(artifact), "fixture.deb")
        ).not.toThrow()
      } finally {
        rmSync(temporaryRoot, { recursive: true, force: true })
      }
    },
    30_000
  )
})

describe("assertMacFrameworkLayout", () => {
  const frameworkName = "Google Chrome for Testing Framework"
  const version = "153.0.8010.12"

  // The layout of the upstream Playwright chrome-mac-arm64 zip for
  // chromium-1243: five relative symlinks around one version directory.
  function writeBrowsers(root, { links = true } = {}) {
    const browsers = join(root, "browsers")
    const framework = join(
      browsers,
      "chromium-1243",
      "chrome-mac-arm64",
      "Google Chrome for Testing.app",
      "Contents",
      "Frameworks",
      `${frameworkName}.framework`
    )
    const versionDirectory = join(framework, "Versions", version)
    for (const directory of ["Resources", "Helpers", "Libraries"]) {
      mkdirSync(join(versionDirectory, directory), { recursive: true })
    }
    writeFileSync(join(versionDirectory, frameworkName), "binary")
    if (links) {
      symlinkSync(version, join(framework, "Versions", "Current"))
      for (const entry of [
        frameworkName,
        "Resources",
        "Helpers",
        "Libraries",
      ]) {
        symlinkSync(`Versions/Current/${entry}`, join(framework, entry))
      }
    }
    return { browsers, framework }
  }

  function withBrowsers(options, check) {
    const root = mkdtempSync(join(tmpdir(), "framework-layout-"))
    try {
      check(writeBrowsers(root, options))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  it("accepts the upstream Chromium framework layout", () => {
    withBrowsers({}, ({ browsers }) => {
      expect(() => assertMacFrameworkLayout(browsers, "app")).not.toThrow()
    })
  })

  it("rejects the v0.7.59 layout: links dropped, binary copied", () => {
    withBrowsers({ links: false }, ({ browsers, framework }) => {
      writeFileSync(join(framework, frameworkName), "binary")
      expect(() => assertMacFrameworkLayout(browsers, "app")).toThrow(
        /is missing Versions\/Current/
      )
    })
  })

  it("rejects a real file at the framework root", () => {
    withBrowsers({}, ({ browsers, framework }) => {
      rmSync(join(framework, frameworkName))
      writeFileSync(join(framework, frameworkName), "binary")
      expect(() => assertMacFrameworkLayout(browsers, "app")).toThrow(
        `${frameworkName} must be a symlink, found a real file`
      )
    })
  })

  it("rejects an absolute link into the build host's cache", () => {
    withBrowsers({}, ({ browsers, framework }) => {
      const current = join(framework, "Versions", "Current")
      rmSync(current)
      symlinkSync(join(framework, "Versions", version), current)
      expect(() => assertMacFrameworkLayout(browsers, "app")).toThrow(
        /Versions\/Current -> .* must stay inside the framework/
      )
    })
  })

  it("rejects a bundle without a Chromium framework", () => {
    const root = mkdtempSync(join(tmpdir(), "framework-layout-"))
    try {
      expect(() => assertMacFrameworkLayout(root, "app")).toThrow(
        "app carries no Chromium framework"
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("hdiutil mount retries", () => {
  const mountRoot = "/mnt/dataconnect-dmg"
  const dmg = "DataConnect.dmg"
  const attachArgs = [
    "attach",
    "-readonly",
    "-nobrowse",
    "-mountpoint",
    mountRoot,
    dmg,
  ]
  const detachArgs = ["detach", mountRoot]
  const forceDetachArgs = ["detach", "-force", mountRoot]

  // Fails the first `failures` calls with `message(attempt)`, worded like the
  // verifier's own `run` errors, then succeeds. Records each call and pause.
  function fakeHdiutil(failures, message) {
    const calls = []
    const pauses = []
    const runCommand = (command, args) => {
      calls.push([command, args])
      if (calls.length > failures) return ""
      throw new Error(
        `${command} ${args.join(" ")} failed: ${message(calls.length)}`
      )
    }
    return { calls, pauses, runCommand, pause: ms => pauses.push(ms) }
  }

  function errorFrom(action) {
    try {
      action()
    } catch (error) {
      return error
    }
    throw new Error("expected the action to throw")
  }

  it("attaches once two transient failures clear", () => {
    const fake = fakeHdiutil(2, attempt => `attach stderr ${attempt}`)

    expect(() =>
      attachDmg(dmg, mountRoot, fake.runCommand, fake.pause)
    ).not.toThrow()
    expect(fake.calls).toEqual([
      ["hdiutil", attachArgs],
      ["hdiutil", attachArgs],
      ["hdiutil", attachArgs],
    ])
  })

  it("names hdiutil and lists every attempt when attach never succeeds", () => {
    const fake = fakeHdiutil(Infinity, attempt => `attach stderr ${attempt}`)

    const error = errorFrom(() =>
      attachDmg(dmg, mountRoot, fake.runCommand, fake.pause)
    )
    expect(error.message).toContain("hdiutil attach")
    for (const attempt of [1, 2, 3]) {
      expect(error.message).toContain(`attach stderr ${attempt}`)
    }
    expect(fake.calls).toHaveLength(3)
    expect(fake.pauses).toHaveLength(2)
    expect(fake.pauses[1]).toBeGreaterThan(fake.pauses[0])
  })

  it("detaches once two Resource busy failures clear", () => {
    const fake = fakeHdiutil(2, () => `couldn't eject "disk9" - Resource busy`)

    expect(() =>
      detachDmg(mountRoot, fake.runCommand, fake.pause, () => true)
    ).not.toThrow()
    expect(fake.calls.map(([, args]) => args)).toEqual([
      detachArgs,
      detachArgs,
      forceDetachArgs,
    ])
  })

  it("stops after a detach error when the mount has already disappeared", () => {
    const fake = fakeHdiutil(Infinity, attempt =>
      attempt === 1 ? "Resource busy" : "No such file or directory"
    )
    const probes = []
    expect(() =>
      detachDmg(mountRoot, fake.runCommand, fake.pause, path => {
        probes.push(path)
        return false
      })
    ).not.toThrow()
    expect(probes).toEqual([mountRoot])
    expect(fake.calls).toEqual([["hdiutil", detachArgs]])
    expect(fake.pauses).toEqual([])
  })

  it("finishes after the second failed detach when the volume then disappears", () => {
    const fake = fakeHdiutil(Infinity, attempt =>
      attempt === 1 ? "Resource busy" : "No such file or directory"
    )
    const probes = [true, false]
    const paths = []
    expect(() =>
      detachDmg(mountRoot, fake.runCommand, fake.pause, path => {
        paths.push(path)
        return probes.shift()
      })
    ).not.toThrow()
    expect(paths).toEqual([mountRoot, mountRoot])
    expect(probes).toEqual([])
    expect(fake.calls).toEqual([["hdiutil", detachArgs], ["hdiutil", detachArgs]])
  })

  it("rejects missing-path diagnostics while the volume is still mounted", () => {
    const fake = fakeHdiutil(Infinity, () => "No such file or directory")
    const paths = []
    expect(() =>
      detachDmg(mountRoot, fake.runCommand, fake.pause, path => {
        paths.push(path)
        return true
      })
    ).toThrow("No such file or directory")
    expect(paths).toEqual([mountRoot, mountRoot, mountRoot])
    expect(fake.calls).toEqual([
      ["hdiutil", detachArgs],
      ["hdiutil", detachArgs],
      ["hdiutil", forceDetachArgs],
    ])
  })

  describe("with the default mount probe", () => {
    it("stops after one detach error when the mount path is gone", () => {
      const parent = mkdtempSync(join(tmpdir(), "dmg-probe-"))
      const gone = join(parent, "volume")
      const fake = fakeHdiutil(Infinity, () => "No such file or directory")
      try {
        expect(() =>
          detachDmg(gone, fake.runCommand, fake.pause)
        ).not.toThrow()
        expect(fake.calls).toEqual([["hdiutil", ["detach", gone]]])
      } finally {
        rmSync(parent, { recursive: true, force: true })
      }
    })

    it("stops after one detach error when only the empty directory remains", () => {
      const leftover = mkdtempSync(join(tmpdir(), "dmg-probe-"))
      const fake = fakeHdiutil(Infinity, () => "Resource busy")
      try {
        expect(() =>
          detachDmg(leftover, fake.runCommand, fake.pause)
        ).not.toThrow()
        expect(fake.calls).toEqual([["hdiutil", ["detach", leftover]]])
      } finally {
        rmSync(leftover, { recursive: true, force: true })
      }
    })

    // /dev is its own filesystem on Linux and macOS, so it stands in for a
    // volume that is still mounted.
    it.skipIf(statSync("/dev").dev === statSync("/").dev)(
      "keeps retrying while the path is still a separate filesystem",
      () => {
        const fake = fakeHdiutil(Infinity, () => "Resource busy")

        expect(() =>
          detachDmg("/dev", fake.runCommand, fake.pause)
        ).toThrow("hdiutil detach")
        expect(fake.calls).toHaveLength(3)
      }
    )
  })

  it("tries detach -force last and lists every attempt if the volume stays busy", () => {
    const fake = fakeHdiutil(Infinity, attempt => `detach stderr ${attempt}`)

    const error = errorFrom(() =>
      detachDmg(mountRoot, fake.runCommand, fake.pause, () => true)
    )
    expect(fake.calls.map(([, args]) => args)).toEqual([
      detachArgs,
      detachArgs,
      forceDetachArgs,
    ])
    for (const attempt of [1, 2, 3]) {
      expect(error.message).toContain(`detach stderr ${attempt}`)
    }
  })
})

describe("DMG mount root cleanup", () => {
  // These tests use the default `remove` (the real rmdirSync) wherever a
  // directory is involved, so they exercise the actual removal semantics.
  function errorFrom(action) {
    try {
      action()
    } catch (error) {
      return error
    }
    throw new Error("expected the action to throw")
  }

  it("treats a mount root that is already gone as cleaned up", () => {
    const parent = mkdtempSync(join(tmpdir(), "dmg-cleanup-"))
    try {
      expect(() =>
        cleanupDmgMount(join(parent, "gone"), null, false)
      ).not.toThrow()
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it("fails on a populated mount root without deleting its contents", () => {
    const populated = mkdtempSync(join(tmpdir(), "dmg-cleanup-"))
    try {
      const payload = join(populated, "payload")
      writeFileSync(payload, "maybe still the mounted image")
      const error = errorFrom(() => cleanupDmgMount(populated, null, false))
      // The non-recursive removal refusing an occupied directory, not some
      // other failure: rmdirSync's own ENOTEMPTY.
      expect(error.code).toBe("ENOTEMPTY")
      expect(existsSync(payload)).toBe(true)
    } finally {
      rmSync(populated, { recursive: true, force: true })
    }
  })

  it("surfaces the verification's error when the removal also fails", () => {
    const populated = mkdtempSync(join(tmpdir(), "dmg-cleanup-"))
    try {
      const payload = join(populated, "payload")
      writeFileSync(payload, "maybe still the mounted image")
      const primaryError = new Error(
        "hdiutil attach failed: mountpoint refused"
      )
      const error = errorFrom(() =>
        cleanupDmgMount(populated, primaryError, false)
      )
      expect(error.message).toBe(primaryError.message)
      expect(error.errors[0]).toBe(primaryError)
      expect(existsSync(payload)).toBe(true)
    } finally {
      rmSync(populated, { recursive: true, force: true })
    }
  })

  it("surfaces the verification's error when detach also fails", () => {
    const primaryError = new Error("verification failed before detach")
    const detachError = new Error("hdiutil detach failed after 3 attempts")
    const removals = []
    const error = errorFrom(() =>
      cleanupDmgMount(
        "/mnt/dataconnect-dmg",
        primaryError,
        true,
        () => {
          throw detachError
        },
        path => removals.push(path)
      )
    )
    expect(error.message).toBe(primaryError.message)
    expect(error.errors[0]).toBe(primaryError)
    expect(error.errors[1]).toBe(detachError)
    // A detach that failed leaves the mount root alone: it might still be
    // the mounted image, so cleanup must not attempt to remove it.
    expect(removals).toEqual([])
  })
})

describe("packaged connector loader startup diagnostics", () => {
  const loader = new URL("../pdpp-runtime/connector-loader.mjs", import.meta.url).href
  const bootstrap = new URL("../pdpp-runtime/connector-loader-bootstrap.mjs", import.meta.url).href
  const checkLoader = (env) =>
    spawnSync(process.execPath, ["--input-type=module", "-e", "await import(process.argv[1])", loader], {
      env,
      encoding: "utf8",
      timeout: 5_000,
    })

  it("identifies the missing configured runtime root", () => {
    const result = checkLoader({})
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("DATACONNECT_PDPP_RUNTIME_ROOT is required")
  })

  it("identifies a staged Patchright package with no ESM entry", () => {
    const root = mkdtempSync(join(tmpdir(), "pdpp-loader-invalid-package-"))
    try {
      const packageDir = join(root, "node_modules", "patchright")
      mkdirSync(packageDir, { recursive: true })
      writeFileSync(join(packageDir, "package.json"), JSON.stringify({
        name: "patchright",
        exports: { "./package.json": "./package.json", ".": { require: "./index.cjs" } },
      }))
      // The package is validated when a connector first imports it, not at
      // startup, so non-browser connectors still start without it.
      const result = spawnSync(
        process.execPath,
        ["--import", bootstrap, "--input-type=module", "-e", 'await import("patchright")'],
        {
          env: { DATACONNECT_PDPP_RUNTIME_ROOT: root },
          encoding: "utf8",
          timeout: 5_000,
        }
      )
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("Packaged patchright must declare an ESM import entry")
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })
})
