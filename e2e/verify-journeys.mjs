// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Does the app still work for a person? Walks every journey in e2e/journeys, each on its own fresh app.
 *
 *   node e2e/verify-journeys.mjs                 every journey, on this checkout
 *   node e2e/verify-journeys.mjs --only search   one journey
 *   node e2e/verify-journeys.mjs --part 1/2      half of them, to run the halves on two machines
 *   node e2e/verify-journeys.mjs --prove         also plant every break in e2e/journeys/breaks, one at a time, in a
 *                                                private copy, and require that its journey notices
 *   --jobs N                                     apps at the same time (2)
 *
 * Exit code: 0 everything works (and every break was noticed), 1 something is broken (or a break was missed),
 * 2 could not tell. "Could not tell" is a failure, never a pass: every check that runs this must treat any
 * non-zero exit as failed. Each walk runs through e2e/harness.mjs, which starts the app only inside
 * scripts/test-sandbox (--net none --pidns): no network, a fresh data folder and a made-up password.
 *
 * The answers come from <journey>.answer.json, which journeys.spec.ts writes from what the browser saw. No answer
 * file means "could not tell", whatever the exit code of the run was.
 */
import { execFileSync, spawn } from "node:child_process"
import { createWriteStream, existsSync, readFileSync } from "node:fs"
import { cp, mkdir, readdir, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, "..")
const WORK = join(repo, ".verify-journeys")
const NEXT = "apps/console/node_modules/next/dist/bin/next"

/** Folders a private copy does not need, or must not share. */
const LEAVE_OUT = /(^|\/)(\.next[^/]*|\.verify-journeys|\.worktrees|test-results|target|\.env[^/]*)(\/|$)/

const running = new Set()
let stopping = false

/** Run a command with its output in `log`. Resolves with the exit code; never rejects. */
function run(command, args, { cwd, log, env = {} }) {
  return new Promise(done => {
    const out = createWriteStream(log)
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    running.add(child)
    child.stdout.pipe(out, { end: false })
    child.stderr.pipe(out, { end: false })
    const finish = code => {
      running.delete(child)
      out.end(() => done(code))
    }
    child.once("error", error => {
      out.write(`${error.message}\n`)
      finish(127)
    })
    child.once("close", code => finish(code ?? 1))
  })
}

const buildId = root => readFileSync(join(root, "apps/console/.next/BUILD_ID"), "utf8").trim()

/** Walk one journey on a fresh app started from `root`. */
async function walk(root, journey, output) {
  await rm(output, { force: true, recursive: true })
  await mkdir(output, { recursive: true })
  const started = performance.now()
  const code = await run(process.execPath, [
    "e2e/harness.mjs", "journeys.spec.ts", "--registry", `--reuse-ci-console-build=${buildId(root)}`,
    "--harness-minutes=6", "--grep", `journey: ${journey}$`, "--output", join(output, "browser"),
  ], { cwd: root, log: join(output, "run.log") })
  const seconds = Math.round((performance.now() - started) / 1000)
  const file = join(output, "browser", `${journey}.answer.json`)
  if (!existsSync(file)) return { seconds, verdict: "could not tell", why: `no answer (exit ${code}), see ${join(output, "run.log")}` }
  const answer = JSON.parse(readFileSync(file, "utf8"))
  if (answer.verdict === "works" && code !== 0) return { ...answer, seconds, verdict: "could not tell", why: `the run ended with exit ${code}` }
  return { ...answer, seconds }
}

const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean)

/** A copy of this checkout, uncommitted work included. Every file is a real copy: no hard links into
 * ignored folders, so planting a break or building in the copy can never write through into this checkout. */
export async function privateCopy(name) {
  const copy = join(WORK, name)
  await rm(copy, { force: true, recursive: true })
  await mkdir(copy, { recursive: true })
  for (const file of git("ls-files", "-z", "--cached", "--others", "--exclude-standard")) {
    if (LEAVE_OUT.test(file) || !existsSync(join(repo, file))) continue
    await cp(join(repo, file), join(copy, file), { recursive: true, verbatimSymlinks: true })
  }
  for (const entry of git("ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory")) {
    const path = entry.replace(/\/$/, "")
    if (LEAVE_OUT.test(path)) continue
    await cp(join(repo, path), join(copy, path), { recursive: true, verbatimSymlinks: true })
  }
  await cp(join(repo, "apps/console/.next"), join(copy, "apps/console/.next"), { recursive: true, verbatimSymlinks: true })
  return copy
}

export async function readBreaks() {
  const folder = join(here, "journeys/breaks")
  const breaks = []
  for (const file of (await readdir(folder)).filter(name => name.endsWith(".patch")).sort()) {
    const text = readFileSync(join(folder, file), "utf8")
    const field = name => {
      const value = text.match(new RegExp(`^${name}: (.+)$`, "m"))?.[1]
      if (!value) throw new Error(`${file} does not say "${name}:"`)
      return value
    }
    breaks.push({
      claim: field("Claim"), id: file.replace(/\.patch$/, ""), journey: field("Journey"),
      patch: join(folder, file), rebuild: field("Rebuild") === "console", says: field("Break"),
    })
  }
  return breaks
}

/** Plant one break in `copy`, call `check`, and take the break out again. */
export async function withBreak(copy, planted, log, check) {
  const apply = (...args) => execFileSync("git", ["apply", ...args, planted.patch], { cwd: copy, env: { ...process.env, GIT_CEILING_DIRECTORIES: WORK } })
  try {
    apply()
  } catch {
    return { verdict: "could not tell", why: "this break no longer fits the code" }
  }
  try {
    if (planted.rebuild) {
      const code = await run(process.execPath, [join(copy, NEXT), "build", "--webpack"], {
        cwd: join(copy, "apps/console"), env: { NEXT_TELEMETRY_DISABLED: "1" }, log,
      })
      if (code !== 0) return { verdict: "could not tell", why: `the app with this break does not build, see ${log}` }
    }
    return await check()
  } finally {
    apply("--reverse")
  }
}

/** A break is noticed only when its journey says "broken" at the claim the break is about. */
const noticed = (planted, answer) => answer.verdict === "broken" && answer.claim === planted.claim

async function inParallel(items, workers, work) {
  const queue = [...items]
  await Promise.all(workers.map(async worker => {
    for (let item = queue.shift(); item && !stopping; item = queue.shift()) await work(item, worker)
  }))
}

const share = (items, part) => {
  const [number, of] = part.split("/").map(Number)
  if (!(number >= 1 && number <= of)) throw new Error("--part is written like 1/2")
  return items.filter((_, index) => index % of === number - 1)
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      jobs: { default: "2", type: "string" },
      only: { multiple: true, type: "string" },
      part: { default: "1/1", type: "string" },
      prove: { default: false, type: "boolean" },
    },
  })
  const started = performance.now()
  const known = (await readdir(join(here, "journeys"))).filter(name => name.endsWith(".journey.ts")).map(name => name.replace(/\.journey\.ts$/, "")).sort()
  const unknown = (options.only ?? []).filter(id => !known.includes(id))
  if (unknown.length) throw new Error(`No journey "${unknown.join('", "')}". Journeys: ${known.join(", ")}`)
  const journeys = share(options.only ?? known, options.part)
  const jobs = Array.from({ length: Math.max(1, Number(options.jobs) || 1) }, (_, index) => index + 1)

  await mkdir(WORK, { recursive: true })
  const built = await run("pnpm", ["--dir", "e2e", "run", "-s", "scenes", "doctor", "--build", "--human"], { cwd: repo, log: join(WORK, "build.log") })
  if (built !== 0) throw new Error(`Could not tell: the app does not build, see ${join(WORK, "build.log")}`)
  console.log(`Built the app in ${Math.round((performance.now() - started) / 1000)} s`)

  const works = {}
  await inParallel(journeys, jobs, async id => {
    const answer = await walk(repo, id, join(WORK, "journeys", id))
    works[id] = answer
    console.log(`${answer.verdict.padEnd(14)} ${id} (${answer.seconds} s)${answer.verdict === "works" ? "" : `\n    ${answer.why}`}`)
  })

  // A break that no longer fits the code proves nothing. Say so on every run; the proof itself then fails.
  for (const planted of await readBreaks()) {
    try {
      execFileSync("git", ["-C", repo, "apply", "--check", planted.patch], { stdio: "ignore" })
    } catch {
      console.log(`The break "${planted.id}" no longer fits the code: plant the same fault in the new code.`)
    }
  }

  const proof = {}
  if (options.prove) {
    const breaks = (await readBreaks()).filter(planted => journeys.includes(planted.journey))
    for (const id of journeys) if (!breaks.some(planted => planted.journey === id)) proof[`${id} (no break)`] = { noticed: false, verdict: "could not tell", why: "this journey has no break to prove it" }
    // Breaks that need no new build come first, while the copy still has the untouched one.
    breaks.sort((one, other) => Number(one.rebuild) - Number(other.rebuild))
    // One copy, so one build at a time: two first builds together need more than the 16 GB of a GitHub machine.
    const copies = []
    try {
      if (breaks.length) copies.push(await privateCopy("copy"))
      await inParallel(breaks, copies, async (planted, copy) => {
        const output = join(WORK, "breaks", planted.id)
        await mkdir(output, { recursive: true })
        const answer = await withBreak(copy, planted, join(output, "build.log"), () => walk(copy, planted.journey, join(output, "walk")))
        proof[planted.id] = { ...answer, noticed: noticed(planted, answer) }
        console.log(`${(noticed(planted, answer) ? "noticed" : answer.verdict === "could not tell" ? "could not tell" : "MISSED").padEnd(14)} ${planted.id}: ${planted.says}${noticed(planted, answer) ? "" : `\n    ${answer.verdict}${answer.claim ? ` at "${answer.claim}", not "${planted.claim}"` : ""}: ${answer.why ?? "the journey passed"}`}`)
      })
    } finally {
      for (const copy of copies) await rm(copy, { force: true, recursive: true })
    }
  }

  const seconds = Math.round((performance.now() - started) / 1000)
  await writeFile(join(WORK, "answers.json"), `${JSON.stringify({ proof, seconds, works }, null, 2)}\n`)
  const answers = Object.values(works)
  const count = verdict => answers.filter(answer => answer.verdict === verdict).length
  const proofs = Object.values(proof)
  console.log(`\n${count("works")} work, ${count("broken")} broken, ${count("could not tell")} could not tell`)
  if (options.prove) console.log(`${proofs.filter(answer => answer.noticed).length} of ${proofs.length} planted breaks noticed`)
  console.log(`${Math.floor(seconds / 60)} min ${seconds % 60} s. What the browser saw: ${WORK}`)
  if (count("broken") || proofs.some(answer => !answer.noticed && answer.verdict !== "could not tell")) return 1
  return count("could not tell") || proofs.some(answer => !answer.noticed) || !answers.length ? 2 : 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
    stopping = true
    for (const child of running) child.kill(signal)
    process.exitCode = 2
  })
  main().then(code => { process.exitCode = stopping ? 2 : code }, error => {
    console.error(error.message)
    process.exitCode = 2
  })
}
