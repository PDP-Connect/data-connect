// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { parseArgs } from "node:util"
import { claimDirectory } from "./claims.ts"
import { consoleRoutes, pathMatchesRoute } from "./gates.ts"
import importantViews from "./important-views.json" with { type: "json" }
import { mechanicalEvidence } from "./judge/mechanical.ts"
import type { Scene } from "./scene-types.ts"
import { scenes } from "./scenes/index.ts"
import { findChromium, shoot, type ShotRecord } from "./shoot.ts"
import { repoRoot, sceneDir } from "./stack.ts"
import { type BaselineEntry, captureKey, compareBaseline, formatBaseline } from "./verify-console-baseline.ts"
import { DEFAULT_DIALS, withDials } from "./world/dials.ts"

type View = (typeof importantViews)[number]
const CONSOLE = "apps/console/"
const APP = `${CONSOLE}src/app/`
const SOURCE = /\.[cm]?[jt]sx?$/
const ROUTE_FILE = /^page\.[cm]?[jt]sx?$/

export function selectViews(files: readonly string[], routes: readonly string[], all = false) {
  const consoleFiles = files.filter(file => file.startsWith(CONSOLE))
  if (all || consoleFiles.length === 0) return { scope: "all", views: importantViews }

  const selected = new Set<View>()
  for (const file of consoleFiles) {
    if (!file.startsWith(APP) || !SOURCE.test(file)) return { scope: "all", views: importantViews }
    const parts = file.slice(APP.length).split("/")
    const name = parts.pop() ?? ""
    const segments = parts.filter(part => !/^\(.+\)$/.test(part))
    const route = `/${segments.join("/")}`
    const isPage = ROUTE_FILE.test(name)
    if (route === "/" && !isPage) return { scope: "all", views: importantViews }

    const matches = importantViews.filter(view => {
      const pathname = view.path.split("?", 1)[0] ?? "/"
      const prefix = isPage ? pathname : pathname.split("/").slice(0, segments.length + 1).join("/")
      if (routes.includes(prefix)) return route === prefix
      return pathMatchesRoute(prefix, route)
    })
    if (!matches.some(view => view.scene)) return { scope: "all", views: importantViews }
    for (const view of matches) selected.add(view)
  }
  return { scope: "mapped", views: importantViews.filter(view => selected.has(view)) }
}

export function verdict(findings: readonly { severity?: string }[], failures: readonly unknown[]) {
  const blocking = findings.filter(finding => finding.severity === "high" || finding.severity === "medium").length
  if (failures.length) return { blocking, label: "INCOMPLETE", exitCode: 2 }
  if (blocking) return { blocking, label: "FAIL", exitCode: 1 }
  return { blocking, label: "PASS", exitCode: 0 }
}

const profiles = [{ size: "phone", theme: "dark" }, { size: "desktop", theme: "light" }] as const
const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" })

function changedFiles() {
  const base = git("merge-base", "HEAD", "origin/integration").trim()
  return [
    // --no-renames includes both names, so a move can affect the old route too.
    git("diff", "--name-only", "--no-renames", "-z", base, "--", CONSOLE),
    git("ls-files", "--others", "--exclude-standard", "-z", "--", CONSOLE),
  ].flatMap(output => output.split("\0").filter(Boolean))
}

function sceneCommand(...args: string[]) {
  return execFileSync(process.execPath, ["--import", "tsx", join(sceneDir, "cli.ts"), ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  })
}

function plannedScenes(views: readonly View[]): Scene[] {
  const pathsByScene = new Map<string, Set<string>>()
  for (const view of views) {
    const { scene } = view
    if (!scene) continue
    const path = "scenePath" in view ? view.scenePath : view.path
    const paths = pathsByScene.get(scene) ?? new Set<string>()
    paths.add(path)
    pathsByScene.set(scene, paths)
  }
  return [...pathsByScene].map(([id, paths]) => {
    const scene: Scene | undefined = scenes.find(item => item.id === id)
    if (!scene) throw new Error(`Unknown important-view scene ${id}`)
    const pages = scene.pages.filter(page => paths.has(page.path))
    const missing = [...paths].filter(path => !pages.some(page => page.path === path))
    if (missing.length) throw new Error(`Important-view paths missing from ${id}: ${missing.join(", ")}`)
    return { ...scene, pages }
  })
}

type SceneCapture = Pick<ShotRecord, "scene" | "page" | "loading" | "expect">

export function missingSceneCaptures(
  scenes: readonly Pick<Scene, "id" | "pages">[],
  captures: readonly SceneCapture[],
) {
  const missing: string[] = []
  for (const scene of scenes) {
    for (const page of scene.pages) {
      const prolonged = page.captureFault === "loading-after-eight-seconds"
      const found = captures.some(shot => shot.scene === scene.id && shot.page === page.path &&
        shot.loading === prolonged && shot.expect.text === page.expect && shot.expect.found)
      if (!found) {
        const kind = prolonged ? "prolonged loading" : "settled"
        missing.push(`${scene.id}: missing ${kind} shot for ${page.path} showing ${JSON.stringify(page.expect)}`)
      }
    }
  }
  return missing
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { all: { type: "boolean" }, build: { type: "boolean" }, help: { type: "boolean" }, out: { type: "string" }, "update-baseline": { type: "boolean" } },
  })
  if (values.help) {
    console.log("Usage: npm --prefix e2e run -s verify-console-change -- [--all] [--build] [--out DIR] [--update-baseline] [REPO_RELATIVE_FILE ...]")
    return
  }
  const root = resolve(repoRoot)
  const files = positionals.length ? positionals.map(file => relative(root, resolve(root, file))) : changedFiles()
  const { scope, views } = selectViews(files, consoleRoutes(repoRoot), values.all)
  const selectedScenes = plannedScenes(views)
  const uncoveredViews = views.filter(view => !view.scene)
  const outParent = resolve(root, values.out ?? join(homedir(), ".tmp", "dc-design", "verify-console"))
  mkdirSync(outParent, { recursive: true })
  const out = mkdtempSync(join(outParent, "run-"))
  const scratch = join(out, "scratch")
  process.env.TEST_TMPDIR ??= scratch
  mkdirSync(process.env.TEST_TMPDIR, { recursive: true })

  console.log(`Checking ${views.length - uncoveredViews.length} important views in ${selectedScenes.length} scenes (${scope})`)
  console.log(`Evidence folder ${out}`)
  for (const view of uncoveredViews) console.log(`#${view.number} ${view.view} (${view.path}): no scene yet`)

  // The scenes doctor handles ordinary source freshness. A deletion or a build input
  // outside src may change the result without advancing a surviving source file's mtime.
  const rebuild = values.build || files.some(file => file.startsWith(CONSOLE) &&
    (!file.startsWith(`${CONSOLE}src/`) || !existsSync(join(root, file))))
  console.log(sceneCommand("doctor", "--human", ...(rebuild ? ["--build"] : [])).trimEnd())

  const hits = JSON.parse(sceneCommand("list", "--json")) as { id: string; states: Record<string, string[]> }[]
  const states = Object.fromEntries(hits.map(({ id, states: sceneStates }) => [id, sceneStates]))
  const head = git("rev-parse", "HEAD").trim()
  const dirty = git("status", "--porcelain", "--", CONSOLE, "reference-implementation").length > 0
  const shots = await Promise.all(profiles.map(async ({ size, theme }) => {
    const profile = `${size}-${theme}`
    try {
      const capture = await shoot({
        chromium: findChromium(),
        codeRev: dirty ? `${head}+dirty` : head,
        dialsFor: scene => withDials(DEFAULT_DIALS, scene.dials ?? {}),
        jobs: 1,
        loading: true,
        log: line => console.error(`${profile} ${line}`),
        out: join(out, profile),
        scenes: selectedScenes,
        sizes: [size],
        states,
        themes: [theme],
      })
      return { capture, profile }
    } catch (error) {
      return { error, profile }
    }
  }))

  const manifests: string[] = []
  const failures: string[] = []
  const evidence: ReturnType<typeof mechanicalEvidence> = []
  const checked: ReturnType<typeof captureKey>[] = []
  let pictures = 0
  for (const shot of shots) {
    if ("error" in shot) {
      failures.push(`${shot.profile}: ${String(shot.error)}`)
      continue
    }
    const { capture: { records, manifest, failures: sceneFailures }, profile } = shot
    manifests.push(manifest)
    pictures += records.length
    failures.push(...sceneFailures.map(failure => `${profile} ${failure.scene}: ${failure.message}`))
    const failed = new Set(sceneFailures.map(failure => failure.scene))
    evidence.push(...mechanicalEvidence(records, dirname(manifest), { skip: [] }))
    const completed = selectedScenes.filter(scene => !failed.has(scene.id))
    const missing = missingSceneCaptures(completed, records)
    failures.push(...missing.map(message => `${profile} ${message}`))
    if (!missing.length) checked.push(...records.filter(record => !failed.has(record.scene)).map(captureKey))
  }

  const baselinePath = join(sceneDir, "known-console-findings.json")
  const update = values["update-baseline"] && failures.length === 0
  const release = update ? claimDirectory(sceneDir) : undefined
  const comparison = (() => {
    try {
      const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as BaselineEntry[]
      const compared = compareBaseline(baseline, evidence, checked)
      if (update && compared.fixedBaseline.length) {
        const temporary = `${baselinePath}.${process.pid}.tmp`
        try {
          writeFileSync(temporary, formatBaseline(compared.nextBaseline))
          renameSync(temporary, baselinePath)
        } finally {
          rmSync(temporary, { force: true })
        }
      }
      return compared
    } finally {
      release?.()
    }
  })()
  const { fixedBaseline, newFindings, skippedBaseline } = comparison
  const findings = evidence.map(item => item.finding)
  const result = verdict(newFindings, failures)
  const report = join(out, "findings.json")
  writeFileSync(report, `${JSON.stringify({ ...result, files, findings, failures, manifests, uncoveredViews, newFindings, skippedBaseline, fixedBaseline }, null, 2)}\n`)
  console.log(`${result.label}: ${result.blocking} new medium/high, ${newFindings.length - result.blocking} low, ${failures.length} capture failures, ${pictures} shots`)
  console.log(`Skipped ${skippedBaseline} known baseline findings`)
  const counts = new Map<string, number>()
  for (const finding of newFindings) {
    const key = `${finding.severity} ${finding.kind}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const [key, count] of [...counts].sort()) console.log(`  ${key}: ${count}`)
  for (const entry of fixedBaseline) {
    const label = update ? "fixed: removed from baseline" : "fixed: remove with --update-baseline"
    console.log(`${label}: ${entry.join(" | ")}`)
  }
  if (values["update-baseline"] && !update) console.log("Baseline update skipped because a capture failed")
  for (const failure of failures.slice(0, 5)) console.log(`  ${failure}`)
  console.log(`Findings ${report}`)
  for (const manifest of manifests) console.log(`Pictures ${join(dirname(manifest), "index.html")}`)
  process.exitCode = result.exitCode
}

if (import.meta.main) main().catch((error: unknown) => {
  console.error(`INCOMPLETE: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 2
})
