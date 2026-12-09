#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, rmdirSync, rmSync } from "node:fs"
import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { assertStagedConsoleConnectors } from "./check-staged-console-connectors.mjs"
import { isMainModule } from "./is-main-module.js"
import { MACOS_NODE_HELPER } from "./package-macos-node-helper.mjs"

const REQUIRED_PATH_FRAGMENTS = [
  "connectors/lock.json",
  "connectors/collection-profiles/github-pdpp/profile/collection-profile.json",
  "connectors/collection-profiles/github-pdpp/dist/collection-profile.mjs",
  "connectors/collection-profiles/github-pdpp/provenance.json",
  "connectors/collection-profiles/chatgpt-pdpp/profile/collection-profile.json",
  "connectors/collection-profiles/chatgpt-pdpp/dist/collection-profile.mjs",
  "connectors/collection-profiles/chatgpt-pdpp/provenance.json",
  "licenses/pdpp-node-license",
  "personal-server/dist/personal-server",
  // The SQLite addon is required through `sqliteAddonAlternatives` rather than
  // named here, because it has two legitimate shapes on disk. See that function.
  "playwright-runner/dist/playwright-runner",
  "pdpp-runtime/connector-loader.mjs",
  "pdpp-runtime/connector-loader-bootstrap.mjs",
  "pdpp-runtime/node_modules/p-queue/package.json",
  "pdpp-runtime/node_modules/p-queue/dist/index.js",
  "pdpp-runtime/node_modules/patchright/package.json",
  "pdpp-runtime/node_modules/patchright/index.mjs",
]

function fail(message) {
  throw new Error(message)
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    ...options,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    fail(
      `${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`
    )
  }
  return result.stdout
}

function normalizeEntry(entry) {
  return entry.replaceAll("\\", "/").toLowerCase()
}

export function assertPackagedRuntime(entries, artifactName) {
  const platform = artifactPlatform(artifactName)
  const packagedPaths = new Set(
    entries.map(entry => packagedEntryPath(entry, platform))
  )
  const missing = expectedRuntimePaths(platform).filter(
    expectedPath => !packagedPaths.has(expectedPath)
  )

  const addonAlternatives = sqliteAddonAlternatives(platform)
  if (!addonAlternatives.some(candidate => packagedPaths.has(candidate))) {
    missing.push(`one of [${addonAlternatives.join(", ")}]`)
  }

  if (missing.length > 0) {
    fail(
      `${artifactName} is missing packaged runtime files: ${missing.join(", ")}`
    )
  }
}

function artifactPlatform(artifactName) {
  const normalizedName = artifactName.toLowerCase()
  if (normalizedName.endsWith(".exe")) return "windows"
  if (normalizedName.endsWith(".dmg") || normalizedName.endsWith(".app"))
    return "macos"
  if (normalizedName.endsWith(".deb") || normalizedName.endsWith(".appimage"))
    return "linux"
  fail(`Cannot determine artifact platform from ${artifactName}`)
}

function runtimePathRoot(platform) {
  const root = {
    linux: "usr/lib/dataconnect/",
    macos: "contents/resources/",
    windows: "",
  }[platform]
  if (root === undefined) fail(`Unsupported runtime platform: ${platform}`)
  return root
}

function expectedRuntimePaths(platform) {
  const root = runtimePathRoot(platform)
  return REQUIRED_PATH_FRAGMENTS.map(fragment => {
    const executableSuffix =
      platform === "windows" &&
      (fragment.endsWith("personal-server/dist/personal-server") ||
        fragment.endsWith("playwright-runner/dist/playwright-runner"))
        ? ".exe"
        : ""
    return `${root}${fragment}${executableSuffix}`.toLowerCase()
  })
}

// The addon requirement, as the alternatives that satisfy it. Naming the 13.x
// prebuild alone is as version-specific as naming the 12.x path was: it asserts
// which release produced the bundle, when what has to be true is that the
// sidecar can open a database. 12.x builds `build/Release/better_sqlite3.node`,
// 13.x ships `prebuilds/<platform>-<arch>.node`, and either is an addon its own
// `lib/binding.js` will load.
//
// This does not relax the check. A bundle carrying neither shape still fails,
// and it is still exactly one addon that has to be there.
function sqliteAddonAlternatives(platform) {
  const root = runtimePathRoot(platform)
  const addonRoot = "personal-server/dist/node_modules/better-sqlite3"
  const names = {
    linux: ["linux-x64.node", "linuxmusl-x64.node"],
    macos: ["darwin-x64.node", "darwin-arm64.node"],
    windows: ["win32-x64.node"],
  }[platform]
  return [
    `${root}${addonRoot}/build/Release/better_sqlite3.node`.toLowerCase(),
    ...names.map(name => `${root}${addonRoot}/prebuilds/${name}`.toLowerCase()),
  ]
}

function packagedEntryPath(entry, platform) {
  if (platform === "windows") return windowsInstallerEntryPath(entry)
  const normalized = normalizeEntry(entry).trim()
  if (platform === "macos") return normalized
  const path = normalized.includes(" ")
    ? normalized.split(/\s+/).at(-1)
    : normalized
  return path.replace(/^\.\//, "")
}

export function assertPackagedNode(entries, artifactName, platform) {
  const expectedPath = {
    linux: "usr/bin/pdpp-node",
    macos: MACOS_NODE_HELPER.toLowerCase(),
    windows: "pdpp-node.exe",
  }[platform]
  if (!expectedPath) fail(`Unsupported Node sidecar platform: ${platform}`)
  const hasNode = entries.some(
    entry => packagedEntryPath(entry, platform) === expectedPath
  )
  if (!hasNode) {
    fail(`${artifactName} is missing its packaged Node.js sidecar`)
  }
}

export function assertPackagedBrowser(entries, artifactName, platform) {
  const expectedPrefix = {
    linux: "usr/lib/dataconnect/playwright-runner/dist/browsers/chromium-",
    macos: "contents/resources/playwright-runner/dist/browsers/chromium-",
    windows: "playwright-runner/dist/browsers/chromium-",
  }[platform]
  const executableNames = {
    linux: ["/chrome"],
    macos: [
      "/contents/macos/google chrome for testing",
      "/contents/macos/chromium",
    ],
    windows: ["/chrome.exe"],
  }[platform]
  if (!expectedPrefix || !executableNames)
    fail(`Unsupported browser platform: ${platform}`)

  const hasBrowserExecutable = entries
    .map(entry => packagedEntryPath(entry, platform))
    .some(entry => {
      return (
        entry.startsWith(expectedPrefix) &&
        executableNames.some(name => entry.endsWith(name))
      )
    })
  if (!hasBrowserExecutable) {
    fail(`${artifactName} is missing its packaged Chromium executable`)
  }
}

// A macOS framework keeps its content in Versions/<version>. Versions/Current
// is a relative symlink to that directory, and each other entry at the
// framework root (the binary, Resources, Helpers, Libraries) is a relative
// symlink into Versions/Current. `codesign --verify --strict` rejects a
// framework whose root holds real files: "embedded framework contains
// modified or invalid version". Tauri's resource copy drops directory
// symlinks and copies the target of a file symlink. v0.7.59 shipped a
// Chromium framework in that state, and the downstream signer could not
// sign it.
function findFrameworks(root) {
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    // Dirent reports a symlink as a symlink, so links are not followed.
    if (!entry.isDirectory()) return []
    const child = join(root, entry.name)
    const nested = findFrameworks(child)
    return entry.name.endsWith(".framework") ? [child, ...nested] : nested
  })
}

function assertFrameworkLink(framework, entry, label) {
  const link = join(framework, entry)
  let stats
  try {
    stats = lstatSync(link)
  } catch {
    fail(`${label} is missing ${entry}`)
  }
  if (!stats.isSymbolicLink()) {
    const kind = stats.isDirectory() ? "directory" : "file"
    fail(`${label}: ${entry} must be a symlink, found a real ${kind}`)
  }
  const target = readlinkSync(link)
  const resolved = resolve(dirname(link), target)
  if (isAbsolute(target) || !resolved.startsWith(framework + sep)) {
    fail(`${label}: ${entry} -> ${target} must stay inside the framework`)
  }
  if (!existsSync(link)) fail(`${label}: ${entry} -> ${target} is dangling`)
  return target
}

export function assertMacFrameworkLayout(browsersRoot, artifactName) {
  const frameworks = existsSync(browsersRoot)
    ? findFrameworks(browsersRoot)
    : []
  if (frameworks.length === 0) {
    fail(`${artifactName} carries no Chromium framework under ${browsersRoot}`)
  }
  for (const framework of frameworks) {
    const label = `${artifactName} ${relative(browsersRoot, framework)}`
    const current = join("Versions", "Current")
    assertFrameworkLink(framework, current, label)
    if (!statSync(join(framework, current)).isDirectory()) {
      fail(`${label}: ${current} must point to a version directory`)
    }
    for (const entry of readdirSync(framework)) {
      if (entry === "Versions") continue
      const target = assertFrameworkLink(framework, entry, label)
      if (!target.startsWith("Versions/Current/")) {
        fail(`${label}: ${entry} -> ${target} must point into Versions/Current`)
      }
    }
  }
}

export function assertBinaryArchitecture(fileOutput, expectedArch, binaryName) {
  const architecturePattern =
    expectedArch === "arm64" ? /\barm64\b/i : /\bx86_64\b/i
  if (!architecturePattern.test(fileOutput)) {
    fail(
      `${binaryName} does not contain expected ${expectedArch} architecture: ${fileOutput}`
    )
  }
}

export function listDebEntries(artifact) {
  return run("dpkg-deb", ["--contents", artifact], {
    maxBuffer: 16 * 1024 * 1024,
  }).split("\n")
}

function extractDebArtifact(artifact) {
  const root = mkdtempSync(
    join(process.env.RUNNER_TEMP || tmpdir(), "dataconnect-deb-")
  )
  try {
    run("dpkg-deb", ["--extract", artifact, root])
    return root
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

function listDirectoryEntries(root, relative = "") {
  const entries = []
  for (const entry of readdirSync(join(root, relative), {
    withFileTypes: true,
  })) {
    const child = join(relative, entry.name)
    entries.push(child)
    if (entry.isDirectory()) entries.push(...listDirectoryEntries(root, child))
  }
  return entries
}

function findResourceRoots(root, resourcePath) {
  const segments = resourcePath.split("/").filter(Boolean)
  const normalizedSegments = segments.map(segment => segment.toLowerCase())
  const matches = []

  function visit(current) {
    const candidate = join(current, ...segments)
    if (existsSync(candidate) && statSync(candidate).isDirectory()) {
      matches.push(candidate)
    }

    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) visit(join(current, entry.name))
    }
  }

  visit(root)
  if (matches.length === 0) return []

  return matches.filter(candidate => {
    const suffix = relative(root, candidate)
      .split(/[/\\]/)
      .slice(-segments.length)
      .map(segment => segment.toLowerCase())
    return JSON.stringify(suffix) === JSON.stringify(normalizedSegments)
  })
}

function hashFile(filePath, prefixed = true) {
  const digest = createHash("sha256")
    .update(readFileSync(filePath))
    .digest("hex")
  return prefixed ? `sha256:${digest}` : digest
}

function packagedManifestFiles(root, prefixed) {
  const files = []
  function visit(current) {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort(
      (left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    )) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) visit(path)
      // Only the stack's own root manifest is excluded, as the stager does. A
      // dependency may ship a nested manifest.json, which the stager hashes.
      else if (entry.isFile() && !(current === root && entry.name === "manifest.json")) {
        files.push({
          path: relative(root, path).split("\\").join("/"),
          sha256: hashFile(path, prefixed),
          size: statSync(path).size,
        })
      }
    }
  }
  visit(root)
  return files
}

export function assertPackagedReferenceStacks(root, artifactName) {
  for (const stack of ["ri", "console"]) {
    const matches = findResourceRoots(root, `reference-stack/${stack}`)
    if (matches.length !== 1) {
      fail(
        `${artifactName} must contain exactly one packaged reference-stack/${stack} root`
      )
    }

    const stackRoot = matches[0]
    const manifestPath = join(stackRoot, "manifest.json")
    if (!existsSync(manifestPath)) {
      fail(`${artifactName} is missing reference-stack/${stack}/manifest.json`)
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))

    if (stack === "console") {
      if (typeof manifest.server !== "string") {
        fail(
          `${artifactName} reference-stack/console/manifest.json has no server`
        )
      }
      try {
        assertStagedConsoleConnectors({
          label: `${artifactName} reference-stack/console`,
          serverRelativePath: manifest.server,
          stageRoot: stackRoot,
        })
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error))
      }
    }

    if (Array.isArray(manifest.files)) {
      const prefixed = manifest.files[0]?.sha256?.startsWith("sha256:") ?? false
      const actual = packagedManifestFiles(stackRoot, prefixed)
      if (JSON.stringify(manifest.files) !== JSON.stringify(actual)) {
        fail(
          `${artifactName} reference-stack/${stack} manifest hashes do not match`
        )
      }
      continue
    }

    if (manifest.hashes && typeof manifest.hashes === "object") {
      const actual = packagedManifestFiles(stackRoot, true)
      const expected = Object.fromEntries(
        actual.map(file => [file.path, file.sha256])
      )
      if (JSON.stringify(manifest.hashes) !== JSON.stringify(expected)) {
        fail(
          `${artifactName} reference-stack/${stack} manifest hashes do not match`
        )
      }
      continue
    }

    fail(
      `${artifactName} reference-stack/${stack}/manifest.json has no supported hash collection`
    )
  }
}

function extractAppImage(artifact) {
  const extractionRoot = mkdtempSync(
    join(process.env.RUNNER_TEMP || tmpdir(), "dataconnect-appimage-")
  )
  run(artifact, ["--appimage-extract"], {
    cwd: extractionRoot,
    env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: "1" },
  })
  return extractionRoot
}

function extractWindowsInstaller(artifact) {
  const root = mkdtempSync(
    join(process.env.RUNNER_TEMP || tmpdir(), "dataconnect-nsis-")
  )
  try {
    run("7z", ["x", "-y", `-o${root}`, artifact])
    return root
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

const WINDOWS_BROWSER_FRAGMENT = "playwright-runner/dist/browsers/chromium-"
const WINDOWS_BROWSER_EXECUTABLE = "/chrome.exe"
const WINDOWS_NODE_FILENAME = "pdpp-node.exe"
// Retention, not requirement: this decides which installer entries are kept
// while streaming `7z l`. Every addon alternative has to be retained too, or the
// entry that would satisfy the requirement is discarded before the check runs
// and a correct bundle is reported as missing its addon.
const WINDOWS_RUNTIME_PATHS = new Set([
  ...expectedRuntimePaths("windows"),
  ...sqliteAddonAlternatives("windows"),
])
const COMMAND_ERROR_OUTPUT_LIMIT = 64 * 1024

function windowsInstallerEntryPath(entry) {
  // `7z l -ba` prefixes metadata, while Tauri's NSIS `/oname` sidecar is a
  // bare root entry. Compare that installed path, not the staged source name.
  return normalizeEntry(entry).trim().split(/\s+/).at(-1)
}

function appendBoundedOutput(output, chunk) {
  return `${output}${chunk}`.slice(-COMMAND_ERROR_OUTPUT_LIMIT)
}

export async function collectRelevantWindowsInstallerEntries(
  command,
  args,
  spawnProcess = spawn
) {
  const child = spawnProcess(command, args, {
    stdio: ["ignore", "pipe", "pipe"],
  })
  const relevantEntries = new Map()
  let stderr = ""

  child.stderr.setEncoding("utf8")
  child.stderr.on("data", chunk => {
    stderr = appendBoundedOutput(stderr, chunk)
  })

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on("line", line => {
    const path = windowsInstallerEntryPath(line)
    const isRuntime = WINDOWS_RUNTIME_PATHS.has(path)
    const isNode = path === WINDOWS_NODE_FILENAME
    const isBrowser =
      path.startsWith(WINDOWS_BROWSER_FRAGMENT) &&
      path.endsWith(WINDOWS_BROWSER_EXECUTABLE)
    if (isRuntime || isNode || isBrowser) relevantEntries.set(path, line)
  })

  const processExited = new Promise((resolveExit, rejectExit) => {
    child.once("error", rejectExit)
    child.once("close", code => {
      if (code !== 0) {
        rejectExit(new Error(`${command} ${args.join(" ")} failed: ${stderr}`))
        return
      }
      resolveExit()
    })
  })

  const outputConsumed = new Promise((resolveOutput, rejectOutput) => {
    lines.once("close", resolveOutput)
    child.stdout.once("error", rejectOutput)
  })

  await Promise.all([processExited, outputConsumed])
  return [...relevantEntries.values()]
}

export function listWindowsInstallerEntries(artifact) {
  return collectRelevantWindowsInstallerEntries("7z", ["l", "-ba", artifact])
}

function findAppBundles(root) {
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const child = join(root, entry.name)
    if (!entry.isDirectory()) return []
    if (entry.name.endsWith(".app")) return [child]
    return findAppBundles(child)
  })
}

export function readMacBundleExecutable(infoPlist, runCommand = run) {
  const executable = runCommand("plutil", [
    "-extract",
    "CFBundleExecutable",
    "raw",
    "-o",
    "-",
    infoPlist,
  ]).trim()
  if (!executable) fail(`${infoPlist} has an empty CFBundleExecutable`)
  return executable
}

export function selectMacAppExecutables(
  executableNames,
  declaredExecutable,
  artifactName
) {
  const mainMatches = executableNames.filter(
    name => name === declaredExecutable
  )
  if (mainMatches.length !== 1) {
    fail(
      `${artifactName} CFBundleExecutable ${declaredExecutable} must identify exactly one app executable`
    )
  }

  const nodeMatches = executableNames.filter(name => name === MACOS_NODE_HELPER)
  if (nodeMatches.length !== 1) {
    fail(`${artifactName} must contain exactly one background Node helper`)
  }
  if (declaredExecutable === "pdpp-node") {
    fail(`${artifactName} app executable must be distinct from pdpp-node`)
  }

  return {
    appExecutable: declaredExecutable,
    nodeSidecar: nodeMatches[0],
  }
}

export function assertMacNodeHelperInfo(info, artifactName) {
  const expected = {
    CFBundleExecutable: "DataConnect",
    CFBundleIdentifier: "dev.dataconnect.node",
    CFBundleName: "DataConnect",
    CFBundleDisplayName: "DataConnect",
    CFBundlePackageType: "APPL",
    LSBackgroundOnly: true,
  }
  for (const [key, value] of Object.entries(expected)) {
    if (info[key] !== value)
      fail(`${artifactName} Node helper has invalid ${key}`)
  }
}

// Where this app bundle's SQLite addon is, so the architecture check below can
// run `file` on it. The same two shapes as `sqliteAddonAlternatives`, resolved
// against the filesystem instead of an entry listing.
//
// Naming the 12.x path unconditionally here would have failed a correct 13.x
// bundle on macOS even with the entry check fixed, because the caller treats
// every path in its list as a hard `existsSync` requirement.
//
// When neither shape is present this fails rather than returning nothing, so a
// bundle with no addon is still rejected, by this function instead of by a
// confusing `file` invocation on a path that does not exist.
//
// 13.x ships both macOS architectures, and the caller asserts the file it gets
// back matches the architecture being built. So the prebuild for that
// architecture is preferred, not whichever is found first -- returning
// `darwin-arm64.node` to an x86_64 build would fail a correct bundle on the
// architecture check.
function macSqliteAddon(app, artifactName, expectedArch) {
  const addonRoot = join(
    app,
    "Contents",
    "Resources",
    "personal-server",
    "dist",
    "node_modules",
    "better-sqlite3"
  )
  const preferredArch = expectedArch === "arm64" ? "arm64" : "x64"
  const candidates = [
    join(addonRoot, "build", "Release", "better_sqlite3.node"),
    join(addonRoot, "prebuilds", `darwin-${preferredArch}.node`),
  ]
  const found = candidates.find(candidate => existsSync(candidate))
  if (found) return found
  fail(
    `${artifactName} carries no better-sqlite3 addon; looked for ${candidates.join(", ")}`
  )
}

function verifyMacApp(
  app,
  expectedArch,
  artifactName,
  verifyCodeSignature,
  verifyReferenceStacks
) {
  if (verifyCodeSignature) {
    run("codesign", ["--verify", "--deep", "--strict", app])
  }
  const entries = listDirectoryEntries(app)
  assertPackagedRuntime(entries, artifactName)
  if (verifyReferenceStacks) {
    assertPackagedReferenceStacks(app, artifactName)
  }
  assertPackagedNode(entries, artifactName, "macos")
  assertPackagedBrowser(entries, artifactName, "macos")
  assertMacFrameworkLayout(
    join(app, "Contents", "Resources", "playwright-runner", "dist", "browsers"),
    artifactName
  )

  const executableDirectory = join(app, "Contents", "MacOS")
  const executableNames = readdirSync(executableDirectory, {
    withFileTypes: true,
  })
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
  const declaredExecutable = readMacBundleExecutable(
    join(app, "Contents", "Info.plist")
  )
  if (existsSync(join(executableDirectory, "pdpp-node"))) {
    fail(`${artifactName} still carries a foreground Node sidecar`)
  }
  const helperStat = lstatSync(join(app, MACOS_NODE_HELPER))
  if (!helperStat.isFile() || !(helperStat.mode & 0o111)) {
    fail(
      `${artifactName} Node helper must be a regular executable with execute permission`
    )
  }
  assertMacNodeHelperInfo(
    JSON.parse(
      run("plutil", [
        "-convert",
        "json",
        "-o",
        "-",
        join(app, dirname(MACOS_NODE_HELPER), "../Info.plist"),
      ])
    ),
    artifactName
  )
  executableNames.push(MACOS_NODE_HELPER)
  const { appExecutable, nodeSidecar } = selectMacAppExecutables(
    executableNames,
    declaredExecutable,
    artifactName
  )

  const binaries = [
    join(executableDirectory, appExecutable),
    join(app, nodeSidecar),
    join(
      app,
      "Contents",
      "Resources",
      "personal-server",
      "dist",
      "personal-server"
    ),
    macSqliteAddon(app, artifactName, expectedArch),
    join(
      app,
      "Contents",
      "Resources",
      "playwright-runner",
      "dist",
      "playwright-runner"
    ),
  ]

  for (const binary of binaries) {
    if (!existsSync(binary)) fail(`${artifactName} is missing ${binary}`)
    assertBinaryArchitecture(
      run("file", ["-b", binary]),
      expectedArch,
      basename(binary)
    )
  }
}

// hdiutil fails transiently on GitHub's macOS runners: attach can exit with an
// empty message, and detach can report "Resource busy" while the volume is
// still in use. Each call gets three tries with a growing pause between them.
// The last detach try adds -force, so a volume that stays busy is still
// unmounted. When every try fails, the error carries each try's message.
const HDIUTIL_ATTEMPTS = 3
const HDIUTIL_RETRY_DELAY_MS = 1000

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

function runHdiutil(args, lastAttemptArgs, runCommand, pause, isDone) {
  const failures = []
  for (let attempt = 1; attempt <= HDIUTIL_ATTEMPTS; attempt += 1) {
    const attemptArgs = attempt === HDIUTIL_ATTEMPTS ? lastAttemptArgs : args
    try {
      return runCommand("hdiutil", attemptArgs)
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error))
      if (isDone?.()) return
      if (attempt < HDIUTIL_ATTEMPTS) pause(attempt * HDIUTIL_RETRY_DELAY_MS)
    }
  }
  fail(
    [
      `hdiutil ${args[0]} failed after ${HDIUTIL_ATTEMPTS} attempts:`,
      ...failures.map((message, index) => `  attempt ${index + 1}: ${message}`),
    ].join("\n")
  )
}

export function attachDmg(
  dmgPath,
  mountRoot,
  runCommand = run,
  pause = sleepSync
) {
  const args = [
    "attach",
    "-readonly",
    "-nobrowse",
    "-mountpoint",
    mountRoot,
    dmgPath,
  ]
  runHdiutil(args, args, runCommand, pause)
}

function isDmgMounted(mountRoot) {
  try {
    const mount = statSync(mountRoot, { throwIfNoEntry: false })
    if (!mount) return false
    // A detached mount's directory can remain. A mounted DMG is a distinct
    // filesystem from its parent, unlike the original empty directory.
    return mount.dev !== statSync(dirname(mountRoot)).dev
  } catch {
    // If we cannot tell, retain the detach failure and do not remove the path.
    return true
  }
}

export function detachDmg(
  mountRoot,
  runCommand = run,
  pause = sleepSync,
  isMounted = isDmgMounted
) {
  runHdiutil(
    ["detach", mountRoot],
    ["detach", "-force", mountRoot],
    runCommand,
    pause,
    () => !isMounted(mountRoot)
  )
}

// Top-level cleanup for the DMG mount root, run whether the verification
// passed or failed: detach when attached, then remove the root.
//
// The removal stays non-recursive on purpose. What sits at the mount root
// might still be the mounted image, so it must never be traversed; a
// populated root fails the cleanup instead of being emptied. After a detach
// that failed there is no removal at all, for the same reason.
//
// A mount root that is already gone is cleanup that already happened: the
// mount probe treats a missing path as detached, so a successful verification
// must not fail because its own temp directory disappeared. Only ENOENT
// counts as already gone; every other removal failure is reported.
//
// A cleanup failure must not mask the verification's own failure. When both
// fail, the primary error is rethrown with the cleanup error attached, so
// the reason the verification failed stays visible.
export function cleanupDmgMount(
  mountRoot,
  primaryError,
  attached,
  detach = detachDmg,
  remove = rmdirSync
) {
  if (attached) {
    try {
      detach(mountRoot)
    } catch (cleanupError) {
      throw cleanupErrorWith(cleanupError, primaryError)
    }
  }
  try {
    remove(mountRoot)
  } catch (cleanupError) {
    if (cleanupError?.code === "ENOENT") return
    throw cleanupErrorWith(cleanupError, primaryError)
  }
}

// When cleanup fails with no primary error, its own failure is the report.
// When it fails after a primary error, the primary error is the one thrown
// and the cleanup error is attached to it, so the finally block cannot
// replace the verification's error with a less important one.
function cleanupErrorWith(cleanupError, primaryError) {
  if (!primaryError) return cleanupError
  return new AggregateError(
    [primaryError, cleanupError],
    primaryError instanceof Error ? primaryError.message : String(primaryError)
  )
}

function verifyMacArtifacts(
  bundleRoot,
  expectedArch,
  verifyCodeSignature,
  verifyReferenceStacks,
  skipDmg = false
) {
  const sourceApps = findAppBundles(join(bundleRoot, "macos"))
  const dmgArtifacts = skipDmg
    ? []
    : listArtifacts(join(bundleRoot, "dmg"), name => name.endsWith(".dmg"))
  if (sourceApps.length !== 1 || (!skipDmg && dmgArtifacts.length !== 1)) {
    fail(
      skipDmg
        ? "Expected exactly one macOS app"
        : "Expected exactly one macOS app and one DMG artifact"
    )
  }
  verifyMacApp(
    sourceApps[0],
    expectedArch,
    basename(sourceApps[0]),
    verifyCodeSignature,
    verifyReferenceStacks
  )
  // Pull-request builds do not create a DMG; the app itself is the artifact.
  if (skipDmg) return

  const mountRoot = mkdtempSync(
    join(process.env.RUNNER_TEMP || tmpdir(), "dataconnect-dmg-")
  )
  let attached = false
  let primaryError = null
  try {
    attachDmg(dmgArtifacts[0], mountRoot)
    attached = true
    const mountedApps = findAppBundles(mountRoot)
    if (mountedApps.length !== 1) {
      fail(`${basename(dmgArtifacts[0])} must contain exactly one app bundle`)
    }
    verifyMacApp(
      mountedApps[0],
      expectedArch,
      basename(dmgArtifacts[0]),
      verifyCodeSignature,
      verifyReferenceStacks
    )
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    cleanupDmgMount(mountRoot, primaryError, attached)
  }
}

function listArtifacts(directory, matcher) {
  if (!existsSync(directory)) return []
  return readdirSync(directory)
    .filter(matcher)
    .map(filename => join(directory, filename))
}

function verifyDebArtifact(deb, verifyReferenceStacks) {
  const debEntries = listDebEntries(deb)
  assertPackagedRuntime(debEntries, basename(deb))
  assertPackagedNode(debEntries, basename(deb), "linux")
  assertPackagedBrowser(debEntries, basename(deb), "linux")
  if (verifyReferenceStacks) {
    const debRoot = extractDebArtifact(deb)
    try {
      assertPackagedReferenceStacks(debRoot, basename(deb))
    } finally {
      rmSync(debRoot, { recursive: true, force: true })
    }
  }
}

function verifyLinuxArtifacts(
  bundleRoot,
  verifyReferenceStacks,
  skipDeb = false
) {
  const debArtifacts = skipDeb
    ? []
    : listArtifacts(join(bundleRoot, "deb"), name => name.endsWith(".deb"))
  const appImageArtifacts = listArtifacts(join(bundleRoot, "appimage"), name =>
    name.endsWith(".AppImage")
  )
  if (
    appImageArtifacts.length !== 1 ||
    (!skipDeb && debArtifacts.length !== 1)
  ) {
    fail(
      skipDeb
        ? "Expected exactly one .AppImage artifact"
        : "Expected exactly one .deb and one .AppImage artifact"
    )
  }
  // Pull-request builds bundle the AppImage only.
  if (!skipDeb) verifyDebArtifact(debArtifacts[0], verifyReferenceStacks)

  const appImageRoot = extractAppImage(appImageArtifacts[0])
  try {
    const appDir = join(appImageRoot, "squashfs-root")
    if (!existsSync(appDir))
      fail(`${basename(appImageArtifacts[0])} did not extract an AppDir`)
    const appImageEntries = listDirectoryEntries(appDir)
    assertPackagedRuntime(appImageEntries, basename(appImageArtifacts[0]))
    if (verifyReferenceStacks) {
      assertPackagedReferenceStacks(appDir, basename(appImageArtifacts[0]))
    }
    assertPackagedNode(appImageEntries, basename(appImageArtifacts[0]), "linux")
    assertPackagedBrowser(
      appImageEntries,
      basename(appImageArtifacts[0]),
      "linux"
    )
  } finally {
    rmSync(appImageRoot, { recursive: true, force: true })
  }
}

async function verifyWindowsArtifacts(bundleRoot, verifyReferenceStacks) {
  const installers = listArtifacts(join(bundleRoot, "nsis"), name =>
    name.endsWith(".exe")
  )
  if (installers.length !== 1) fail("Expected exactly one NSIS installer")
  const entries = await listWindowsInstallerEntries(installers[0])
  assertPackagedRuntime(entries, basename(installers[0]))
  assertPackagedNode(entries, basename(installers[0]), "windows")
  assertPackagedBrowser(entries, basename(installers[0]), "windows")
  if (verifyReferenceStacks) {
    const extractedRoot = extractWindowsInstaller(installers[0])
    try {
      assertPackagedReferenceStacks(extractedRoot, basename(installers[0]))
    } finally {
      rmSync(extractedRoot, { recursive: true, force: true })
    }
  }
}

// Pull requests build the Windows app without its installer: packing the NSIS
// installer takes 5 to 7 minutes and nothing on a pull request consumes it.
// tauri-build's build script copies every bundle resource and the sidecar,
// from the same source paths the installer packs, into its target directory at
// the paths the installer would install them to; that directory is checked
// instead. It finds that directory from OUT_DIR, so with a separate Cargo build
// directory (CARGO_BUILD_BUILD_DIR) the copies land there, not next to the
// .exe; the caller passes it as --unpacked-root. Only the installer's own
// packing (its script, compression and size limit) goes unchecked until the
// merge build.
export function listUnpackedWindowsEntries(releaseDir, resourceRoots) {
  const entries = readdirSync(releaseDir, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
  function visit(relativeDir) {
    for (const entry of readdirSync(join(releaseDir, relativeDir), {
      withFileTypes: true,
    })) {
      const path = `${relativeDir}/${entry.name}`
      if (entry.isDirectory()) visit(path)
      else entries.push(path)
    }
  }
  for (const root of resourceRoots) {
    if (existsSync(join(releaseDir, root))) visit(root)
  }
  return entries
}

function tauriResourceRoots() {
  const config = JSON.parse(
    readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "../src-tauri/tauri.conf.json"
      ),
      "utf8"
    )
  )
  return [
    ...new Set(
      Object.values(config.bundle.resources).map(
        destination => destination.split("/")[0]
      )
    ),
  ]
}

function verifyUnpackedWindowsApp(releaseDir, verifyReferenceStacks) {
  const label = "DataConnect.exe"
  const entries = listUnpackedWindowsEntries(releaseDir, tauriResourceRoots())
  assertPackagedRuntime(entries, label)
  assertPackagedNode(entries, label, "windows")
  assertPackagedBrowser(entries, label, "windows")
  if (verifyReferenceStacks) assertPackagedReferenceStacks(releaseDir, label)
}

export function parseArgs(argv) {
  const args = {
    bundleRoot: "",
    expectedArch: "",
    platform: "",
    verifyCodeSignature: false,
    verifyReferenceStacks: false,
    skipDmg: false,
    skipDeb: false,
    skipInstaller: false,
    unpackedRoot: "",
  }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === "--bundle-root") args.bundleRoot = argv[++index] ?? ""
    else if (token === "--expected-arch")
      args.expectedArch = argv[++index] ?? ""
    else if (token === "--platform") args.platform = argv[++index] ?? ""
    else if (token === "--verify-code-signature")
      args.verifyCodeSignature = true
    else if (token === "--verify-reference-stacks")
      args.verifyReferenceStacks = true
    else if (token === "--skip-dmg") args.skipDmg = true
    else if (token === "--skip-deb") args.skipDeb = true
    else if (token === "--skip-installer") args.skipInstaller = true
    else if (token === "--unpacked-root") args.unpackedRoot = argv[++index] ?? ""
    else fail(`Unknown argument: ${token}`)
  }
  if (args.skipDmg && args.platform !== "macos")
    fail("--skip-dmg applies to --platform macos only")
  if (args.skipDeb && args.platform !== "linux")
    fail("--skip-deb applies to --platform linux only")
  if (args.skipInstaller && args.platform !== "windows")
    fail("--skip-installer applies to --platform windows only")
  if (args.skipInstaller !== Boolean(args.unpackedRoot))
    fail("--skip-installer and --unpacked-root <dir> go together")
  if (!args.bundleRoot || !args.platform) {
    fail(
      "Usage: --bundle-root <path> --platform <macos|linux|windows> [--expected-arch <arm64|x86_64>] [--verify-code-signature] [--verify-reference-stacks] [--skip-dmg|--skip-deb|--skip-installer --unpacked-root <dir>]"
    )
  }
  if (
    args.platform === "macos" &&
    !["arm64", "x86_64"].includes(args.expectedArch)
  ) {
    fail("macOS verification requires --expected-arch <arm64|x86_64>")
  }
  return args
}

async function main() {
  const {
    bundleRoot,
    expectedArch,
    platform,
    verifyCodeSignature,
    verifyReferenceStacks,
    skipDmg,
    skipDeb,
    skipInstaller,
    unpackedRoot,
  } = parseArgs(process.argv.slice(2))
  if (platform === "macos") {
    verifyMacArtifacts(
      resolve(bundleRoot),
      expectedArch,
      verifyCodeSignature,
      verifyReferenceStacks,
      skipDmg
    )
  } else if (platform === "linux")
    verifyLinuxArtifacts(resolve(bundleRoot), verifyReferenceStacks, skipDeb)
  else if (platform === "windows" && skipInstaller)
    verifyUnpackedWindowsApp(resolve(unpackedRoot), verifyReferenceStacks)
  else if (platform === "windows")
    await verifyWindowsArtifacts(resolve(bundleRoot), verifyReferenceStacks)
  else fail(`Unsupported platform: ${platform}`)
  console.log(
    `[verify-bundled-personal-server] ${platform} artifact contents verified`
  )
}

if (isMainModule(import.meta.url, process.argv[1])) await main()
