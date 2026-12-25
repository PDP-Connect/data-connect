// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * scenes: make every console state appear on demand, photograph it, check it.
 * Usage: pnpm --dir e2e run scenes <list|states|doctor|serve|shoot|check|judge-set|facts|catalogue|dial|up|see|act|trace|down|ls> [flags]
 * Output is JSON when stdout is not a terminal (or with --json); --human forces text.
 * Exit: 0 ok, 1 findings or uncovered states, 2 usage, 3 environment, 4 scene failed,
 * 5 no such running world, 6 a control is gone (see again), 7 an action failed.
 */

import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
// @ts-expect-error: plain JavaScript module without types.
import { runOwnedHarness } from "../harness.mjs"
import { ciScenes, ciScope, ciScopeProblems, parseSlice, sceneSlice } from "./ci-scope.ts"
import { coverage, routesWithoutScene } from "./coverage.ts"
import { writeJudgeSet } from "./judge-set.ts"
import type { Finding } from "./checks.ts"
import { seededBy } from "./scene-types.ts"
import { scenes } from "./scenes/index.ts"
import { seedScene, signIn } from "./seed.ts"
import { findChromium, type ShotRecord, type SceneFailure, SIZES, shoot, type SizeName, type Theme, withSceneContextsTeardown } from "./shoot.ts"
import { consoleBuildId, PORT_RANGE, releasePorts, repoRoot, SceneError, startStack, takePorts, teardownStack } from "./stack.ts"
import { DEFAULT_DIALS, DialError, type Dials, readDials, withDials, writeDials } from "./world/dials.ts"
import { worldFacts } from "./world/facts.ts"
import { kindsOf } from "./world/kinds.ts"
import { readShippedManifests, SHIPPED_MANIFESTS } from "./world/registry.ts"
import { WORLD_IDS, worldScene } from "./world/worlds.ts"
import { faultVariants, variantScene } from "./faults.ts"
import { FAULTS_FILE, faultGate, kindGate, readFaults, routeGate } from "./gates.ts"
import { WORLD_PAGES } from "./world/worlds.ts"
import { act, type Cli, dialWorld, down, factsOf, HANDS_EXIT, HELP, ls, see, trace, up } from "./hands/commands.ts"
import { isRunning, readState } from "./hands/registry.ts"
import { claimPort } from "./claims.ts"
import { prepareProduct, productBuildDir } from "./product.ts"
import type { Scene } from "./scene-types.ts"

const EXIT = { environment: 3, findings: 1, ok: 0, scene: 4, usage: 2, ...HANDS_EXIT } as const
const DEFAULT_OUT = join(homedir(), ".tmp/dc-design/scenes/out")
process.env.TEST_TMPDIR ??= join(homedir(), ".tmp/dc-scenes-scratch")
mkdirSync(process.env.TEST_TMPDIR, { recursive: true })

const argv = process.argv.slice(2)
const command = argv[0]
const flags = new Map<string, string[]>()
const positional: string[] = []
for (let i = 1; i < argv.length; i++) {
  const arg = argv[i]
  if (arg.startsWith("--")) {
    const [name, inline] = arg.slice(2).split("=", 2)
    const value = inline ?? (argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true")
    flags.set(name, [...(flags.get(name) ?? []), ...value.split(",")])
  } else positional.push(arg)
}
const flag = (name: string) => flags.get(name)?.[0]
const json = flags.has("json") || (!flags.has("human") && !process.stdout.isTTY)

/** Write all of `text` before returning, even to a full non-blocking pipe. */
function writeAll(fd: number, text: string) {
  const buffer = Buffer.from(text)
  for (let offset = 0; offset < buffer.length; ) {
    try {
      offset += writeSync(fd, buffer, offset)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error
    }
  }
}

function emit(value: unknown, human: () => string) {
  // Synchronous: a later process.exit must not cut a large answer short on a pipe.
  writeAll(1, json ? `${JSON.stringify(value, null, 2)}\n` : `${human()}\n`)
}

function fail(code: keyof typeof EXIT | "usage", message: string, hint: string): never {
  writeAll(2, `${JSON.stringify({ error: { code, hint, message } })}\n`)
  process.exit(EXIT[code as keyof typeof EXIT] ?? 1)
}

/** Inverted coverage tables: scene id -> { type: [member] }. */
function statesByScene(): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {}
  for (const [type, table] of Object.entries(coverage)) {
    for (const [member, entry] of Object.entries(table as Record<string, unknown>)) {
      if (!Array.isArray(entry)) continue
      for (const id of entry as string[]) {
        out[id] ??= {}
        out[id][type] = [...(out[id][type] ?? []), member]
      }
    }
  }
  return out
}

/** A hand-written scene, or a generated world (`one-of-each-kind`, `household --shape <file>`). */
function findScene(id: string | undefined, root = codeRoot()): Scene | null {
  if (!id) return null
  const scene = scenes.find(item => item.id === id)
  if (scene) return withThen(scene)
  try {
    const world = worldScene(id, root, flag("shape") ? resolve(process.env.INIT_CWD ?? process.cwd(), flag("shape") as string) : undefined)
    return world && withThen(world)
  } catch (error) {
    if (error instanceof DialError) fail("usage", error.message, "Check the shape file: see e2e/scenes/world/shapes/household-example.json")
    throw error
  }
}

/** `--then name=value`: turn these dials once the steps are done (a boot dial restarts the server). */
function withThen(scene: Scene): Scene {
  const then = flags.get("then") ?? []
  return then.length ? { ...scene, steps: [...scene.steps, ...then.map(dial => ({ dial }))] } : scene
}

/** The generated fault variants (`scenes faults`), as scenes. */
function faultScenes(root: string): Scene[] {
  const table = readFaults(root)
  if (!table) fail("usage", `No fault table at ${FAULTS_FILE}`, "Make it: pnpm --dir e2e run scenes faults")
  return table.variants.flatMap(variant => {
    const original = findScene(variant.scene, root)
    return original ? [variantScene(variant, original)] : []
  })
}

/** The scenes this run was asked for, or its part of them with `--slice 1/3`. */
function pickScenes(): Scene[] {
  const picked = pickAllScenes()
  const asked = flag("slice")
  if (asked === undefined) return picked
  const slice = parseSlice(asked)
  if (!slice) fail("usage", `Not a slice: ${asked}`, "Use --slice 1/3, from 1/3 to 3/3")
  const part = sceneSlice(picked, slice.index, slice.count)
  if (part.length === 0) fail("usage", `Slice ${asked} holds no scene`, "Use fewer slices")
  return part
}

function pickAllScenes(): Scene[] {
  const wanted = flags.get("scene")
  if (flags.has("ci") && !wanted) {
    const problems = ciScopeProblems(scenes)
    if (problems.length) fail("usage", problems.join("; "), "Fix e2e/scenes/ci-scope.ts")
    for (const [id, why] of Object.entries(ciScope.skip)) process.stderr.write(`skipped ${id}: ${why}\n`)
    return ciScenes(scenes)
  }
  if (flags.has("faults") && !wanted) return [...scenes, ...faultScenes(codeRoot())]
  if (!wanted) return [...scenes]
  // With --faults, a variant id (`scene~dependency-dial~page`) names one generated fault variant.
  const variants = flags.has("faults") && wanted.some(id => id.includes("~")) ? faultScenes(codeRoot()) : []
  const found = wanted.map(id => variants.find(scene => scene.id === id) ?? findScene(id))
  const unknown = wanted.filter((_, index) => !found[index])
  if (unknown.length) fail("usage", `Unknown scene: ${unknown.join(", ")}`, `List them: pnpm --dir e2e run scenes list (worlds: ${WORLD_IDS.join(", ")})`)
  return found as Scene[]
}

/** The scene's dials, then each `--dial name=value` over them. */
function dialsFor(scene: Scene): Dials {
  try {
    return withDials(withDials(DEFAULT_DIALS, scene.dials ?? {}), flags.get("dial") ?? [])
  } catch (error) {
    if (error instanceof DialError) fail("usage", error.message, "Example: --dial catalogue=down (dials: see e2e/scenes/world/dials.ts)")
    throw error
  }
}

function codeRoot(): string {
  // --product <worktree>: that branch's server and console, built in a private copy (product.ts).
  if (flag("product")) {
    const build = productBuildDir(resolve(process.env.INIT_CWD ?? process.cwd(), flag("product") as string))
    if (!existsSync(join(build, "apps/console/.next/BUILD_ID")))
      fail("environment", `No build of that product yet (${build})`, `Build it first: pnpm --dir e2e run scenes product --product ${flag("product")}`)
    return build
  }
  // pnpm --dir runs this in e2e/; a relative --code is taken from where pnpm was started.
  const root = resolve(process.env.INIT_CWD ?? process.cwd(), flag("code") ?? repoRoot)
  if (!existsSync(join(root, "apps/console"))) fail("usage", `No checkout at ${root}`, "Give --code an absolute path to a repository checkout")
  return root
}

function codeRev(root: string): string {
  // A product copy (--product) has no git; its commit was read when it was built.
  if (existsSync(join(root, "product.json"))) {
    const product = JSON.parse(readFileSync(join(root, "product.json"), "utf8")) as { head: string | null; product: string }
    return `${product.head ?? "unknown"} (copy of ${product.product})`
  }
  try {
    const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
    const dirty = execFileSync("git", ["-C", root, "status", "--porcelain", "--", "apps/console", "reference-implementation"], { encoding: "utf8" }).trim()
    return dirty ? `${head}+dirty` : head
  } catch {
    return "unknown"
  }
}

function newestMtime(dir: string): number {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) newest = Math.max(newest, newestMtime(path))
    // Tests are not part of the build.
    else if (!/\.test\.[cm]?[jt]sx?$/.test(entry.name)) newest = Math.max(newest, statSync(path).mtimeMs)
  }
  return newest
}

function buildIsStale(root: string): boolean {
  const id = join(root, "apps/console/.next/BUILD_ID")
  return !existsSync(id) || newestMtime(join(root, "apps/console/src")) > statSync(id).mtimeMs
}

const WORKSPACE_DIST = [
  "packages/connector-protocol",
  "packages/collector-runtime",
  "reference-implementation/vendor/read-core",
  "reference-implementation/vendor/cli",
  "reference-implementation/vendor/mcp-server",
]

async function doctor() {
  const root = codeRoot()
  const report: Record<string, unknown> = { codeRoot: root }
  const built: string[] = []
  for (const dir of WORKSPACE_DIST) {
    if (!existsSync(join(root, dir))) continue
    if (existsSync(join(root, dir, "dist"))) continue
    const result = spawnSync("pnpm", ["run", "build"], { cwd: join(root, dir), encoding: "utf8" })
    if (result.status !== 0) fail("environment", `Building ${dir} failed:\n${(result.stderr || result.stdout).slice(-800)}`, `Build it by hand: (cd ${dir} && pnpm run build)`)
    built.push(dir)
  }
  report.builtWorkspaceDist = built
  if (flags.has("build") || buildIsStale(root)) {
    const started = Date.now()
    const result = spawnSync(process.execPath, [join(root, "apps/console/node_modules/next/dist/bin/next"), "build", "--webpack"], {
      cwd: join(root, "apps/console"),
      encoding: "utf8",
      env: { HOME: process.env.HOME, NEXT_TELEMETRY_DISABLED: "1", PATH: process.env.PATH },
    })
    if (result.status !== 0) fail("environment", `Console build failed:\n${`${result.error ?? ""}${result.stdout ?? ""}${result.stderr ?? ""}`.slice(-1200)}`, "Fix the build, then: pnpm --dir e2e run scenes doctor --build")
    report.consoleBuildSeconds = Math.round((Date.now() - started) / 1000)
  }
  report.consoleBuild = consoleBuildId(root)
  report.chromium = findChromium() ?? null
  if (!report.chromium) fail("environment", "No Chromium headless shell under ~/.cache/ms-playwright", "Install it once with network access: pnpm --dir e2e exec playwright install chromium")
  const free = await takePorts(5).then(
    ports => {
      releasePorts(ports)
      return true
    },
    () => false
  )
  report.ports = { free, range: PORT_RANGE }
  if (!free) fail("environment", "Ports 18700-18749 are busy", "Stop other scene runs (look for scene-server.ts processes)")
  emit(report, () => Object.entries(report).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n"))
}

function list() {
  const states = statesByScene()
  const rows = (scenes as readonly Scene[]).map(scene => ({
    id: scene.id,
    journey: scene.journey ?? null,
    pages: scene.pages.map(page => page.path),
    seededBy: seededBy(scene),
    states: states[scene.id] ?? {},
    step: scene.step ?? null,
    title: scene.title,
  }))
  emit(rows, () => rows.map(row => `${row.id}${row.seededBy === "store" ? " [store]" : ""}  ${row.title}`).join("\n"))
}

function states() {
  const rows: { type: string; member: string; scenes: string[]; none?: string }[] = []
  const known = new Set<string>([...scenes.map(scene => scene.id), ...WORLD_IDS])
  const unknown: string[] = []
  for (const [type, table] of Object.entries(coverage)) {
    for (const [member, entry] of Object.entries(table as Record<string, unknown>)) {
      if (Array.isArray(entry)) {
        rows.push({ member, scenes: entry as string[], type })
        unknown.push(...(entry as string[]).filter(id => !known.has(id)))
      } else rows.push({ member, none: (entry as { none: string }).none, scenes: [], type })
    }
  }
  const gaps = rows.filter(row => row.scenes.length === 0)
  const root = codeRoot()
  const worlds = WORLD_IDS.map(id => ({ id, pages: WORLD_PAGES, steps: [], title: id }))
  const routes = routeGate(root, [...scenes, ...worlds], routesWithoutScene)
  const kinds = kindGate(root)
  const faults = faultGate(root, scenes)
  const typeTables = new Set(rows.map(row => row.type))
  const summary = {
    faults: { gap: faults.missing || faults.problems.length > 0, problems: faults.problems, variants: faults.variants },
    kinds: { gap: kinds.missingKinds.length > 0 || kinds.missingPages.length > 0, kinds: kinds.kinds, missingKinds: kinds.missingKinds, missingPages: kinds.missingPages, pages: kinds.pages },
    routes: { covered: routes.rows.length - routes.gaps.length, gaps: routes.gaps, stale: routes.stale, total: routes.rows.length },
    types: { covered: rows.length - gaps.length, tables: typeTables.size, total: rows.length },
  }
  emit({ gaps: gaps.length, gates: summary, states: rows, unknownScenes: unknown }, () =>
    [
      ...rows.map(row => `${row.type}.${row.member}: ${row.scenes.join(", ") || `NONE (${row.none ?? "no scene"})`}`),
      "",
      ...routes.rows.filter(row => row.scenes.length === 0).map(row => `route ${row.route}: NONE (${row.none ?? "no scene and no reason"})`),
      "",
      `routes ${summary.routes.covered}/${summary.routes.total}; type members ${summary.types.covered}/${summary.types.total} in ${summary.types.tables} tables; kinds ${kinds.kinds - kinds.missingKinds.length}/${kinds.kinds} on ${kinds.pages - kinds.missingPages.length}/${kinds.pages} pages; fault variants ${faults.variants}${faults.problems.length ? ` (${faults.problems.length} problems: ${faults.problems.slice(0, 3).join("; ")})` : ""}`,
    ].join("\n")
  )
  if (routes.gaps.some(row => !row.none) || routes.stale.length || summary.kinds.gap || summary.faults.gap) process.exit(EXIT.findings)
  if (unknown.length) fail("usage", `Coverage names scenes that do not exist: ${unknown.join(", ")}`, "Fix e2e/scenes/coverage.ts")
  if (gaps.length) process.exit(EXIT.findings)
}

function checkStaleOrExit(root: string) {
  if (buildIsStale(root)) fail("environment", "The console build is older than apps/console/src", `Rebuild: pnpm --dir e2e run scenes doctor --build${flag("code") ? ` --code ${flag("code")}` : ""}`)
}

async function runShoot() {
  const root = codeRoot()
  checkStaleOrExit(root)
  const sizes = (flags.get("size") ?? ["phone", "desktop"]) as SizeName[]
  const themes = (flags.get("theme") ?? ["light", "dark"]) as Theme[]
  if (sizes.some(size => !(size in SIZES))) fail("usage", `Unknown size in ${sizes.join(",")}`, "Use --size phone,narrow,desktop")
  if (themes.some(theme => theme !== "light" && theme !== "dark")) fail("usage", `Unknown theme in ${themes.join(",")}`, "Use --theme light,dark")
  const askedScale = flag("device-scale")
  const deviceScaleFactor = askedScale === undefined ? undefined : Number(askedScale)
  if (deviceScaleFactor !== undefined && (!Number.isFinite(deviceScaleFactor) || deviceScaleFactor <= 0)) fail("usage", "Device scale must be positive", "Use --device-scale 2")
  const out = resolve(flag("out") ?? DEFAULT_OUT)
  const result = await shoot({
    chromium: findChromium(),
    codeRev: codeRev(root),
    codeRoot: root,
    deviceScaleFactor,
    dialsFor,
    jobs: Number(flag("jobs") ?? 2),
    loading: flags.has("loading"),
    log: line => process.stderr.write(`${line}\n`),
    out,
    pageFilter: flag("page") ? new RegExp(flag("page") as string) : undefined,
    reveal: flags.has("reveal") ? Number(flag("reveal") === "true" ? 8 : flag("reveal")) : undefined,
    scenes: pickScenes(),
    sizes,
    states: statesByScene(),
    themes,
  })
  const findings = result.records.reduce((n, r) => n + r.checks.length, 0)
  const failedScenes = new Set(result.failures.map(failure => failure.scene)).size
  emit(
    { failures: result.failures, findings, manifest: result.manifest, shots: result.records.length },
    () => `${result.records.length} shots, ${findings} findings, ${failedScenes} failed scenes\n${result.manifest}`
  )
  if (result.failures.length) {
    const [first] = result.failures
    fail(first.code === "environment" ? "environment" : "scene", `${failedScenes} scene(s) failed; first: ${first.scene}: ${first.message}`, first.hint)
  }
}

function check() {
  const manifestPath = resolve(flag("manifest") ?? join(DEFAULT_OUT, "manifest.json"))
  if (!existsSync(manifestPath)) fail("usage", `No manifest at ${manifestPath}`, "Make one: pnpm --dir e2e run scenes shoot")
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { shots: ShotRecord[]; failures: SceneFailure[] }
  const min = { high: 3, low: 1, medium: 2 }[flag("min-severity") ?? "low"] ?? 1
  const rank = { high: 3, low: 1, medium: 2 }
  const findings: (Finding & { scene: string; picture: string; size: string; theme: string })[] = []
  for (const shot of manifest.shots)
    for (const finding of shot.checks)
      if (rank[finding.severity] >= min) findings.push({ ...finding, picture: shot.picture, scene: shot.scene, size: shot.size.name, theme: shot.theme })
  const byRule: Record<string, number> = {}
  for (const finding of findings) byRule[finding.rule] = (byRule[finding.rule] ?? 0) + 1
  emit({ byRule, failures: manifest.failures, findings }, () =>
    [`${findings.length} findings`, ...Object.entries(byRule).map(([rule, n]) => `  ${rule}: ${n}`),
      ...manifest.failures.map(failure => `  FAILED ${failure.scene}: ${failure.message}`)].join("\n")
  )
  process.exit(findings.length || manifest.failures.length ? EXIT.findings : EXIT.ok)
}

async function serve() {
  const id = positional[0]
  const root = codeRoot()
  const scene = findScene(id, root)
  if (!scene) fail("usage", `Unknown scene: ${id ?? "(none)"}`, `List them: pnpm --dir e2e run scenes list (worlds: ${WORLD_IDS.join(", ")})`)
  checkStaleOrExit(root)
  const { chromium } = await import("playwright")
  const browser = await chromium.launch({ executablePath: findChromium() })
  try {
    await runOwnedHarness(
      async ({ root: scratch, launch, signal }: { root: string; launch: never; signal: AbortSignal }) => {
        const stack = await startStack({ advertisedOrigin: scene.advertisedOrigin, catalogueWithdrawn: scene.catalogueWithdrawn, localDesktop: scene.localDesktop, deployedImage: scene.image === "deployed", dials: dialsFor(scene), launch, root: scratch, signal }, root)
        const owner = await browser.newContext()
        await signIn(owner, stack)
        const seeded = await seedScene(scene, stack, owner)
        const passwordFile = join(scratch, "owner-password")
        writeFileSync(passwordFile, stack.password)
        chmodSync(passwordFile, 0o600)
        emit(
          { baseUrl: stack.baseUrl, connections: seeded.connections, ownerPasswordFile: passwordFile, pages: scene.pages.map(p => p.path), runs: seeded.runs, stop: "Ctrl-C (SIGINT) stops and deletes everything", worldDir: stack.worldDir },
          () => `${stack.baseUrl}  (password in ${passwordFile})\nCtrl-C stops.`
        )
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
        return 0
      },
      { timeoutMs: Number(flag("minutes") ?? 60) * 60_000 }
    )
  } catch (error) {
    if (error instanceof SceneError) fail(error.code === "environment" ? "environment" : "scene", error.message, error.hint)
    if (!/interrupted|timed out/.test((error as Error).message)) throw error
  } finally {
    await browser.close()
  }
}

/** judge-set --run <shoot dir> --out <dir> [--size phone] [--theme dark] [--bar BAR.md] [--skip-loading] */
function judgeSet() {
  const run = flag("run")
  const out = flag("out")
  if (!run || !out) fail("usage", "judge-set needs --run and --out", "Example: judge-set --run ~/.tmp/dc-design/scenes/head9 --out ~/.tmp/dc-design/scenes/judge/run-head9")
  const barFile = flag("bar") ?? join(homedir(), ".tmp/dc-design/scenes/judge/BAR.md")
  const result = writeJudgeSet({
    bar: readFileSync(barFile, "utf8"),
    includeLoading: !flags.has("skip-loading"),
    out: resolve(out),
    runDir: resolve(run),
    size: flag("size") ?? "phone",
    theme: flag("theme") ?? "dark",
  })
  emit(result, () => `${result.count} whole-page shots in ${out}; map in ${result.mapFile}`)
}

/**
 * catalogue kinds: each connector kind (computed from manifest fields) and its connectors.
 * catalogue refresh --from <data-connectors checkout>: replace the shipped manifests with those
 * committed at the checkout's HEAD (scripts/sync-shipped-manifests.mjs; reads git objects only).
 */
function catalogue() {
  const root = codeRoot()
  const sub = positional[0]
  if (sub === "kinds") {
    const kinds = kindsOf(readShippedManifests(root))
    emit({ connectors: kinds.reduce((n, kind) => n + kind.connectors.length, 0), kinds }, () =>
      kinds.map(kind => `${kind.id} (${kind.connectors.length}): ${kind.connectors.join(", ")}`).join("\n")
    )
    return
  }
  if (sub === "refresh") {
    const from = flag("from")
    if (!from) fail("usage", "catalogue refresh needs --from <data-connectors checkout>", "Example: catalogue refresh --from ~/code/data-connectors")
    const checkout = resolve(process.env.INIT_CWD ?? process.cwd(), from)
    let commit: string
    try {
      commit = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
    } catch {
      fail("usage", `${checkout} is not a git checkout`, "Give --from a data-connectors checkout")
    }
    const result = spawnSync(process.execPath, [join(root, "scripts/sync-shipped-manifests.mjs"), "--commit", commit], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, DATA_CONNECTORS_REPO: checkout },
    })
    if (result.status !== 0) fail("environment", `Refreshing the catalogue failed:\n${(result.stderr || result.stdout).slice(-800)}`, `Run it by hand: DATA_CONNECTORS_REPO=${checkout} node scripts/sync-shipped-manifests.mjs --commit ${commit}`)
    const manifests = readShippedManifests(root)
    emit({ commit, connectors: manifests.size, kinds: kindsOf(manifests).length, path: SHIPPED_MANIFESTS }, () => `${manifests.size} manifests from ${commit} in ${SHIPPED_MANIFESTS}`)
    return
  }
  fail("usage", `Unknown catalogue command: ${sub ?? "(none)"}`, "Use: catalogue kinds | catalogue refresh --from <checkout>")
}

/** facts <id>: a running world's facts. facts <scene|world> [--dial k=v]: start the world, run its steps, print what is so, stop. */
async function facts() {
  if (positional[0] && /^w\d+$/.test(positional[0])) return factsOf(cli, positional[0])
  const root = codeRoot()
  const scene = findScene(positional[0], root)
  if (!scene) fail("usage", `Unknown scene: ${positional[0] ?? "(none)"}`, `List them: pnpm --dir e2e run scenes list (worlds: ${WORLD_IDS.join(", ")})`)
  checkStaleOrExit(root)
  const { chromium } = await import("playwright")
  const browser = await chromium.launch({ executablePath: findChromium() })
  try {
    await runOwnedHarness(
      async ({ root: scratch, launch, signal }: { root: string; launch: never; signal: AbortSignal }) => {
        const stack = await startStack({ advertisedOrigin: scene.advertisedOrigin, catalogueWithdrawn: scene.catalogueWithdrawn, localDesktop: scene.localDesktop, deployedImage: scene.image === "deployed", dials: dialsFor(scene), launch, root: scratch, signal }, root)
        let owner: Awaited<ReturnType<typeof browser.newContext>> | undefined
        // Beside teardownStack: a signIn/seed/worldFacts throw must
        // not leak the context into the shared browser. A close
        // failure is logged, not masking the primary error.
        await withSceneContextsTeardown(
          () => owner ? [owner] : [],
          () => teardownStack(stack),
          (kind, error) => console.error(kind === "context" ? `scene context close failed: ${String(error)}` : `scene proxy teardown failed: ${String(error)}`),
          async () => {
            owner = await browser.newContext()
            await signIn(owner, stack)
            const seeded = await seedScene(scene, stack, owner)
            await signIn(owner, stack, seeded.adminSignInName)
            const result = { facts: await worldFacts(stack, owner.request, seeded.connections), scene: scene.id }
            if (flag("out")) writeFileSync(resolve(process.env.INIT_CWD ?? process.cwd(), flag("out") as string), `${JSON.stringify(result, null, 2)}\n`)
            emit(result, () => JSON.stringify(result, null, 2))
          }
        )
        return 0
      },
      { timeoutMs: 600_000 }
    )
  } finally {
    await browser.close()
  }
}

/**
 * dial --world-dir <dir> name=value...: turn dials of a running world (`serve` prints its worldDir).
 * Live dials act on the next call; boot dials (search, password) need the world restarted.
 */
function dial() {
  if (positional[0] && isRunning(readState(positional[0]))) return dialWorld(cli)
  const dir = flag("world-dir")
  if (!dir) fail("usage", "dial needs --world-dir (serve prints it)", "Example: dial --world-dir /path/data/world catalogue=down")
  try {
    const next = withDials(readDials(dir), positional)
    writeDials(dir, next)
    emit(next, () => Object.entries(next).map(([name, value]) => `${name}=${value}`).join("\n"))
  } catch (error) {
    if (error instanceof DialError) fail("usage", error.message, "Example: dial --world-dir <dir> catalogue=down")
    throw error
  }
}

/** faults [--scene a,b] [--jobs N]: shoot each scene once, read which dependencies each page touched, write the fault table. */
async function faults() {
  const root = codeRoot()
  checkStaleOrExit(root)
  const out = resolve(flag("out") ?? join(homedir(), ".tmp/dc-scenes-faults-run"))
  const result = await shoot({
    chromium: findChromium(),
    codeRev: codeRev(root),
    codeRoot: root,
    dialsFor,
    jobs: Number(flag("jobs") ?? 3),
    loading: false,
    log: line => process.stderr.write(`${line}\n`),
    out,
    scenes: flags.get("scene") ? pickScenes() : [...scenes],
    sizes: ["phone"],
    states: statesByScene(),
    themes: ["light"],
  })
  if (result.failures.length) fail("scene", `${result.failures.length} scene(s) failed; the table would miss their pages. First: ${result.failures[0]!.scene}: ${result.failures[0]!.message}`, result.failures[0]!.hint)
  const variants = faultVariants(result.records)
  const picked = flags.get("scene") ? pickScenes() : [...scenes]
  const inventory = picked.map(scene => ({ pages: scene.pages.map(page => page.path), scene: scene.id }))
  // A run over some scenes must not replace the table made from all of them.
  const file = join(root, flags.get("scene") ? FAULTS_FILE.replace(/\.json$/, "-partial.json") : FAULTS_FILE)
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ generatedAt: new Date().toISOString(), inventory, note: "Generated by scenes faults; do not edit.", variants }, null, 2)}\n`)
  const byDependency: Record<string, number> = {}
  for (const variant of variants) byDependency[variant.dependency] = (byDependency[variant.dependency] ?? 0) + 1
  emit({ byDependency, file, manifest: result.manifest, variants: variants.length }, () => `${variants.length} fault variants in ${file}: ${JSON.stringify(byDependency)}`)
}

/** switcher --port <18700-18749>: a page on the LAN that lists worlds and scenes by page and opens them. */
async function switcher() {
  const port = Number(flag("port"))
  if (!(Number.isInteger(port) && port >= PORT_RANGE[0] && port <= PORT_RANGE[1])) fail("usage", "switcher needs --port in 18700-18749", "Example: switcher --port 18749")
  if (!claimPort(port)) fail("environment", `Port ${port} is taken by another scenes run`, "Pick another port in 18700-18749")
  const { runSwitcher } = await import("./hands/switcher.ts")
  await runSwitcher({ codeRoot: codeRoot(), log: line => process.stderr.write(`${line}\n`), port, scenes: [...scenes] })
}

/**
 * walk --job <id> [--world <w>] [--dial k=v] [--attempts N] [--view text|picture] [--steps 25] [--minutes 15] --out <dir>
 * walk --all [--attempts N] [--jobs 2] --out <dir>: every job in every world it applies to, healthy and
 * with each dependency it uses down or slow.
 */
async function walkCommand() {
  const root = codeRoot()
  checkStaleOrExit(root)
  const { modelConfig, ModelError } = await import("./walk/model.ts")
  const { jobs, findJob } = await import("./jobs/index.ts")
  const { planDials, runPlan, summaryTable } = await import("./walk/run.ts")
  const { faultValues } = await import("./faults.ts")
  // `--walker chat` (default): a chat model with see/act/finish tools. `--walker choice`: one TypeSafe Choice per step (walk/choice.ts).
  const walker = flag("walker") ?? "chat"
  if (walker !== "chat" && walker !== "choice") fail("usage", "--walker takes chat or choice", "Example: --walker choice")
  let config: ReturnType<typeof modelConfig>
  let jev: import("./walk/choice.ts").JevConfig | undefined
  try {
    if (walker === "choice") {
      jev = (await import("./walk/choice.ts")).jevConfig()
      config = { baseUrl: jev.baseUrl, key: "", model: jev.model }
    } else config = modelConfig()
  } catch (error) {
    if (error instanceof ModelError)
      fail("environment", error.message, walker === "choice" ? "Set TYPESAFE_API_KEY (and optionally SCENES_JEV_MODEL)" : "Set SCENES_MODEL_BASE_URL, SCENES_MODEL_KEY and SCENES_MODEL (an OpenAI-compatible endpoint)")
    throw error
  }
  const out = resolve(process.env.INIT_CWD ?? process.cwd(), flag("out") ?? join(homedir(), ".tmp/dc-scenes-walks"))
  const view = (flag("view") ?? "text") as "text" | "picture"
  if (view !== "text" && view !== "picture") fail("usage", "--view takes text or picture", "Example: --view picture")
  // `--escalate` (choice walker only): an unsure step is chosen by the chat model instead (an experiment, not the default).
  const escalate = walker === "choice" && flags.has("escalate") ? modelConfig() : undefined
  const options = { attempts: Number(flag("attempts") ?? 3), codeRoot: root, config, escalate, jev, log: (line: string) => process.stderr.write(`${line}\n`), maxMs: Number(flag("minutes") ?? 15) * 60_000, maxSteps: Number(flag("steps") ?? 25), out, view }
  type Plan = Parameters<typeof runPlan>[0]
  let plans: Plan[]
  if (flags.has("all")) {
    plans = jobs
      .filter(job => !job.blocked)
      .flatMap(job =>
        job.worlds.flatMap(world => [
          { dialLabel: "", dials: planDials(findScene(world, root)), job, world },
          // `--fault-values down` samples the fault worlds (e.g. down only, no slow) to fit a time budget.
          ...job.uses.flatMap(dependency =>
            faultValues(dependency as never)
              .filter(value => !flags.get("fault-values") || flags.get("fault-values")!.includes(value))
              .map(value => ({ dialLabel: `${dependency}=${value}`, dials: planDials(findScene(world, root), [`${dependency}=${value}`]), job, world }))
          ),
        ])
      )
  } else {
    const job = findJob(flag("job") ?? "")
    if (!job) fail("usage", `Unknown job: ${flag("job") ?? "(none)"}`, `Jobs: ${jobs.map(item => item.id).join(", ")}`)
    if (job.blocked) fail("usage", `Job ${job.id} is blocked: ${job.blocked}`, "Pick a job without `blocked`")
    const world = flag("world") ?? job.worlds[0]!
    const dialList = flags.get("dial") ?? []
    let dials: Dials
    try {
      dials = planDials(findScene(world, root), dialList)
    } catch (error) {
      if (error instanceof DialError) fail("usage", error.message, "Example: --dial catalogue=down")
      throw error
    }
    plans = [{ dialLabel: dialList.join(","), dials, job, world }]
  }
  // `--only-jobs a,b` restricts --all to some jobs (a fault-world sample).
  if (flags.get("only-jobs")) plans = plans.filter(plan => !plan.dialLabel || flags.get("only-jobs")!.includes(plan.job.id))
  // `--worlds healthy|faults` runs one half of --all (so each half can have its own attempts).
  if (flag("worlds") === "healthy") plans = plans.filter(plan => !plan.dialLabel)
  if (flag("worlds") === "faults") plans = plans.filter(plan => plan.dialLabel)
  const queue = [...plans]
  const summaries: Awaited<ReturnType<typeof runPlan>>[] = []
  const worker = async () => {
    for (let plan = queue.shift(); plan; plan = queue.shift()) summaries.push(await runPlan(plan, options))
  }
  await Promise.all(Array.from({ length: Math.max(1, Number(flag("jobs") ?? 1)) }, worker))
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, "walks.json"), `${JSON.stringify(summaries, null, 2)}\n`)
  writeFileSync(join(out, "walks.md"), `${summaryTable(summaries)}\n`)
  emit({ out, walks: summaries }, () => summaryTable(summaries))
}

async function judgeCommand() {
  const { judge } = await import("./judge/commands.ts")
  const root = codeRoot()
  return judge({ cli, codeRoot: root, dialsFor, findScene: id => findScene(id, root), writeJudgeSet })
}

/** changed --before <manifest>[,<manifest>] --after <manifest> [--picture-distance 0.02]: the states a judge must see again (judge/changed.ts). */
async function changedCmd() {
  const before = flags.get("before")
  const after = flag("after")
  if (!(before && after)) fail("usage", "changed needs --before <manifest> and --after <manifest>", "Example: changed --before ~/.tmp/a/manifest.json --after ~/.tmp/b/manifest.json")
  const { changedStates } = await import("./judge/changed.ts")
  const at = (path: string) => resolve(process.env.INIT_CWD ?? process.cwd(), path)
  const size = flag("size")
  const theme = flag("theme")
  const result = await changedStates(before.map(at), at(after), {
    filter: shot => (!size || shot.size.name === size) && (!theme || shot.theme === theme) && (flags.has("loading") || !shot.loading),
    pictureDistance: Number(flag("picture-distance") ?? 0.02),
  })
  const reasons: Record<string, number> = {}
  for (const row of result.rejudge) for (const why of row.why) reasons[why.replace(/ \(.*\)$/, "")] = (reasons[why.replace(/ \(.*\)$/, "")] ?? 0) + 1
  emit({ ...result, reasons }, () => `${result.rejudge.length} of ${result.after} states go back to the judges (${JSON.stringify(reasons)}); ${result.same} keep their judgment\n${result.rejudge.map(row => `${row.key}: ${row.why.join(", ")}`).join("\n")}`)
}

async function jevCmd() {
  const { jevCommand } = await import("./jev/commands.ts")
  const root = codeRoot()
  return jevCommand({ cli, codeRoot: root, dialsFor, findScene: id => findScene(id, root) })
}

async function ledgerCmd() {
  const { ledgerCommand } = await import("./judge/commands.ts")
  const root = codeRoot()
  return ledgerCommand({ cli, codeRoot: root, dialsFor, findScene: id => findScene(id, root), writeJudgeSet })
}

/** product --product <worktree> [--rebuild]: copy and build another branch for --product (product.ts). */
function product() {
  const path = flag("product")
  if (!path) fail("usage", "product needs --product <path to another worktree>", "Example: product --product ../dc-design-r")
  try {
    const report = prepareProduct(resolve(process.env.INIT_CWD ?? process.cwd(), path), line => process.stderr.write(`${line}\n`), flags.has("rebuild"))
    emit(report, () => `${report.build} built${report.worldSeams ? "" : " (no world seams: the catalogue cannot install, update or uninstall there)"}`)
  } catch (error) {
    fail("environment", (error as Error).message, "Check the product worktree and its node_modules")
  }
}

const cli: Cli = { emit, fail: fail as Cli["fail"], flag, flags, json, positional }

function upWorld() {
  const root = codeRoot()
  const scene = findScene(positional[0], root)
  if (!scene) fail("usage", `Unknown scene: ${positional[0] ?? "(none)"}`, `List them: pnpm --dir e2e run scenes list (worlds: ${WORLD_IDS.join(", ")})`)
  checkStaleOrExit(root)
  return up(cli, { codeRoot: root, dials: dialsFor(scene), scene: positional[0] as string })
}

const commands: Record<string, () => unknown> = {
  act: () => act(cli),
  catalogue,
  changed: changedCmd,
  check,
  dial,
  doctor,
  down: () => down(cli),
  facts,
  faults,
  judge: judgeCommand,
  "judge-set": judgeSet,
  jev: jevCmd,
  ledger: ledgerCmd,
  list,
  ls: () => ls(cli),
  product,
  see: () => see(cli),
  serve,
  shoot: runShoot,
  states,
  switcher,
  trace: () => trace(cli),
  up: upWorld,
  walk: walkCommand,
}
if (command && flags.has("help")) {
  writeAll(1, `${HELP[command] ?? `${command}: see e2e/scenes/README.md`}\n`)
  process.exit(0)
}
if (!command || !commands[command])
  fail("usage", `Unknown command: ${command ?? "(none)"}`, "Commands: up, see, act, dial, facts, trace, down, ls; list, states, faults, doctor, serve, shoot (--faults), check, catalogue, judge-set. Add --help to any. See e2e/scenes/README.md")
try {
  await commands[command]()
} catch (error) {
  if (error instanceof SceneError) fail(error.code === "environment" ? "environment" : error.code === "usage" ? "usage" : "scene", error.message, error.hint)
  fail("environment", (error as Error).stack ?? String(error), "Run: pnpm --dir e2e run scenes doctor")
}
