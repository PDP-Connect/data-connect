#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { spawnSync } from "node:child_process"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { assertStagedConsoleConnectors } from "./check-staged-console-connectors.mjs"
import { isMainModule } from "./is-main-module.js"
import { pnpmCommand } from "./pnpm-command.js"
import {
  KEEP_GENERATIONS,
  collectOldStageGenerations,
  REUSE_STAGED_STACKS_ENV,
  findProcessesUsingDirectory,
  installStageGeneration,
  publishStageGeneration,
  reuseStagedStacksRequested,
} from "./stage-generations.js"

const ROOT = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = dirname(ROOT)
const PARENT_LIFELINE_SOURCE = join(ROOT, "parent-lifeline.mjs")
const DEFAULT_PROFILE = "release"
const STAGE_DIRECTORY = ["src-tauri", "target", "reference-stack", "console"]
// Last segment of STAGE_DIRECTORY, reused to name this build's immutable
// generation directory (`console-<id>`) beside the stable `console` path.
const CONSOLE_STAGE_NAME = STAGE_DIRECTORY[STAGE_DIRECTORY.length - 1]

// The console reads connector manifest JSON from this package's installed
// layout via dynamic fs paths (readdir over a resolved package root), not a
// static import, so Next's standalone output tracer never bundles it. Copy
// it into the staged node_modules explicitly so the packaged app is
// self-contained and does not need a monorepo checkout to find manifests.
const CONNECTOR_MANIFEST_PACKAGE = "@pdpp/polyfill-connectors"

// resolve-connector-icon-simple-icons.ts reads this package the same way —
// dynamic fs paths against a resolved install root, not a static import — so
// it hits the identical standalone-tracing gap and needs the same explicit
// copy. Icons are looked up by name once a manifest's own bundled icon is
// absent (see NOTICE for the third-party-brand posture this vendors under).
const SIMPLE_ICONS_PACKAGE = "simple-icons"

// Where an install may have put a package. pnpm links a package only into the
// workspace projects that declare it (the connector package into
// reference-implementation, simple-icons into apps/console), where npm's
// hoisting also left a copy at the root. Look in each place, root first.
const INSTALL_DIRECTORIES = [".", "apps/console", "reference-implementation"]

function installedPackageDirectory(root, packageName) {
  for (const directory of INSTALL_DIRECTORIES) {
    const candidate = join(
      root,
      directory,
      "node_modules",
      ...packageName.split("/")
    )
    // pnpm installs a package as a link into its store; stage the real directory.
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate)
  }
  return undefined
}

function stagedPackageDirectory(stagedRuntimeDirectory, packageName) {
  return join(stagedRuntimeDirectory, "node_modules", ...packageName.split("/"))
}

// The console bundles reference-implementation/server/polyfill-connectors-
// runtime.ts, which requires optional @pdpp/polyfill-connectors subpaths at
// run time. The bundle reads members of only these two: static-secret capture
// normalization and the credential probe. Both are leaf ESM files. The other
// subpaths stay unstaged and resolve to null, which the runtime module treats
// as "package absent".
const CONSOLE_CONNECTOR_PACKAGE_MODULES = [
  "src/static-secret-credential-capture.js",
  "src/credential-probe.js",
]

// These are read by the generated Next server, the console's reference proxy,
// or the imported reference-topology/auth helpers. The launcher inherits the
// complete parent environment; this list documents the supported runtime
// contract in the staged manifest.
export const CONSOLE_RUNTIME_ENV = [
  "NODE_ENV",
  "PORT",
  "HOSTNAME",
  "KEEP_ALIVE_TIMEOUT",
  "PDPP_AS_URL",
  "PDPP_RS_URL",
  "PDPP_REFERENCE_READY_FILE",
  "PDPP_REFERENCE_ORIGIN",
  "PDPP_REFERENCE_MODE",
  "AS_PUBLIC_URL",
  "RS_PUBLIC_URL",
  "PDPP_OWNER_PASSWORD",
  "PDPP_OWNER_SUBJECT_ID",
  "PDPP_ENABLE_DASHBOARD",
  "PDPP_EXPLORE_TIMELINE_DIRECTION",
  "PDPP_DCR_INITIAL_ACCESS_TOKENS",
  "PDPP_ENABLE_STREAM_PLAYGROUND",
  "PDPP_REFERENCE_REVISION",
  "PDPP_ORIGIN_PROOF_KEY",
  "PDPP_DESKTOP_LAUNCH_ID",
  "PDPP_DESKTOP_RESTART_VIA_NAVIGATION",
  "VERCEL",
]

function fail(message) {
  throw new Error(`[ensure-console-stack] ${message}`)
}

function validateProfile(profile) {
  if (typeof profile !== "string" || !/^[A-Za-z0-9._-]+$/.test(profile)) {
    fail(`invalid Tauri profile: ${JSON.stringify(profile)}`)
  }
  return profile
}

export function parseArgs(argv, env = process.env) {
  let profile = env.TAURI_PROFILE || DEFAULT_PROFILE
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === "--profile") {
      profile = argv[index + 1]
      index += 1
    } else {
      fail(`unknown argument: ${argument}`)
    }
  }
  return { profile: validateProfile(profile) }
}

function runConsoleBuild({
  projectRoot,
  spawn = spawnSync,
  env = process.env,
}) {
  const pnpm = pnpmCommand({ env })
  const result = spawn(
    pnpm.command,
    [...pnpm.args, "--dir", "apps/console", "run", "build"],
    {
      cwd: projectRoot,
      env: { ...env, NODE_ENV: "production" },
      shell: pnpm.shell,
      stdio: "inherit",
    }
  )
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    fail(`console build exited with status ${result.status ?? "unknown"}`)
  }
}

function requireDirectory(directory, label) {
  if (!existsSync(directory) || !lstatSync(directory).isDirectory()) {
    fail(`${label} is missing: ${directory}`)
  }
}

function stageConnectorManifestsPackage(root, stagedRuntimeDirectory) {
  const sourcePackageDirectory = installedPackageDirectory(
    root,
    CONNECTOR_MANIFEST_PACKAGE
  )
  requireDirectory(
    sourcePackageDirectory ?? join(root, "node_modules", CONNECTOR_MANIFEST_PACKAGE),
    "connector manifests package (@pdpp/polyfill-connectors)"
  )
  const sourceManifestsDirectory = join(sourcePackageDirectory, "manifests")
  requireDirectory(
    sourceManifestsDirectory,
    "connector manifests directory"
  )
  const targetPackageDirectory = stagedPackageDirectory(
    stagedRuntimeDirectory,
    CONNECTOR_MANIFEST_PACKAGE
  )
  mkdirSync(targetPackageDirectory, { recursive: true })
  // Stage only what connector-manifests-dir.ts needs to locate and read the
  // catalog: package.json (root detection) and manifests/ (the catalog
  // itself). The package's own node_modules/bin/connectors are for running
  // collection, not for listing the catalog, and dragging them along pulls
  // in symlinked binaries (e.g. patchright) the staging manifest hasher
  // can't walk.
  cpSync(
    join(sourcePackageDirectory, "package.json"),
    join(targetPackageDirectory, "package.json")
  )
  cpSync(sourceManifestsDirectory, join(targetPackageDirectory, "manifests"), {
    recursive: true,
  })
  // The bundled runtime also requires these modules through package.json's
  // exports map (see CONSOLE_CONNECTOR_PACKAGE_MODULES).
  for (const modulePath of CONSOLE_CONNECTOR_PACKAGE_MODULES) {
    const sourceModulePath = join(sourcePackageDirectory, modulePath)
    if (!existsSync(sourceModulePath)) {
      fail(`connector package module is missing: ${sourceModulePath}`)
    }
    const targetModulePath = join(targetPackageDirectory, modulePath)
    mkdirSync(dirname(targetModulePath), { recursive: true })
    cpSync(sourceModulePath, targetModulePath)
  }
}

function stageSimpleIconsPackage(root, stagedRuntimeDirectory) {
  const sourcePackageDirectory = installedPackageDirectory(
    root,
    SIMPLE_ICONS_PACKAGE
  )
  if (!sourcePackageDirectory) {
    // simple-icons is the layer-2 vendored-icon lookup, not a hard
    // dependency of the console booting: a manifest without a bundled icon
    // (layer 1) and no simple-icons match (layer 2) still renders the
    // deterministic Monogram (layer 3). Degrade quietly rather than failing
    // the whole stage.
    return
  }
  const targetPackageDirectory = stagedPackageDirectory(
    stagedRuntimeDirectory,
    SIMPLE_ICONS_PACKAGE
  )
  mkdirSync(targetPackageDirectory, { recursive: true })
  // Stage only what resolve-connector-icon-simple-icons.ts needs: package.json
  // (root detection), data/simple-icons.json (slug lookup), and icons/ (the
  // SVGs themselves). Skip the .mjs/.js/.d.ts module entrypoints — nothing
  // here imports simple-icons as a module.
  cpSync(
    join(sourcePackageDirectory, "package.json"),
    join(targetPackageDirectory, "package.json")
  )
  cpSync(
    join(sourcePackageDirectory, "data"),
    join(targetPackageDirectory, "data"),
    { recursive: true }
  )
  cpSync(
    join(sourcePackageDirectory, "icons"),
    join(targetPackageDirectory, "icons"),
    { recursive: true }
  )
}

function findServer(standaloneDirectory) {
  for (const candidate of ["apps/console/server.js", "server.js"]) {
    const serverPath = join(standaloneDirectory, candidate)
    if (existsSync(serverPath) && lstatSync(serverPath).isFile()) {
      return candidate
    }
  }
  fail(`Next standalone server.js was not found under ${standaloneDirectory}`)
}

/**
 * Turn the standalone output's pnpm virtual store into a flat node_modules of
 * real directories.
 *
 * Next copies the traced packages as pnpm laid them out:
 * node_modules/.pnpm/<id>/node_modules/<name>, with sibling packages and the
 * app's own node_modules entries as relative symlinks into that store. The
 * staged tree is copied into the app bundle, and every copy step here
 * (walkFiles, cpSync, the bundler) needs real files. A flat tree resolves the
 * way Node does with no links: <name> sits at node_modules/<name>.
 *
 * Flattening is only correct when each package name occurs once in the store.
 * A second version (or a different peer set) of one name would be silently
 * misresolved, so that case fails the build instead.
 */
export function flattenPnpmStore(stageRoot) {
  const storeRoot = join(stageRoot, "node_modules", ".pnpm")
  if (!existsSync(storeRoot)) return
  const removedLinks = []
  removeStoreSymlinks(stageRoot, storeRoot, removedLinks)
  const found = new Map()
  for (const idEntry of readdirSync(storeRoot, { withFileTypes: true })) {
    if (!idEntry.isDirectory()) continue
    const modules = join(storeRoot, idEntry.name, "node_modules")
    if (!existsSync(modules)) continue
    for (const entry of readdirSync(modules, { withFileTypes: true })) {
      if (!isPackageEntry(entry)) continue
      const packagePaths = entry.name.startsWith("@")
        ? readdirSync(join(modules, entry.name), { withFileTypes: true })
            .filter(isPackageEntry)
            .map((scoped) => [`${entry.name}/${scoped.name}`, join(modules, entry.name, scoped.name)])
        : [[entry.name, join(modules, entry.name)]]
      for (const [name, packagePath] of packagePaths) {
        if (lstatSync(packagePath).isSymbolicLink()) continue
        if (found.has(name)) {
          fail(
            `standalone output holds two copies of ${name} (${found.get(name)} and ${packagePath}); ` +
              "it cannot be flattened without picking one"
          )
        }
        found.set(name, packagePath)
      }
    }
  }
  // Every link into the store was removed above, so each package it named must
  // now exist as a flattened real copy. One that was not found would otherwise
  // leave the app with a require that resolves to nothing.
  for (const { linkPath, name } of removedLinks) {
    if (!found.has(name)) {
      fail(
        `${linkPath} linked to ${name} in the pnpm store, but the store holds no real copy of it to flatten`
      )
    }
  }
  const flatRoot = join(stageRoot, "node_modules")
  for (const [name, packagePath] of found) {
    const destination = join(flatRoot, name)
    if (existsSync(destination)) {
      fail(`standalone output already has node_modules/${name} beside the pnpm store`)
    }
    mkdirSync(dirname(destination), { recursive: true })
    renameSync(packagePath, destination)
  }
  rmSync(storeRoot, { force: true, recursive: true })
}

/**
 * A store package's node_modules holds the package itself as a real directory,
 * beside links to its dependencies and pnpm's own bookkeeping: `.bin` (real, one
 * per package with dependencies that ship executables), `.modules.yaml` and
 * other dot entries, and stray files. Only a real, non-dot directory is a package.
 */
function isPackageEntry(entry) {
  return entry.isDirectory() && !entry.name.startsWith(".")
}

/**
 * Remove the links that name a package: a link whose parent folder is a
 * node_modules folder, or a scope folder (@scope) in one, and that points into
 * the pnpm store. Each is recorded with the package it named. The store is not
 * entered (it is deleted once flattened) and neither are package folders, so a
 * package's own links, such as bin/foo -> ../lib/cli.js, stay. Any other link
 * stays for the stage's own check to reject.
 */
function removeStoreSymlinks(directory, storeRoot, removed) {
  const inNodeModules = basename(directory) === "node_modules"
  const inScope =
    basename(directory).startsWith("@") &&
    basename(dirname(directory)) === "node_modules"
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name)
    if (entry.isSymbolicLink()) {
      if (!inNodeModules && !inScope) continue
      const target = resolve(dirname(entryPath), readlinkSync(entryPath))
      if (target === storeRoot || target.startsWith(storeRoot + sep)) {
        // <store>/<id>/node_modules/<name...>: the package is what follows node_modules.
        const parts = relative(storeRoot, target).split(sep)
        const modulesAt = parts.indexOf("node_modules")
        const name = modulesAt === -1 ? "" : parts.slice(modulesAt + 1).join("/")
        // The link's own name is what code requires. Flattening puts the package
        // at its real name, so a link under another name (an alias) would stop
        // resolving once the link is gone.
        const linkParts = entryPath.split(sep)
        const linkName = linkParts.slice(linkParts.lastIndexOf("node_modules") + 1).join("/")
        if (name && linkName !== name) {
          fail(
            `${entryPath} is the alias ${linkName} for ${name} in the pnpm store; flattening would leave nothing at node_modules/${linkName}`
          )
        }
        if (name) removed.push({ linkPath: entryPath, name })
        rmSync(entryPath, { force: true })
      }
    } else if (entry.isDirectory()) {
      if (entryPath === storeRoot) continue
      // Inside node_modules only a scope folder can hold more package links;
      // inside a scope folder every folder is a package.
      const packageFolder = inNodeModules ? !entry.name.startsWith("@") : inScope
      if (packageFolder) continue
      removeStoreSymlinks(entryPath, storeRoot, removed)
    }
  }
}

function toPosixPath(value) {
  return value.split(sep).join("/")
}

function walkFiles(directory, prefix = "") {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort(
    (left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  )) {
    const relativePath = prefix ? join(prefix, entry.name) : entry.name
    const absolutePath = join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...walkFiles(absolutePath, relativePath))
    } else if (entry.isFile()) {
      files.push({ absolutePath, relativePath: toPosixPath(relativePath) })
    } else {
      fail(`unsupported staged entry: ${absolutePath}`)
    }
  }
  return files
}

function hashFile(filePath) {
  return `sha256:${createHash("sha256").update(readFileSync(filePath)).digest("hex")}`
}

// Everything the Console build and its staging read. It is deliberately wider
// than the Console's own tree (the bundle imports reference-implementation and
// packages sources), so an unlisted input can only cause a rebuild, never a
// stale reuse. Build output (.next, dist) and installed dependencies are left
// out: they derive from these sources and the lockfile.
const INPUT_ROOTS = ["apps/console", "reference-implementation", "packages"]
const INPUT_FILES = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "scripts/ensure-console-stack.js",
  "scripts/check-staged-console-connectors.mjs",
  "scripts/stage-generations.js",
  "scripts/parent-lifeline.mjs",
  "scripts/is-main-module.js",
]
const SKIPPED_INPUT_DIRECTORIES = new Set(["node_modules", ".next", "dist", ".turbo"])
// Gitignored files the build itself writes into the source tree. Hashing one
// would make the stage's recorded inputs differ from the tree the build leaves
// behind, so no later run could ever match.
const GENERATED_INPUT_FILES = new Set(["apps/console/next-env.d.ts"])

function inputFiles(root, directory = root, files = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort(
    (left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  )) {
    if (SKIPPED_INPUT_DIRECTORIES.has(entry.name)) continue
    const absolutePath = join(directory, entry.name)
    let stats
    try {
      stats = statSync(absolutePath)
    } catch {
      continue
    }
    if (stats.isDirectory()) inputFiles(root, absolutePath, files)
    else if (stats.isFile()) files.push(absolutePath)
  }
  return files
}

/**
 * Content hash of what the Console build reads: the sources above, the host
 * Node version, and the build-time environment Next can inline (NEXT_* and
 * PDPP_*, minus the reuse switch itself). Two equal hashes mean the same
 * inputs; the hash says nothing about the output, which is verified apart.
 */
export function consoleInputHash(projectRoot, env = process.env) {
  const root = resolve(projectRoot)
  const hash = createHash("sha256")
  const absolutePaths = [
    ...INPUT_FILES.map((file) => join(root, file)).filter((file) =>
      existsSync(file)
    ),
    ...INPUT_ROOTS.map((directory) => join(root, directory)).flatMap(
      (directory) => (existsSync(directory) ? inputFiles(directory) : [])
    ),
  ].sort()
  for (const absolutePath of absolutePaths) {
    const relativePath = toPosixPath(absolutePath.slice(root.length)).replace(/^\//, "")
    if (GENERATED_INPUT_FILES.has(relativePath)) continue
    hash.update(`/${relativePath}`)
    hash.update("\0")
    hash.update(createHash("sha256").update(readFileSync(absolutePath)).digest("hex"))
    hash.update("\n")
  }
  hash.update(`node ${process.version}\n`)
  for (const name of Object.keys(env).sort()) {
    if (name === REUSE_STAGED_STACKS_ENV) continue
    if (name === "NODE_ENV" || /^(NEXT_|PDPP_)/.test(name)) {
      hash.update(`env ${name}=${env[name]}\n`)
    }
  }
  return hash.digest("hex")
}

/** True when `directory` holds exactly the files `hashes` names, byte for byte. */
function stagedTreeMatchesHashes(directory, hashes) {
  const expectedPaths = Object.keys(hashes).sort()
  // walkFiles orders each directory by name, which is not a global sort of the
  // full paths ("a-b/x" follows "a/x" there but precedes it as a string), so
  // sort the walked paths the same way as the manifest's before comparing.
  const existingFiles = walkFiles(directory)
    .filter((file) => file.relativePath !== "manifest.json")
    .sort((left, right) =>
      left.relativePath < right.relativePath
        ? -1
        : left.relativePath > right.relativePath
          ? 1
          : 0
    )
  if (
    existingFiles.length !== expectedPaths.length ||
    existingFiles.some((file, index) => file.relativePath !== expectedPaths[index])
  ) {
    return false
  }
  return existingFiles.every(
    (file) => hashes[file.relativePath] === hashFile(file.absolutePath)
  )
}

export function writeLauncher(stageDirectory, serverRelativePath) {
  const launcher = `#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const stageDirectory = dirname(fileURLToPath(import.meta.url))
const serverPath = resolve(stageDirectory, ${JSON.stringify(serverRelativePath)})
const serverArgs = [
  "--import",
  new URL("./parent-lifeline.mjs", import.meta.url).href,
  serverPath,
]
const serverEnv = { ...process.env, NODE_ENV: "production", PDPP_LAUNCHER_PID: String(process.pid) }

// On Linux the desktop app arms PR_SET_PDEATHSIG on this launcher only, and
// the kernel does not carry that signal to a forked grandchild. Replace this
// process with the server instead of forking it: the pid, the process group
// and the armed signal all stay with the server. Without execve (older Node,
// macOS, Windows) fall back to the forwarding parent below.
if (process.platform === "linux" && typeof process.execve === "function") {
  try {
    process.chdir(dirname(serverPath))
    process.execve(process.execPath, [process.execPath, ...serverArgs], serverEnv)
  } catch (error) {
    console.error("[console] execve failed, forking instead:", error)
  }
}

const child = spawn(process.execPath, serverArgs, {
  cwd: dirname(serverPath),
  env: serverEnv,
  stdio: "inherit",
})

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => child.kill(signal))
}

child.once("error", (error) => {
  console.error(error)
  process.exitCode = 1
})
child.once("exit", (code, signal) => {
  process.exitCode = signal ? 1 : (code ?? 1)
})
`
  const launcherPath = join(stageDirectory, "launch.mjs")
  writeFileSync(launcherPath, launcher, { mode: 0o755 })
  chmodSync(launcherPath, 0o755)
  copyFileSync(PARENT_LIFELINE_SOURCE, join(stageDirectory, "parent-lifeline.mjs"))
}

function writeManifest(stageDirectory, profile, serverRelativePath, inputsHash) {
  const hashes = {}
  for (const file of walkFiles(stageDirectory)) {
    if (file.relativePath === "manifest.json") continue
    hashes[file.relativePath] = hashFile(file.absolutePath)
  }
  const manifest = {
    schemaVersion: 1,
    profile,
    launcher: "launch.mjs",
    server: toPosixPath(serverRelativePath),
    inputs: { sha256: inputsHash },
    runtimeEnv: [...CONSOLE_RUNTIME_ENV],
    hashes,
  }
  writeFileSync(
    join(stageDirectory, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`
  )
}

/** Diagnostic helper; an empty result cannot prove that a tree is unused. */
export { findProcessesUsingDirectory }

/**
 * A short, stable id for this build's content, taken from the manifest the
 * stage just wrote.
 *
 * The manifest already hashes every staged file, so the generation is
 * derived from what was actually produced rather than from a timestamp or a
 * counter: restaging identical content reuses the same generation directory
 * instead of growing a new one every rebuild, and two different builds can
 * never collide on one directory.
 */
function readGenerationId(stageDirectory) {
  const manifest = readFileSync(join(stageDirectory, "manifest.json"), "utf8")
  return createHash("sha256").update(manifest).digest("hex").slice(0, 12)
}

function matchesConsoleGeneration(existingDirectory, candidateDirectory) {
  try {
    const manifestPath = join(existingDirectory, "manifest.json")
    const candidateManifest = readFileSync(
      join(candidateDirectory, "manifest.json"),
      "utf8",
    )
    if (readFileSync(manifestPath, "utf8") !== candidateManifest) return false
    return stagedTreeMatchesHashes(
      existingDirectory,
      JSON.parse(candidateManifest).hashes,
    )
  } catch {
    return false
  }
}

/**
 * Point the stable `console` path at `generationDirectory`.
 *
 * Deliberately a real directory rather than a symlink. Verified 2026-09-21:
 * `cpSync(..., { recursive: true })` PRESERVES a symlink instead of
 * following it, and `scripts/build-prod.js` and
 * `scripts/finalize-linux-appimage.js` both copy this exact path into the
 * packaged app that way -- so a symlinked `console` would ship a dangling
 * link inside the bundle. The Tauri bundler's own `resources` glob
 * (`target/release/reference-stack/console/`) has the same requirement.
 *
 * The stable copy keeps packaging paths unchanged. Publication moves the
 * previous tree aside so current processes retain its files.
 */
function publishGeneration(targetDirectory, generationDirectory) {
  // The shared publisher moves the old stable tree aside; it does not signal
  // the process using that tree.
  publishStageGeneration(
    targetDirectory,
    generationDirectory,
    matchesConsoleGeneration,
  )
}

/** Report retained generations; cleanup waits for cross-platform ownership proof. */
export function collectOldGenerations(targetParent, keep = KEEP_GENERATIONS) {
  return collectOldStageGenerations(targetParent, CONSOLE_STAGE_NAME, keep)
}

/**
 * Checks that the stage the build is about to ship is whole: the connector
 * catalog is non-empty and the bundle resolves its connector modules.
 *
 * A staged console with an empty or missing manifest catalog is the worst
 * failure mode (a silent empty Add-source list that only surfaces as a 500
 * once the console is already running). Verify against the final
 * targetDirectory, not the pre-rename temp copy, so this also catches a
 * corrupted rename on filesystems with non-atomic directory replace semantics.
 */
function assertStagedConsole(targetDirectory, serverRelativePath) {
  const stagedManifestsDirectory = join(
    stagedPackageDirectory(
      join(targetDirectory, dirname(serverRelativePath)),
      CONNECTOR_MANIFEST_PACKAGE
    ),
    "manifests"
  )
  requireDirectory(stagedManifestsDirectory, "staged connector manifests directory")
  const stagedManifestCount = readdirSync(stagedManifestsDirectory).filter((entry) =>
    entry.endsWith(".json")
  ).length
  if (stagedManifestCount === 0) {
    fail(
      `staged connector manifests directory is empty: ${stagedManifestsDirectory}`
    )
  }
  // The same class of failure for the connector package's code: a module the
  // bundle cannot resolve inside the stage silently turns credential checks off.
  try {
    assertStagedConsoleConnectors({
      stageRoot: targetDirectory,
      serverRelativePath,
    })
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}

/**
 * The server path of the stage at `targetDirectory` when it was built from
 * exactly `inputsHash` and every staged file still matches its recorded hash;
 * otherwise null, and the caller builds.
 */
function currentStagedServer(targetDirectory, profile, inputsHash) {
  try {
    const manifest = JSON.parse(
      readFileSync(join(targetDirectory, "manifest.json"), "utf8")
    )
    if (
      manifest.schemaVersion !== 1 ||
      manifest.profile !== profile ||
      manifest.inputs?.sha256 !== inputsHash ||
      typeof manifest.server !== "string" ||
      !manifest.hashes ||
      !stagedTreeMatchesHashes(targetDirectory, manifest.hashes)
    ) {
      return null
    }
    return manifest.server
  } catch {
    return null
  }
}

export function stageConsoleStack({
  projectRoot = PROJECT_ROOT,
  profile = DEFAULT_PROFILE,
  build = true,
  reuseCurrent = false,
  spawn = spawnSync,
  env = process.env,
} = {}) {
  const root = resolve(projectRoot)
  const validatedProfile = validateProfile(profile)
  const inputsHash = consoleInputHash(root, env)
  const targetDirectory = join(
    root,
    ...STAGE_DIRECTORY.slice(0, 2),
    validatedProfile,
    ...STAGE_DIRECTORY.slice(2)
  )
  if (reuseCurrent) {
    const reusedServer = currentStagedServer(
      targetDirectory,
      validatedProfile,
      inputsHash
    )
    if (reusedServer) {
      assertStagedConsole(targetDirectory, reusedServer)
      return {
        manifestPath: join(targetDirectory, "manifest.json"),
        profile: validatedProfile,
        reused: true,
        serverPath: join(targetDirectory, reusedServer),
        stageDirectory: targetDirectory,
      }
    }
    // The caller (the release workflow) smoke-tested and verified this stage
    // earlier in the same job. Building a new one here would ship a Console
    // that no check has seen, so stop instead.
    fail(
      `staged console at ${targetDirectory} no longer matches the generation checked earlier in this job; refusing to rebuild it. Unset ${REUSE_STAGED_STACKS_ENV} to rebuild.`
    )
  }
  if (build) {
    runConsoleBuild({ projectRoot: root, spawn, env })
  }

  const consoleDirectory = join(root, "apps", "console")
  const standaloneDirectory = join(consoleDirectory, ".next", "standalone")
  const staticDirectory = join(consoleDirectory, ".next", "static")
  const publicDirectory = join(consoleDirectory, "public")
  requireDirectory(standaloneDirectory, "Next standalone output")
  requireDirectory(staticDirectory, "Next static output")
  requireDirectory(publicDirectory, "console public output")

  const serverRelativePath = findServer(standaloneDirectory)
  const runtimeRelativeDirectory = dirname(serverRelativePath)
  const targetParent = dirname(targetDirectory)
  mkdirSync(targetParent, { recursive: true })
  const temporaryDirectory = mkdtempSync(join(targetParent, ".console-stage-"))

  try {
    // verbatimSymlinks keeps each store link relative. Without it cpSync
    // rewrites the target to an absolute path in the build tree, which no
    // longer points into the copy.
    cpSync(standaloneDirectory, temporaryDirectory, {
      recursive: true,
      verbatimSymlinks: true,
    })
    flattenPnpmStore(temporaryDirectory)
    const stagedRuntimeDirectory = join(
      temporaryDirectory,
      runtimeRelativeDirectory
    )
    cpSync(staticDirectory, join(stagedRuntimeDirectory, ".next", "static"), {
      recursive: true,
    })
    cpSync(publicDirectory, join(stagedRuntimeDirectory, "public"), {
      recursive: true,
    })
    stageConnectorManifestsPackage(root, stagedRuntimeDirectory)
    stageSimpleIconsPackage(root, stagedRuntimeDirectory)
    writeLauncher(temporaryDirectory, serverRelativePath)
    writeManifest(
      temporaryDirectory,
      validatedProfile,
      serverRelativePath,
      inputsHash
    )

    // Install this build at its deterministic immutable generation path.
    // If that path already exists, reuse it only after verifying its manifest
    // and every file hash; never remove and recreate a possibly live tree.
    const generationDirectory = join(
      targetParent,
      `${CONSOLE_STAGE_NAME}-${readGenerationId(temporaryDirectory)}`
    )
    installStageGeneration(
      generationDirectory,
      temporaryDirectory,
      matchesConsoleGeneration,
    )
    publishGeneration(targetDirectory, generationDirectory)
    collectOldGenerations(targetParent, KEEP_GENERATIONS)
  } catch (error) {
    rmSync(temporaryDirectory, { force: true, recursive: true })
    throw error
  }

  assertStagedConsole(targetDirectory, serverRelativePath)

  return {
    manifestPath: join(targetDirectory, "manifest.json"),
    profile: validatedProfile,
    reused: false,
    serverPath: join(targetDirectory, serverRelativePath),
    stageDirectory: targetDirectory,
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const { profile } = parseArgs(process.argv.slice(2))
  const result = stageConsoleStack({
    profile,
    reuseCurrent: reuseStagedStacksRequested(),
  })
  console.log(
    result.reused
      ? `[ensure-console-stack] staged console is current: ${result.stageDirectory}`
      : `[ensure-console-stack] staged console at ${result.stageDirectory}`
  )
}
