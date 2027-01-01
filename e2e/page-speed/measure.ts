// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Times the owner's pages, and the two answers a program asks for first, on a database `fill.ts` made, with the real server and the
 * built console.
 *
 *   cd e2e && node --import tsx page-speed/measure.ts --database <url> --container <name> [--rounds 5] [--out <file.json>]
 *
 * A page's time runs from the request to the moment its own content (rows, not a frame or a placeholder) is visible.
 * An answer's time runs from the request to its last byte.
 * - Cold: PostgreSQL, the server and the console were all just restarted, and this is the first view of the page.
 *   Each round starts with another page, since the first one also pays for the first connections.
 *   The operating system still holds the files in memory, so a machine that itself just started is slower.
 * - Warm: the server's own work after a start is over, each page was opened once before, and nothing else is running.
 *
 * The container must run PostgreSQL with `auto_explain` logging plans to its log (see README.md); the slowest statements
 * that ran while each page was open are listed with their plans. The server's own background work can be among them.
 */

import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { cpus, homedir, loadavg } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { parseArgs } from "node:util"
import { type BrowserContext, chromium } from "playwright"
import { findChromium } from "../scenes/shoot.ts"
import { mintOwnerToken } from "../scenes/world/owner-api.ts"
import { addApps } from "./apps.ts"
import { checkExitCode, median, reportTable } from "./report.ts"
import { BASE_URL, RS_URL, signIn, startServer } from "./server.ts"
import { statementTrace } from "./trace.ts"

interface TimedPage {
  readonly name: string
  readonly path: string
  /** Every one of these must be visible. */
  readonly content: readonly string[]
}

const PAGES: readonly TimedPage[] = [
  { content: [".rr-g-split a.rr-g-row >> nth=0", ".rr-g-record-name >> nth=0"], name: "Home", path: "/" },
  { content: [".rr-s-list a.rr-g-row >> nth=0"], name: "Data sources", path: "/data-sources" },
  { content: ["h1.rr-g-page__title", "text=What is here", "text=Newest records"], name: "One source's page", path: "/data-sources/cin_made_up_01" },
  { content: [".rr-x-day >> nth=0"], name: "Explore", path: "/explore" },
  { content: ["ul.divide-y li a.rr-g-row >> nth=0"], name: "Messages (source)", path: "/data-sources/cin_made_up_01/messages" },
  { content: [".rr-x-day >> nth=0"], name: "Messages (Explore)", path: "/explore?connection=cin_made_up_01&stream=messages" },
  { content: ["ul.divide-y li a.rr-g-row >> nth=0"], name: "Chat messages (source)", path: "/data-sources/cin_made_up_03/messages" },
]

/** What a program with full access asks the server for first. */
const ANSWERS = ["/v1/streams", "/v1/schema"] as const
const TIMED: readonly (TimedPage | typeof ANSWERS[number])[] = [...PAGES, ...ANSWERS]
const nameOf = (timed: typeof TIMED[number]): string => typeof timed === "string" ? timed : timed.name

const { values } = parseArgs({
  options: {
    check: { type: "boolean" },
    container: { type: "string" },
    database: { type: "string" },
    out: { type: "string" },
    rounds: { default: "5", type: "string" },
    trace: { type: "boolean" },
    work: { default: join(homedir(), ".tmp/page-speed/work"), type: "string" },
  },
})
if (!(values.database && values.container)) throw new Error("Give --database <url> and --container <name>")
const { container, database, work } = values as { container: string; database: string; work: string }
const rounds = Number(values.rounds)
if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error("Give a positive whole number for --rounds")

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] })

async function restartPostgres(): Promise<void> {
  docker("restart", container)
  for (let tries = 0; tries < 300; tries += 1, await delay(100)) {
    try {
      docker("exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres")
      return
    } catch {
      // Still starting.
    }
  }
  throw new Error("PostgreSQL did not come back in 30 seconds")
}

const databaseName = new URL(database).pathname.slice(1)
/** Reads only: everything the script adds goes through the server. */
const psql = (sql: string, name = "postgres"): string => docker("exec", container, "psql", "-U", "postgres", "-d", name, "-Atc", sql).trim()

/** Until no statement was running at `checks` looks in a row, half a second apart, or three minutes passed. */
async function settled(checks: number): Promise<number> {
  const began = Date.now()
  for (let quiet = 0; quiet < checks && Date.now() - began < 180_000; await delay(500)) {
    quiet = psql("SELECT count(*) FROM pg_stat_activity WHERE state <> 'idle' AND backend_type = 'client backend' AND pid <> pg_backend_pid()") === "0" ? quiet + 1 : 0
  }
  return Date.now() - began
}

interface View { readonly ms: number; readonly from: string; readonly to: string }

async function view(context: BrowserContext, page: TimedPage, trace = false): Promise<View> {
  const tab = await context.newPage()
  try {
    const began = Date.now()
    await tab.goto(BASE_URL + page.path, { waitUntil: "commit" })
    await Promise.all(page.content.map(selector => tab.locator(selector).first().waitFor({ state: "visible", timeout: 90_000 })))
    const ended = Date.now()
    if (trace) {
      const requests = await tab.evaluate(() => performance.getEntries()
        .filter(entry => entry.entryType === "navigation" || entry.entryType === "resource")
        .map(entry => entry as PerformanceResourceTiming)
        .filter(entry => ["navigation", "fetch", "xmlhttprequest"].includes(entry.initiatorType))
        .map(entry => ({ path: new URL(entry.name).pathname, start: entry.startTime, firstByte: entry.responseStart, end: entry.responseEnd })))
      traces.push({ page: page.name, ms: ended - began, requests, ...traceWindow(began, ended) })
    }
    return { from: new Date(began).toISOString(), ms: ended - began, to: new Date(ended).toISOString() }
  } finally {
    await tab.close()
  }
}

const traces: unknown[] = []
function traceWindow(from: number, to: number) {
  return statementTrace(logWindow(new Date(from).toISOString(), new Date(to).toISOString()), from, to)
}

const answerBytes = new Map<string, number>()

async function answer(path: string, token: string): Promise<View> {
  const began = Date.now()
  const response = await fetch(RS_URL + path, { headers: { Authorization: `Bearer ${token}` } })
  const body = await response.text()
  const ended = Date.now()
  if (response.status !== 200) throw new Error(`${path} answered ${response.status}: ${body.slice(0, 300)}`)
  const listed = JSON.stringify(JSON.parse(body)).includes('"messages"')
  if (!listed) throw new Error(`${path} does not list the made-up streams: ${body.slice(0, 300)}`)
  answerBytes.set(path, Buffer.byteLength(body))
  return { from: new Date(began).toISOString(), ms: ended - began, to: new Date(ended).toISOString() }
}

const logWindow = (from: string, to: string): string => execFileSync("sh", ["-c", 'docker logs --since "$1" --until "$2" "$3" 2>&1', "sh", from, to, container], { encoding: "utf8", maxBuffer: 1 << 30 })

interface Statement { readonly ms: number; readonly sql: string; readonly plan: string }

/** The slowest statements of one kind that finished while a page was open. */
function slowStatements(views: readonly View[]): Statement[] {
  const slowest = new Map<string, Statement>()
  for (const { from, to } of views) {
    const log = logWindow(from, to)
    for (const entry of log.split(/\n(?=\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/)) {
      const found = /duration: ([\d.]+) ms\s+plan:\s+Query Text: ([\s\S]*)/.exec(entry)
      if (!found) continue
      const ms = Number(found[1])
      const body = found[2] ?? ""
      const planAt = body.search(/\n\s*[A-Z][A-Za-z ]+ .*\(cost=/)
      const sql = body.slice(0, planAt).replace(/\s+/g, " ").trim()
      const key = sql.split("Query Parameters:")[0] ?? sql
      if ((slowest.get(key)?.ms ?? 0) < ms) slowest.set(key, { ms, plan: body.slice(planAt), sql })
    }
  }
  return [...slowest.values()].sort((a, b) => b.ms - a.ms).slice(0, 5)
}

const cold = new Map<string, View[]>(TIMED.map(timed => [nameOf(timed), []]))
const warm = new Map<string, View[]>(TIMED.map(timed => [nameOf(timed), []]))
const starts: number[] = []
/** The machine's one-minute load, looked at before each round and before each warm lap: other work makes every time longer. */
const loads: number[] = []
const noteLoad = (): string => {
  const now = loadavg()[0] ?? Number.NaN
  loads.push(now)
  return `load ${now.toFixed(0)} on ${cpus().length} processors`
}

mkdirSync(work, { recursive: true })
const browser = await chromium.launch({ executablePath: findChromium() })
try {
  for (let round = 0; round < rounds; round += 1) {
    const load = noteLoad()
    await restartPostgres()
    const target = new URL(database)
    if (values.trace && round === rounds - 1) {
      if (round === 0) throw new Error("Use at least two rounds so app setup is outside the trace")
      target.searchParams.append("options", "-c log_min_duration_statement=0 -c log_parameter_max_length=0")
    }
    const server = await startServer(target.href, work)
    starts.push(server.startMs)
    try {
      const context = await browser.newContext({ viewport: { height: 900, width: 1280 } })
      await signIn(context)
      const token = await mintOwnerToken(context.request, BASE_URL)
      if (round === 0) {
        await addApps(context, name => Number(psql(
          `SELECT count(*) FROM spine_events JOIN oauth_clients USING (client_id) WHERE event_type = 'disclosure.served' AND metadata_json::text LIKE '%${name}%'`,
          databaseName
        )))
        console.log("Records, events, size:", psql("SELECT (SELECT count(*) FROM records), (SELECT count(*) FROM spine_events), pg_size_pretty(pg_database_size(current_database()))", databaseName))
      }
      const look = (timed: typeof TIMED[number]) => typeof timed === "string" ? answer(timed, token) : view(context, timed)
      const first = round % TIMED.length
      for (const timed of [...TIMED.slice(first), ...TIMED.slice(0, first)]) cold.get(nameOf(timed))?.push(await look(timed))
      if (round === rounds - 1) {
        console.log(`Quiet ${await settled(6)} ms after the last cold view`)
        for (const timed of TIMED) await look(timed)
        for (let again = 0; again < rounds; again += 1) {
          noteLoad()
          for (const timed of TIMED) {
            // The page before may have left work running on the server.
            await settled(2)
            const trace = values.trace && again === 0
            const seen = trace && typeof timed !== "string" ? await view(context, timed, true) : await look(timed)
            if (trace && typeof timed === "string") {
              traces.push({ page: timed, ms: seen.ms, ...traceWindow(Date.parse(seen.from), Date.parse(seen.to)) })
            }
            warm.get(nameOf(timed))?.push(seen)
          }
        }
      }
      await context.close()
    } finally {
      await server.stop()
    }
    console.log(`Round ${round + 1} of ${rounds} done (${load}), cold: ${TIMED.map(nameOf).map(name => `${name} ${cold.get(name)?.at(-1)?.ms}`).join(", ")}`)
  }
} finally {
  await browser.close()
}

const rows = TIMED.map(nameOf).map(name => {
  const [first = [], again = []] = [cold.get(name), warm.get(name)]
  const times = (views: readonly View[]) => views.map(each => each.ms)
  return {
    cold: { median: median(times(first)), times: times(first), worst: Math.max(...times(first)) },
    page: name,
    slowCold: slowStatements(first),
    slowWarm: slowStatements(again),
    warm: { median: median(times(again)), times: times(again), worst: Math.max(...times(again)) },
  }
})
const { report, table, over } = reportTable(rows)
console.log(`\nServer and console start: median ${median(starts)} ms, worst ${Math.max(...starts)} ms. Load: median ${median(loads).toFixed(0)}, worst ${Math.max(...loads).toFixed(0)}, on ${cpus().length} processors\n`)
console.log(table)
console.log(`\nSize: ${ANSWERS.map(path => `${path} ${answerBytes.get(path)} bytes`).join(", ")}`)
for (const item of over) {
  const statement = item.slowest
  console.log(`\n${item.page}, ${item.phase}: ${item.status}; slowest statement: ${statement ? Math.round(statement.ms) + " ms  " + statement.sql.slice(0, 220) : "none logged"}`)
}
for (const row of report) {
  for (const [kind, statements] of [["cold", row.slowCold], ["warm", row.slowWarm]] as const) {
    for (const each of statements) console.log(`\n${row.page}, ${kind}: ${Math.round(each.ms)} ms  ${each.sql.slice(0, 220)}`)
  }
}
if (values.out) writeFileSync(values.out, JSON.stringify({ answerBytes: Object.fromEntries(answerBytes), loads, over, report, starts, ...(values.trace && { traces }) }, null, 2))
process.exitCode = checkExitCode(values.check === true, over)
