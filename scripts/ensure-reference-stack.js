#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto"
import {
  chmodSync,
  cpSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { spawnSync } from "node:child_process"
import { homedir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { dump, load, loadAll } from "js-yaml"
import { isMainModule } from "./is-main-module.js"
import { pnpmCommand } from "./pnpm-command.js"
import {
  KEEP_GENERATIONS,
  collectOldStageGenerations,
  installStageGeneration,
  publishStageGeneration,
  reuseStagedStacksRequested,
} from "./stage-generations.js"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const PARENT_LIFELINE_SOURCE = join(SCRIPT_DIR, "parent-lifeline.mjs")
const DEFAULT_PROJECT_ROOT = resolve(SCRIPT_DIR, "..")
const DEFAULT_PROFILE = "release"
const LOCAL_PACKAGES = [
  ["@pdpp/collector-runtime", "packages/collector-runtime"],
  ["@pdpp/connector-protocol", "packages/connector-protocol"],
  ["@pdpp/display", "reference-implementation/vendor/display"],
  ["@pdpp/cli", "reference-implementation/vendor/cli"],
  ["@pdpp/read-core", "reference-implementation/vendor/read-core"],
  ["@pdpp/mcp-server", "reference-implementation/vendor/mcp-server"],
]
const RI_PACKAGE_FILES = [
  "reference-implementation/vendor/pdpp-polyfill-connectors-0.0.1.tgz",
  "reference-implementation/vendor/pdpp-reference-contract-0.1.0.tgz",
]

function fail(message) {
  throw new Error(`[ensure-reference-stack] ${message}`)
}

function validateProfile(profile) {
  if (typeof profile !== "string" || !/^[A-Za-z0-9._-]+$/.test(profile)) {
    fail(`invalid Tauri profile: ${JSON.stringify(profile)}`)
  }
  return profile
}

export function referenceStackRoot(
  projectRoot = DEFAULT_PROJECT_ROOT,
  profile = DEFAULT_PROFILE
) {
  return join(
    resolve(projectRoot),
    "src-tauri",
    "target",
    validateProfile(profile),
    "reference-stack",
    "ri"
  )
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    env: options.env,
    shell: options.shell ?? false,
    stdio: options.stdio || "inherit",
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    fail(`${command} ${args.join(" ")} failed with status ${result.status}`)
  }
  return result.stdout || ""
}

function sha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex")
}

function copyTree(source, destination) {
  mkdirSync(dirname(destination), { recursive: true })
  cpSync(source, destination, {
    dereference: true,
    filter: entry => {
      const relativePath = relative(source, entry)
      return !relativePath.split(/[\\/]/).includes("node_modules")
    },
    force: true,
    recursive: true,
  })
}

function copyDereferencedTree(source, destination) {
  const sourceStats = statSync(source)
  if (sourceStats.isDirectory()) {
    mkdirSync(destination, { recursive: true })
    for (const entry of readdirSync(source)) {
      copyDereferencedTree(join(source, entry), join(destination, entry))
    }
    return
  }
  if (sourceStats.isFile()) {
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(source, destination)
    chmodSync(destination, sourceStats.mode)
    return
  }
  fail(`unsupported staged entry: ${source}`)
}

function assertNoSymlinks(root, current = root) {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const filePath = join(current, entry.name)
    if (lstatSync(filePath).isSymbolicLink()) {
      fail(`staged RI contains a symbolic link: ${relative(root, filePath)}`)
    }
    if (entry.isDirectory()) assertNoSymlinks(root, filePath)
  }
}

function walkFiles(
  root,
  { current = root, skipNodeModules = false, skipDist = false, output = [] } = {}
) {
  for (const entry of readdirSync(current, { withFileTypes: true }).sort(
    (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  )) {
    // Prune before recursing, not after: skipNodeModules avoids walking a
    // dependency tree only to discard it. stagedFileHashes needs the real
    // staged node_modules, so it omits skipNodeModules. skipDist likewise
    // excludes build output (e.g. tsc's dist/, including dist/.tsbuildinfo,
    // which is not byte-stable across two consecutive builds of unchanged
    // source): sourceInputFiles must hash only source, not the build's own
    // prior output, or the recipe rebuilds its own cache key out from under
    // itself every time buildWorkspacePackages runs.
    if (skipNodeModules && entry.name === "node_modules") continue
    if (skipDist && entry.name === "dist") continue
    const filePath = join(current, entry.name)
    const fileStats = statSync(filePath)
    if (fileStats.isDirectory())
      walkFiles(root, { current: filePath, skipNodeModules, skipDist, output })
    else if (fileStats.isFile()) output.push(filePath)
  }
  return output
}

function sourceInputFiles(projectRoot) {
  const roots = [
    join(projectRoot, "reference-implementation"),
    join(projectRoot, "packages", "collector-runtime"),
    join(projectRoot, "packages", "connector-protocol"),
    join(projectRoot, "reference-implementation", "vendor", "display"),
    join(projectRoot, "reference-implementation", "vendor", "cli"),
    join(projectRoot, "reference-implementation", "vendor", "read-core"),
    join(projectRoot, "reference-implementation", "vendor", "mcp-server"),
  ]
  return [
    join(projectRoot, "package.json"),
    join(projectRoot, "pnpm-lock.yaml"),
    join(projectRoot, "pnpm-workspace.yaml"),
    ...Object.values(workspacePatches(projectRoot)).map(patch =>
      join(projectRoot, patch)
    ),
    ...rootVendorArchives(projectRoot).map(archive =>
      join(projectRoot, archive)
    ),
    // The recipe itself is a behavior-affecting input: changing it must
    // invalidate any cache built under the old recipe.
    join(projectRoot, "scripts", "ensure-reference-stack.js"),
    join(projectRoot, "scripts", "is-main-module.js"),
    join(projectRoot, "scripts", "parent-lifeline.mjs"),
    join(projectRoot, "scripts", "stage-generations.js"),
    ...roots.flatMap(root =>
      existsSync(root)
        ? walkFiles(root, { skipNodeModules: true, skipDist: true })
        : []
    ),
  ]
    .filter(
      filePath =>
        existsSync(filePath) &&
        !filePath.split(/[\\/]/).includes("node_modules")
    )
    .sort()
}

export function sourceInputHash(projectRoot) {
  const hash = createHash("sha256")
  for (const filePath of sourceInputFiles(projectRoot)) {
    hash.update(relative(projectRoot, filePath).split("\\").join("/"))
    hash.update("\0")
    hash.update(sha256(filePath))
    hash.update("\n")
  }
  return hash.digest("hex")
}

function targetFromEnvironment(env = process.env) {
  return env.TAURI_ENV_TARGET_TRIPLE || env.TAURI_ENV_TARGET || env.TARGET
}

export function manifestTarget(target, env = process.env) {
  return (
    target ||
    targetFromEnvironment(env) ||
    `${process.platform}-${process.arch}`
  )
}

export function referenceGenerationId(manifest) {
  return createHash("sha256")
    .update(JSON.stringify(manifest))
    .digest("hex")
    .slice(0, 12)
}

function manifestProfile(profile) {
  return validateProfile(
    profile ||
      process.env.TAURI_PROFILE ||
      process.env.PROFILE ||
      DEFAULT_PROFILE
  )
}

function stagedFileHashes(root) {
  return walkFiles(root)
    .filter(filePath => relative(root, filePath) !== "manifest.json")
    .map(filePath => {
      const path = relative(root, filePath).split("\\").join("/")
      return {
        path,
        sha256: sha256(filePath),
        size: statSync(filePath).size,
      }
    })
}

function nativeArtifactCandidates() {
  const sqliteExtension =
    process.platform === "win32"
      ? "dll"
      : process.platform === "darwin"
        ? "dylib"
        : "so"
  return {
    "better-sqlite3": [
      "node_modules/better-sqlite3/build/Release/better_sqlite3.node",
      `node_modules/better-sqlite3/prebuilds/${process.platform}-${process.arch}.node`,
    ],
    "sqlite-vec": [
      `node_modules/sqlite-vec-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}/vec0.${sqliteExtension}`,
      `node_modules/sqlite-vec/build/Release/vec0.${sqliteExtension}`,
    ],
  }
}

function nativeArtifactPaths(root) {
  return Object.fromEntries(
    Object.entries(nativeArtifactCandidates()).map(([name, candidates]) => {
      const path = candidates.find(candidate =>
        existsSync(join(root, candidate))
      )
      return [name, path || candidates[0]]
    })
  )
}

function nodeSidecarCandidates(projectRoot) {
  const binaryDir = join(projectRoot, "src-tauri", "binaries")
  if (!existsSync(binaryDir)) return []
  return readdirSync(binaryDir)
    .filter(name => name.startsWith("pdpp-node-") && !name.endsWith("-LICENSE"))
    .map(name => join(binaryDir, name))
}

function defaultNodeBinary(projectRoot) {
  const explicit = process.env.PDPP_NODE_BINARY
  if (explicit) return resolve(projectRoot, explicit)
  const unqualified = join(projectRoot, "src-tauri", "binaries", "pdpp-node")
  if (existsSync(unqualified)) return unqualified
  const candidates = nodeSidecarCandidates(projectRoot)
  if (candidates.length === 1) return candidates[0]
  if (candidates.length > 1) {
    const target = targetFromEnvironment()
    const matching = candidates.find(
      candidate => target && candidate.includes(target)
    )
    if (matching) return matching
  }
  fail(
    "No target-native pdpp-node sidecar found; run scripts/stage-pdpp-node.mjs first or set PDPP_NODE_BINARY"
  )
}

function runPnpm(nodeBinary, args, options) {
  const { command, args: prefix, shell } = pnpmCommand({ nodePath: nodeBinary })
  return run(command, [...prefix, ...args], { ...options, shell })
}

export function ensureHostDependencies(projectRoot, nodeBinary) {
  if (existsSync(join(projectRoot, "node_modules", ".bin", "tsx"))) return
  if (process.env.CI !== "true" && process.env.CI !== "1") {
    fail("workspace dependencies are not provisioned; run pnpm install --frozen-lockfile --ignore-scripts explicitly in the worktree or container before staging the reference stack")
  }
  console.log("[ensure-reference-stack] Installing workspace dependencies")
  runPnpm(
    nodeBinary,
    ["install", "--frozen-lockfile", "--ignore-scripts"],
    {
      cwd: projectRoot,
      env: {
        ...process.env,
        PATCHRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
      },
    }
  )
}

function buildWorkspacePackages(projectRoot, nodeBinary) {
  const workspaces = [
    "packages/connector-protocol",
    "packages/collector-runtime",
    "reference-implementation/vendor/read-core",
    "reference-implementation/vendor/mcp-server",
  ]
  // One build at a time, in this order: the packages share dist directories
  // (mcp-server's build also builds cli), so they must not overlap.
  for (const workspace of workspaces) {
    runPnpm(nodeBinary, ["--dir", workspace, "run", "build"], {
      cwd: projectRoot,
      env: {
        ...process.env,
        PATCHRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
      },
    })
  }
}

function localPackageSpecifier(packageName) {
  return `file:vendor-packages/${packageName.replace("@pdpp/", "")}`
}

function createStagedPackageJson(projectRoot, stageRoot) {
  const riPackage = JSON.parse(
    readFileSync(
      join(projectRoot, "reference-implementation", "package.json"),
      "utf8"
    )
  )
  const dependencies = {
    ...riPackage.dependencies,
    ...riPackage.optionalDependencies,
  }
  const rootPackage = JSON.parse(
    readFileSync(join(projectRoot, "package.json"), "utf8")
  )
  dependencies.tsx = rootPackage.devDependencies?.tsx || "^4.23.13"
  // Workspace-relative archives move one directory deeper in the staged runtime.
  // Archives the reference implementation takes from the repository's root
  // vendor/ folder keep that root-relative path (copyRuntimeSources copies them).
  for (const [name, specifier] of Object.entries(dependencies)) {
    const archive = /^file:(?:\.\/)?(vendor\/.*)$/.exec(specifier)?.[1]
    if (archive) dependencies[name] = `file:reference-implementation/${archive}`
    const rootArchive = rootVendorArchive(specifier)
    if (rootArchive) dependencies[name] = `file:${rootArchive}`
  }
  // A dev dependency of the reference implementation that the runtime still
  // loads: connector manifests and the conformance roster that lets the owner
  // add a browser-bound account.
  dependencies["@pdpp/polyfill-connectors"] =
    "file:reference-implementation/vendor/pdpp-polyfill-connectors-0.0.1.tgz"
  for (const [packageName] of LOCAL_PACKAGES) {
    dependencies[packageName] = localPackageSpecifier(packageName)
  }
  return {
    name: "pdpp-reference-stack-ri-runtime",
    private: true,
    type: "module",
    engines: { node: ">=22.14.0 <24" },
    dependencies,
  }
}

// A reference-implementation dependency on a tarball in the root vendor/ folder.
function rootVendorArchive(specifier) {
  return /^file:\.\.\/(vendor\/[^/]+\.tgz)$/.exec(specifier)?.[1]
}

function rootVendorArchives(projectRoot) {
  const packageFile = join(projectRoot, "reference-implementation", "package.json")
  if (!existsSync(packageFile)) return []
  const riPackage = JSON.parse(readFileSync(packageFile, "utf8"))
  return Object.values({
    ...riPackage.dependencies,
    ...riPackage.optionalDependencies,
  })
    .map(rootVendorArchive)
    .filter(Boolean)
}

function copyRuntimeSources(projectRoot, stageRoot) {
  copyTree(
    join(projectRoot, "reference-implementation"),
    join(stageRoot, "reference-implementation")
  )
  for (const rootArchive of rootVendorArchives(projectRoot)) {
    mkdirSync(join(stageRoot, "vendor"), { recursive: true })
    copyFileSync(join(projectRoot, rootArchive), join(stageRoot, rootArchive))
  }
  for (const [, sourceRelativePath] of LOCAL_PACKAGES) {
    const source = join(projectRoot, sourceRelativePath)
    const destination = join(
      stageRoot,
      "vendor-packages",
      JSON.parse(
        readFileSync(join(source, "package.json"), "utf8")
      ).name.replace("@pdpp/", "")
    )
    copyTree(source, destination)
  }
}

// better-sqlite3 and better-sqlite3-multiple-ciphers each ship a prebuilds/
// directory with every platform's binary. Rebuilding better-sqlite3 from
// source below (npm rebuild) only adds the current platform's build/Release
// output — it does not delete the package's own shipped prebuilds/, which is
// where the foreign-platform artifacts actually sit (sqlite-vec is not
// affected: its per-platform builds are separate npm packages, e.g.
// sqlite-vec-linux-x64, so npm never installs a musl one on this host).
// Tauri's Linux AppImage bundler (linuxdeploy) walks the ELF dependencies of
// every staged .node file and hard-fails the whole bundle on a musl
// prebuild's unresolvable libc.musl-x86_64.so.1 reference, even though
// nothing loads that file on this glibc target. Delete every prebuild
// except the one this staged tree will actually run.
const PACKAGES_WITH_PLATFORM_PREBUILDS = [
  "better-sqlite3",
  "better-sqlite3-multiple-ciphers",
]

export function pruneForeignPlatformPrebuilds(
  stageRoot,
  { platform = process.platform, arch = process.arch } = {}
) {
  const keep = `${platform}-${arch}.node`
  for (const packageName of PACKAGES_WITH_PLATFORM_PREBUILDS) {
    const prebuildsDir = join(
      stageRoot,
      "node_modules",
      packageName,
      "prebuilds"
    )
    if (!existsSync(prebuildsDir)) continue
    for (const entry of readdirSync(prebuildsDir)) {
      if (entry !== keep) rmSync(join(prebuildsDir, entry), { force: true })
    }
  }

  // The napi-rs canvas package includes both glibc and musl addons for the
  // current Linux architecture. linuxdeploy treats the musl addon as a Linux
  // ELF and fails when ldd cannot resolve its musl loader on our glibc target.
  // The matching GNU addon is the one loaded by the shipped Linux runtime.
  if (platform === "linux") {
    rmSync(
      join(stageRoot, "node_modules", "@napi-rs", `canvas-linux-${arch}-musl`),
      { force: true, recursive: true }
    )
  }

  // onnxruntime-node ships the binaries of every system in one package, and
  // only this one can be loaded. Nothing in the staged tree loads
  // onnxruntime-web: it is a dependency of @huggingface/transformers for
  // browsers, and that package's Node build never imports it.
  rmSync(join(stageRoot, "node_modules", "onnxruntime-web"), {
    force: true,
    recursive: true,
  })
  const napiRoot = join(stageRoot, "node_modules", "onnxruntime-node", "bin")
  if (!existsSync(napiRoot)) return
  for (const napiVersion of readdirSync(napiRoot)) {
    const versionRoot = join(napiRoot, napiVersion)
    if (!statSync(versionRoot).isDirectory()) continue
    for (const runtimePlatform of readdirSync(versionRoot)) {
      const platformRoot = join(versionRoot, runtimePlatform)
      if (!statSync(platformRoot).isDirectory()) continue
      if (runtimePlatform !== platform) {
        rmSync(platformRoot, { force: true, recursive: true })
        continue
      }
      for (const runtimeArch of readdirSync(platformRoot)) {
        if (runtimeArch !== arch) {
          rmSync(join(platformRoot, runtimeArch), {
            force: true,
            recursive: true,
          })
        }
      }
    }
  }
}

// npm installs every optional platform package whose os/cpu match, even when
// its package.json "libc" field names another C library (for example
// @img/sharp-linuxmusl-x64 and @napi-rs/canvas-linux-x64-musl on a glibc
// host). linuxdeploy then fails the AppImage on the unresolvable
// libc.musl-x86_64.so.1 reference, as with the better-sqlite3 prebuilds above.
// Delete top-level packages that declare a libc other than the host's.
function hostLibc() {
  if (process.platform !== "linux") return null
  return process.report.getReport().header.glibcVersionRuntime
    ? "glibc"
    : "musl"
}

export function pruneForeignLibcPackages(stageRoot, libc = hostLibc()) {
  if (!libc) return
  const nodeModules = join(stageRoot, "node_modules")
  if (!existsSync(nodeModules)) return
  const packageDirs = []
  for (const entry of readdirSync(nodeModules)) {
    if (!entry.startsWith("@")) {
      packageDirs.push(join(nodeModules, entry))
      continue
    }
    for (const scoped of readdirSync(join(nodeModules, entry))) {
      packageDirs.push(join(nodeModules, entry, scoped))
    }
  }
  for (const packageDir of packageDirs) {
    const manifestPath = join(packageDir, "package.json")
    if (!existsSync(manifestPath)) continue
    const declared = JSON.parse(readFileSync(manifestPath, "utf8")).libc
    if (Array.isArray(declared) && !declared.includes(libc)) {
      rmSync(packageDir, { recursive: true, force: true })
    }
  }
}

// Packages rebuilt from source for the bundled Node. Building them takes over a
// minute on Windows; NATIVE_REBUILD_CACHE_DIR names a directory that keeps the
// rebuilt packages, keyed by their installed versions, the Node version they
// target, and this platform, so an unchanged set is copied instead of rebuilt.
// The name avoids the PDPP_ prefix: the Console stack hashes PDPP_* variables
// into its inputs, and this one is set only while staging.
export const REBUILT_PACKAGES = ["better-sqlite3", "sqlite-vec", "patchright", "patchright-core"]

export function rebuiltPackagesKey(stageRoot, target) {
  const versions = REBUILT_PACKAGES.map((name) => {
    const manifest = join(stageRoot, "node_modules", name, "package.json")
    return [name, existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).version : null]
  })
  return createHash("sha256")
    .update(JSON.stringify({ versions, target, platform: process.platform, arch: process.arch }))
    .digest("hex")
    .slice(0, 32)
}

function copyRebuiltPackages(fromModules, toModules) {
  for (const name of REBUILT_PACKAGES) {
    const from = join(fromModules, name)
    if (!existsSync(from)) continue
    const to = join(toModules, name)
    rmSync(to, { recursive: true, force: true })
    mkdirSync(dirname(to), { recursive: true })
    cpSync(from, to, { recursive: true, verbatimSymlinks: true })
  }
}

// The stage is its own pnpm project, not a workspace member, so it carries the
// settings the workspace gives the real install:
//  - nodeLinker hoisted: a flat node_modules of real directories, as npm laid
//    out. The bundler copies the tree into the app and the layout code below
//    (prunes, native paths, the no-symlink check) reads node_modules/<name>.
//  - the workspace overrides, so a pinned transitive range stays pinned.
//  - every local package overridden to its staged copy. Vendored tarballs and
//    packages name each other loosely (`*`), and with no workspace to link
//    them, pnpm would fetch the published copy of the same name instead.
//  - the install scripts the rebuild step runs on purpose (REBUILT_PACKAGES); the
//    install itself runs with --ignore-scripts.
//  - the workspace's patches, copied to the same relative path. An override can
//    give a package a version that it only works with after its patch, so one
//    without the other ships a broken package.
//  - the workspace's release-age policy. The stage installs from the
//    workspace's lock, so it must accept and refuse the same packages; without
//    the named exclusions a package the workspace allows on purpose is refused.
const RELEASE_AGE_SETTINGS = [
  "minimumReleaseAge",
  "minimumReleaseAgeExclude",
  "minimumReleaseAgeStrict",
]

function workspacePatches(projectRoot) {
  const workspace = load(
    readFileSync(join(projectRoot, "pnpm-workspace.yaml"), "utf8")
  )
  return workspace.patchedDependencies ?? {}
}

export function createStagedWorkspaceYaml(projectRoot) {
  const workspace = load(
    readFileSync(join(projectRoot, "pnpm-workspace.yaml"), "utf8")
  )
  return dump({
    ...Object.fromEntries(
      RELEASE_AGE_SETTINGS.filter(key => workspace[key] !== undefined).map(
        key => [key, workspace[key]]
      )
    ),
    packages: ["."],
    nodeLinker: "hoisted",
    overrides: {
      ...workspace.overrides,
      ...Object.fromEntries(
        LOCAL_PACKAGES.map(([packageName]) => [
          packageName,
          localPackageSpecifier(packageName),
        ])
      ),
    },
    ...(workspace.patchedDependencies
      ? { patchedDependencies: workspace.patchedDependencies }
      : {}),
    allowBuilds: Object.fromEntries(
      REBUILT_PACKAGES.map(packageName => [packageName, true])
    ),
  })
}

// Every package that the workspace patches must be patched in the stage too,
// with the same patch. pnpm records what it applied in the lock that it wrote:
// the hash of each patch, and that hash in the key of each patched package.
export function assertStageUsesWorkspacePatches(projectRoot, stageRoot) {
  const wanted = Object.keys(workspacePatches(projectRoot))
  if (wanted.length === 0) return
  const workspaceProject = lockProject(join(projectRoot, "pnpm-lock.yaml"))
  const stageProject = lockProject(join(stageRoot, "pnpm-lock.yaml"))
  const patchHash = project => name => {
    const entry = project.patchedDependencies?.[name]
    return typeof entry === "string" ? entry : entry?.hash
  }
  const unpatched = wanted.filter(name => {
    const hash = patchHash(stageProject)(name)
    if (!hash || hash !== patchHash(workspaceProject)(name)) return true
    // A patch may name one version (`name@1.2.3`) or all of them (`name`).
    const namesVersion = name.lastIndexOf("@") > 0
    const installed = Object.keys(stageProject.snapshots ?? {}).filter(key =>
      namesVersion ? key.split("(")[0] === name : key.startsWith(`${name}@`)
    )
    return (
      installed.length === 0 ||
      installed.some(key => !key.includes(`(patch_hash=${hash})`))
    )
  })
  if (unpatched.length > 0) {
    fail(
      `the staged install is missing patches that the workspace applies: ${unpatched.join(", ")}`
    )
  }
}

// The app unpacks every connector with this reader. Read a real package archive
// with the staged copy, on the staged Node: the repository's own tests run the
// workspace's copy, which can be a different one.
const CONNECTOR_TOOLS = "@opendatalabs/data-connectors-tools"
export function assertConnectorArchiveReader(stageRoot, nodeBinary) {
  const { dependencies = {} } = JSON.parse(
    readFileSync(join(stageRoot, "package.json"), "utf8")
  )
  const archive = /^file:(.+\.tgz)$/.exec(dependencies[CONNECTOR_TOOLS] ?? "")?.[1]
  if (!archive) return
  const result = spawnSync(
    resolve(nodeBinary),
    [
      "--input-type=module",
      "-e",
      `import { readFileSync } from "node:fs"
const core = import.meta.resolve(${JSON.stringify(`${CONNECTOR_TOOLS}/installer-core`)})
const { readTarGzEntries } = await import(new URL("tar-stream.mjs", core))
const entries = await readTarGzEntries(readFileSync(${JSON.stringify(archive)}), { maxUnpackedBytes: 64 * 1024 * 1024 })
const manifest = entries.find(entry => entry.path === "package/package.json")
if (JSON.parse(manifest.buffer).name !== ${JSON.stringify(CONNECTOR_TOOLS)}) throw new Error("the archive was read wrongly")`,
    ],
    { cwd: stageRoot, encoding: "utf8", timeout: 60_000 }
  )
  if (result.error || result.status !== 0) {
    const detail = (result.error?.message || result.stderr || result.stdout || "").trim()
    fail(`the staged app cannot unpack a connector: ${detail}`)
  }
}

// pnpm writes the pinned pnpm's own packages as a first YAML document, ahead
// of the project's. Only the project's document describes what the install
// resolved, so read the last one: a package in the pinned pnpm's document is
// not one the project locks.
function resolutionId(resolution) {
  return (
    resolution?.integrity ??
    resolution?.tarball ??
    JSON.stringify(resolution ?? null)
  )
}

function lockProject(lockPath) {
  return loadAll(readFileSync(lockPath, "utf8")).at(-1) ?? {}
}

function lockedPackages(project) {
  return new Map(
    Object.entries(project.packages ?? {}).map(([key, entry]) => [
      key,
      resolutionId(entry?.resolution),
    ])
  )
}

// The packages (name@version, no peer suffix) that the runtime's importers
// reach in the workspace lock, at any depth. The workspace lock pins one
// version of a name per importer, so a version only another importer (the
// console, say) pins is not one the reference implementation pinned.
function reachableKeys(project, roots) {
  const importers = project.importers ?? {}
  const reached = new Set()
  const queue = []
  const reach = (name, version) => {
    if (typeof version !== "string" || version.startsWith("link:")) return
    // pnpm's rule for a lock reference: it names an aliased package in full only
    // when an "@" comes before any ":". A git+ssh address has its "@" after one.
    const base = version.replace(/\(.*$/, "")
    const at = base.indexOf("@")
    const colon = base.indexOf(":")
    const aliased = at !== -1 && (colon === -1 || at < colon)
    const key = aliased ? version : `${name}@${version}`
    if (!reached.has(key)) {
      reached.add(key)
      queue.push(key)
    }
  }
  for (const [importer, names] of roots) {
    const entry = importers[importer]
    if (!entry) {
      fail(`the workspace pnpm-lock.yaml has no importer named ${importer}`)
    }
    for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
      for (const [name, locked] of Object.entries(entry[section] ?? {})) {
        if (!names || names.includes(name)) reach(name, locked?.version)
      }
    }
  }
  for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
    const snapshot = project.snapshots?.[key]
    for (const section of ["dependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries(snapshot?.[section] ?? {})) {
        reach(name, version)
      }
    }
  }
  return new Set([...reached].map(key => key.replace(/\(.*$/, "")))
}

// The stage resolves with pnpm, seeded by the workspace lockfile, so it keeps
// the workspace's versions only as long as pnpm finds each one in that seed.
// Check, rather than trust, that nothing came from a new resolution: every
// registry package the stage locked must be one the reference implementation
// (plus the root's tsx) reaches in the workspace lock, at the same integrity.
export function assertStageUsesWorkspaceLock(projectRoot, stageRoot) {
  const workspaceProject = lockProject(join(projectRoot, "pnpm-lock.yaml"))
  const reachable = reachableKeys(workspaceProject, [
    ["reference-implementation", null],
    [".", ["tsx"]],
  ])
  const workspace = new Map(
    [...lockedPackages(workspaceProject)].filter(([key]) => reachable.has(key))
  )
  const localKeys = LOCAL_PACKAGES.map(([packageName]) =>
    localPackageSpecifier(packageName)
  )
  const unpinned = [
    ...lockedPackages(lockProject(join(stageRoot, "pnpm-lock.yaml"))),
  ]
    .filter(([key]) => !localKeys.some(local => key.endsWith(`@${local}`)))
    .flatMap(([key, resolution]) => {
      if (!workspace.has(key)) return [key]
      return workspace.get(key) === resolution
        ? []
        : [`${key} (resolved to ${resolution}; the workspace lock pins ${workspace.get(key)})`]
    })
  if (unpinned.length > 0) {
    fail(
      `the staged install resolved packages the workspace pnpm-lock.yaml does not pin: ${unpinned.join(", ")}`
    )
  }
}

export function installStagedDependencies(projectRoot, stageRoot, nodeBinary) {
  writeFileSync(
    join(stageRoot, "package.json"),
    `${JSON.stringify(createStagedPackageJson(projectRoot, stageRoot), null, 2)}\n`
  )
  writeFileSync(
    join(stageRoot, "pnpm-workspace.yaml"),
    createStagedWorkspaceYaml(projectRoot)
  )
  // Seed the stage with the workspace's already-resolved versions instead of
  // letting pnpm re-resolve semver ranges against the live registry: the
  // cache's source-input hash does not otherwise change when a transitive
  // dependency publishes a new version matching an existing range.
  copyFileSync(
    join(projectRoot, "pnpm-lock.yaml"),
    join(stageRoot, "pnpm-lock.yaml")
  )
  for (const patch of Object.values(workspacePatches(projectRoot))) {
    mkdirSync(dirname(join(stageRoot, patch)), { recursive: true })
    copyFileSync(join(projectRoot, patch), join(stageRoot, patch))
  }
  const scriptEnv = {
    ...process.env,
    PATCHRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
  }
  // --no-frozen-lockfile: the seed is the workspace's lock, which does not
  // describe this project, so the install has to write its own. CI otherwise
  // defaults to a frozen install and would refuse.
  runPnpm(
    nodeBinary,
    ["install", "--no-frozen-lockfile", "--prod", "--ignore-scripts"],
    { cwd: stageRoot, env: scriptEnv }
  )
  assertStageUsesWorkspaceLock(projectRoot, stageRoot)
  assertStageUsesWorkspacePatches(projectRoot, stageRoot)
  const target = process.env.PDPP_NODE_VERSION || nodeVersion(nodeBinary)
  const cacheRoot = process.env.NATIVE_REBUILD_CACHE_DIR
  const cached = cacheRoot
    ? join(cacheRoot, rebuiltPackagesKey(stageRoot, target))
    : null
  if (cached) pruneOtherRebuildSets(cacheRoot, cached)
  if (cached && existsSync(join(cached, ".complete"))) {
    console.log(`[ensure-reference-stack] Reusing rebuilt native packages from ${cached}`)
    copyRebuiltPackages(cached, join(stageRoot, "node_modules"))
  } else {
    runPnpm(nodeBinary, ["rebuild", ...REBUILT_PACKAGES], {
      cwd: stageRoot,
      env: {
        ...scriptEnv,
        npm_config_build_from_source: "true",
        npm_config_runtime: "node",
        npm_config_target: target,
      },
    })
    if (cached) {
      rmSync(cached, { recursive: true, force: true })
      copyRebuiltPackages(join(stageRoot, "node_modules"), cached)
      writeFileSync(join(cached, ".complete"), "")
    }
  }
  removePnpmInstallState(stageRoot)
  pruneForeignPlatformPrebuilds(stageRoot)
  pruneForeignLibcPackages(stageRoot)
}

// pnpm leaves bookkeeping in node_modules: an install timestamp, the absolute
// path of the store it linked from, and a copy of the lockfile. None of it is
// needed to run the staged tree, it would make two builds of the same sources
// hash differently, and the store path would ship inside the app.
export function removePnpmInstallState(stageRoot) {
  for (const name of [".modules.yaml", ".pnpm", ".pnpm-workspace-state-v1.json"]) {
    rmSync(join(stageRoot, "node_modules", name), { force: true, recursive: true })
  }
}

// A restore by prefix brings back older sets too; keep only the one this build
// uses, so the saved cache does not grow with every version change.
function pruneOtherRebuildSets(cacheRoot, keep) {
  if (!existsSync(cacheRoot)) return
  for (const entry of readdirSync(cacheRoot)) {
    const path = join(cacheRoot, entry)
    if (path !== keep) rmSync(path, { recursive: true, force: true })
  }
}

function nodeVersion(nodeBinary) {
  const output = run(nodeBinary, ["-p", "process.versions.node"], {
    stdio: "pipe",
  })
  return output.trim()
}

function nodeAbi(nodeBinary) {
  const output = run(nodeBinary, ["-p", "process.versions.modules"], {
    stdio: "pipe",
  })
  return output.trim()
}

// How the app loads server code. launch.mjs passes these to the server's
// node, and the vendored-import check passes the same ones, so a package
// that loads in the check loads in the app. tsx strips types under
// node_modules, which plain Node refuses.
export const SERVER_LOADER_ARGS = ["--import", "tsx"]

export function launchScript() {
  return `#!/usr/bin/env node
import { mkdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"

console.info("[reference-implementation] launch entry started")
const root = dirname(fileURLToPath(import.meta.url))
const dataDir = resolve(process.env.PDPP_DATA_DIR || process.env.PDPP_REFERENCE_DATA_DIR || join(root, "data"))
const dbPath = resolve(process.env.PDPP_DB_PATH || join(dataDir, "pdpp.sqlite"))
mkdirSync(dataDir, { recursive: true })
const serverArgs = [
  "--import",
  new URL("./parent-lifeline.mjs", import.meta.url).href,
  ...${JSON.stringify(SERVER_LOADER_ARGS)},
  "reference-implementation/server/index.ts",
]
const serverEnv = {
  ...process.env,
  PDPP_LAUNCHER_PID: String(process.pid),
  NODE_ENV: "production",
  AS_PORT: process.env.AS_PORT || "0",
  RS_PORT: process.env.RS_PORT || "0",
  PDPP_DB_PATH: dbPath,
  PDPP_BIND_HOST: process.env.PDPP_BIND_HOST || "127.0.0.1",
  PDPP_EMBEDDING_DOWNLOAD_ALLOWED: process.env.PDPP_EMBEDDING_DOWNLOAD_ALLOWED || "0",
  PATCHRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
}

// On Linux the desktop app arms PR_SET_PDEATHSIG on this launcher only, and
// the kernel does not carry that signal to a forked grandchild. Replace this
// process with the server instead of forking it: the pid, the process group
// and the armed signal all stay with the server. Without execve (older Node,
// macOS, Windows) fall back to the forwarding parent below.
if (process.platform === "linux" && typeof process.execve === "function") {
  try {
    process.chdir(root)
    process.execve(process.execPath, [process.execPath, ...serverArgs], serverEnv)
  } catch (error) {
    console.error("[reference-implementation] execve failed, forking instead:", error)
  }
}

const child = spawn(process.execPath, serverArgs, {
  cwd: root,
  env: serverEnv,
  stdio: "inherit",
})

let stopping = false
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (stopping) return
    stopping = true
    child.kill(signal)
  })
}
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 1)
})
`
}

export function writeLaunchScript(stageRoot) {
  const launcherPath = join(stageRoot, "launch.mjs")
  writeFileSync(launcherPath, launchScript(), { mode: 0o755 })
  copyFileSync(PARENT_LIFELINE_SOURCE, join(stageRoot, "parent-lifeline.mjs"))
}

// The wrapper and the native optional dependency must travel together. This
// checks the staged target, not a developer's ambient node_modules.
export function assertBundledNgrok(stageRoot, { platform = process.platform, arch = process.arch, libc = hostLibc() } = {}) {
  const suffix = platform === "linux" ? `-${libc === "musl" ? "musl" : "gnu"}` : platform === "win32" ? "-msvc" : ""
  const native = `@ngrok/ngrok-${platform}-${arch}${suffix}`
  for (const name of ["@ngrok/ngrok", native]) {
    const directory = join(stageRoot, "node_modules", name)
    const manifestPath = join(directory, "package.json")
    if (!existsSync(manifestPath)) fail(`ngrok package ${name} is missing from the staged dependency tree`)
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    if (manifest.name !== name || manifest.version !== "1.7.0" ||
        !existsSync(join(directory, manifest.main || "index.js"))) {
      fail(`ngrok package ${name} is incomplete or has the wrong version`)
    }
  }
}

function assertNativeFiles(stageRoot) {
  assertBundledNgrok(stageRoot)
  for (const [name, relativePath] of Object.entries(
    nativeArtifactPaths(stageRoot)
  )) {
    if (!existsSync(join(stageRoot, relativePath))) {
      fail(`native module ${name} is missing at ${relativePath}`)
    }
  }
  if (
    !existsSync(join(stageRoot, "node_modules", "patchright", "package.json"))
  ) {
    fail("Patchright is missing from the staged dependency tree")
  }
}

export function buildManifest({
  projectRoot,
  stageRoot,
  nodeBinary,
  target,
  profile,
}) {
  const lockPath = join(projectRoot, "pnpm-lock.yaml")
  const version = nodeVersion(nodeBinary)
  const nativePaths = nativeArtifactPaths(stageRoot)
  return {
    schemaVersion: 1,
    target: manifestTarget(target),
    profile: manifestProfile(profile),
    node: {
      abi: nodeAbi(nodeBinary),
      version,
    },
    dependencyLock: {
      path: "source-pnpm-lock.yaml",
      sha256: sha256(lockPath),
    },
    inputs: { sha256: sourceInputHash(projectRoot) },
    embedding: {
      downloadAllowed: false,
      model: "lexical-only-until-a-model-is-bundled-or-cached",
    },
    nativeModules: Object.fromEntries(
      Object.entries(nativePaths).map(([name, relativePath]) => [
        name,
        {
          abi: nodeAbi(nodeBinary),
          path: relativePath,
          sha256: sha256(join(stageRoot, relativePath)),
        },
      ])
    ),
    files: stagedFileHashes(stageRoot),
  }
}

function verifyVendoredPackages(stageRoot, nodeBinary, importTimeoutMs) {
  const packageJson = JSON.parse(
    readFileSync(join(stageRoot, "package.json"), "utf8")
  )
  const vendoredDependencies = Object.entries(
    packageJson.dependencies || {}
  ).filter(
    ([, specifier]) =>
      typeof specifier === "string" &&
      specifier.startsWith("file:vendor-packages/")
  )

  if (vendoredDependencies.length === 0) return

  const temporaryParent = join(homedir(), ".tmp")
  mkdirSync(temporaryParent, { recursive: true })
  const isolatedRoot = mkdtempSync(join(temporaryParent, "pdpp-import-check-"))
  try {
    // Node searches ancestor node_modules and legacy home directories for CommonJS.
    // Refuse a temporary location with an ambient dependency tree.
    for (let dir = realpathSync(isolatedRoot); ; dir = dirname(dir)) {
      if (existsSync(join(dir, "node_modules"))) {
        fail(`temporary import check has an ambient node_modules: ${dir}`)
      }
      if (dirname(dir) === dir) break
    }
    assertNoSymlinks(stageRoot)
    const isolatedStage = join(isolatedRoot, "stage")
    cpSync(stageRoot, isolatedStage, { recursive: true })
    for (const [name] of vendoredDependencies) {
      const packageJsonPath = join(
        stageRoot,
        "node_modules",
        name,
        "package.json"
      )
      if (!existsSync(packageJsonPath)) {
        fail(
          `vendored dependency ${name} is missing at ${relative(stageRoot, packageJsonPath)}`
        )
      }

      const result = spawnSync(
        resolve(nodeBinary),
        [
          ...SERVER_LOADER_ARGS,
          "--input-type=module",
          "-e",
          `await import(${JSON.stringify(name)})`,
        ],
        {
          cwd: isolatedStage,
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: isolatedRoot,
            USERPROFILE: isolatedRoot,
            NODE_PATH: "",
            NODE_OPTIONS: "",
          },
          timeout: importTimeoutMs,
        }
      )
      const detail = (
        result.stderr ||
        result.stdout ||
        result.error?.message ||
        ""
      ).trim()
      if (result.error?.code === "ETIMEDOUT") {
        fail(
          `vendored dependency ${name} timed out while importing after ${importTimeoutMs} ms (signal ${result.signal || "unknown"})`
        )
      }
      if (result.error || result.status !== 0) {
        fail(
          `vendored dependency ${name} failed to import${detail ? `: ${detail}` : ` with status ${result.status}`}`
        )
      }
    }
  } finally {
    rmSync(isolatedRoot, { recursive: true, force: true })
  }
}

export function verifyReferenceStackRoot(
  stageRoot,
  nodeBinary = process.execPath,
  importTimeoutMs = 60_000
) {
  const requiredPaths = [
    "package.json",
    "launch.mjs",
    "parent-lifeline.mjs",
    "manifest.json",
    "reference-implementation/scripts/is-main-module.js",
    "reference-implementation/connector-dependency-loader.mjs",
    "reference-implementation/connector-dependency-loader-bootstrap.mjs",
    "reference-implementation/server/index.ts",
    "node_modules/tsx/package.json",
    "node_modules/patchright/package.json",
    ...Object.values(nativeArtifactPaths(stageRoot)),
  ]
  const missing = requiredPaths.filter(
    path => !existsSync(join(stageRoot, path))
  )
  if (missing.length > 0) fail(`staged RI is incomplete: ${missing.join(", ")}`)
  const manifest = JSON.parse(
    readFileSync(join(stageRoot, "manifest.json"), "utf8")
  )
  const actualFiles = stagedFileHashes(stageRoot)
  if (JSON.stringify(manifest.files) !== JSON.stringify(actualFiles)) {
    fail("manifest file hashes do not match the staged root")
  }
  verifyVendoredPackages(stageRoot, nodeBinary, importTimeoutMs)
  return manifest
}

function matchesReferenceGeneration(existingRoot, candidateRoot, nodeBinary) {
  try {
    assertNoSymlinks(existingRoot)
    assertNoSymlinks(candidateRoot)
    const existingManifest = verifyReferenceStackRoot(existingRoot, nodeBinary)
    const candidateManifest = verifyReferenceStackRoot(
      candidateRoot,
      nodeBinary
    )
    return JSON.stringify(existingManifest) === JSON.stringify(candidateManifest)
  } catch {
    return false
  }
}

export function stageReferenceStack({
  projectRoot = DEFAULT_PROJECT_ROOT,
  outputRoot,
  nodeBinary = defaultNodeBinary(projectRoot),
  target,
  profile,
  requireCurrent = false,
} = {}) {
  const resolvedProjectRoot = resolve(projectRoot)
  const resolvedTarget = manifestTarget(target)
  const resolvedProfile = manifestProfile(profile)
  const resolvedOutputRoot = resolve(
    outputRoot || referenceStackRoot(resolvedProjectRoot, resolvedProfile)
  )
  if (
    !existsSync(
      join(
        resolvedProjectRoot,
        "reference-implementation",
        "server",
        "index.ts"
      )
    )
  ) {
    fail("reference-implementation/server/index.ts is missing")
  }
  if (!existsSync(join(resolvedProjectRoot, "pnpm-lock.yaml"))) {
    fail("pnpm-lock.yaml is required for deterministic staging")
  }

  const version = nodeVersion(nodeBinary)
  if (existsSync(join(resolvedOutputRoot, "manifest.json"))) {
    const existingManifest = JSON.parse(
      readFileSync(join(resolvedOutputRoot, "manifest.json"), "utf8")
    )
    if (
      existingManifest.target === resolvedTarget &&
      existingManifest.profile === resolvedProfile &&
      existingManifest.node?.version === version &&
      existingManifest.inputs?.sha256 === sourceInputHash(resolvedProjectRoot)
    ) {
      // Matching inputs do not prove output integrity. Do not automatically
      // replace corrupt output: a live process may still be reading it.
      try {
        verifyReferenceStackRoot(resolvedOutputRoot, nodeBinary)
      } catch (error) {
        fail(
          `staged root at ${resolvedOutputRoot} matches the expected build but failed integrity verification (${error instanceof Error ? error.message : error}). Stop the app using this directory, move it aside, then rerun to restage.`
        )
      }
      console.log(
        `[ensure-reference-stack] staged root is current: ${resolvedOutputRoot}`
      )
      return {
        manifest: existingManifest,
        reused: true,
        root: resolvedOutputRoot,
      }
    }
  }

  // The caller (the release workflow) verified this root earlier in the same
  // job. Staging a new one here would ship a reference stack that no check
  // has seen, so stop instead.
  if (requireCurrent) {
    fail(
      `staged root at ${resolvedOutputRoot} no longer matches the build verified earlier in this job; refusing to restage it. Unset PDPP_REUSE_STAGED_STACKS to restage.`
    )
  }

  ensureHostDependencies(resolvedProjectRoot, nodeBinary)
  buildWorkspacePackages(resolvedProjectRoot, nodeBinary)

  const parent = dirname(resolvedOutputRoot)
  const temporaryRoot = join(parent, `.ri-staging-${process.pid}`)
  rmSync(temporaryRoot, { force: true, recursive: true })
  mkdirSync(temporaryRoot, { recursive: true })
  try {
    copyRuntimeSources(resolvedProjectRoot, temporaryRoot)
    copyFileSync(
      join(resolvedProjectRoot, "pnpm-lock.yaml"),
      join(temporaryRoot, "source-pnpm-lock.yaml")
    )
    for (const relativePath of RI_PACKAGE_FILES) {
      if (!existsSync(join(resolvedProjectRoot, relativePath)))
        fail(`missing ${relativePath}`)
    }
    installStagedDependencies(resolvedProjectRoot, temporaryRoot, nodeBinary)
    writeLaunchScript(temporaryRoot)
    assertNativeFiles(temporaryRoot)
    assertConnectorArchiveReader(temporaryRoot, nodeBinary)
    const manifest = buildManifest({
      nodeBinary,
      profile: resolvedProfile,
      projectRoot: resolvedProjectRoot,
      stageRoot: temporaryRoot,
      target,
    })
    writeFileSync(
      join(temporaryRoot, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`
    )
    // Land this build in its deterministic immutable generation directory.
    // Reuse an existing directory only after its manifest and file hashes
    // match this candidate; never replace a possibly live generation.
    mkdirSync(parent, { recursive: true })
    // Source identity alone is not a generation identity: native modules,
    // Node ABI, profile, and target are part of the manifest too. Name the
    // immutable directory from the complete artifact description so builds
    // with identical source but different outputs never collide.
    const generationRoot = join(
      parent,
      `ri-${referenceGenerationId(manifest)}`
    )
    const generationCandidate = join(parent, `.ri-generation-${process.pid}`)
    rmSync(generationCandidate, { force: true, recursive: true })
    copyDereferencedTree(temporaryRoot, generationCandidate)
    assertNoSymlinks(generationCandidate)
    verifyReferenceStackRoot(generationCandidate, nodeBinary)
    const generationsMatch = (existingRoot, candidateRoot) =>
      matchesReferenceGeneration(existingRoot, candidateRoot, nodeBinary)
    installStageGeneration(
      generationRoot,
      generationCandidate,
      generationsMatch,
    )
    assertNoSymlinks(generationRoot)
    verifyReferenceStackRoot(generationRoot, nodeBinary)
    publishStageGeneration(
      resolvedOutputRoot,
      generationRoot,
      generationsMatch,
    )
    collectOldStageGenerations(parent, "ri", KEEP_GENERATIONS)
    return { manifest, reused: false, root: resolvedOutputRoot }
  } finally {
    rmSync(join(parent, `.ri-generation-${process.pid}`), {
      force: true,
      recursive: true,
    })
    rmSync(temporaryRoot, { force: true, recursive: true })
  }
}

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index + 1]
    if (argv[index] === "--project-root") options.projectRoot = value
    else if (argv[index] === "--output-root") options.outputRoot = value
    else if (argv[index] === "--node-binary") options.nodeBinary = value
    else if (argv[index] === "--target") options.target = value
    else if (argv[index] === "--profile") options.profile = value
    else fail(`unknown argument: ${argv[index]}`)
    index += 1
  }
  return options
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    const result = stageReferenceStack({
      ...parseArgs(process.argv.slice(2)),
      requireCurrent: reuseStagedStacksRequested(),
    })
    console.log(
      result.reused
        ? `[ensure-reference-stack] staged root is current: ${result.root}`
        : `[ensure-reference-stack] staged ${result.root}`
    )
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
