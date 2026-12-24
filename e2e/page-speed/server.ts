// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Starts the real server and the built console on a filled throwaway database, and signs the owner in. */

import { type ChildProcess, spawn } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { BrowserContext } from "playwright"

const ROOT = join(import.meta.dirname, "../..")
export const PASSWORD = "made-up-password"
const AS_PORT = 18_761
const RS_PORT = 18_762
const WEB_PORT = 18_763
export const BASE_URL = `http://127.0.0.1:${WEB_PORT}`
export const RS_URL = `http://127.0.0.1:${RS_PORT}`

export interface RunningServer {
  /** Milliseconds from the start of both processes to the first sign-in page. */
  readonly startMs: number
  stop(): Promise<void>
}

async function answers(url: string, child: ChildProcess, name: string): Promise<void> {
  for (const until = Date.now() + 120_000; Date.now() < until; await delay(50)) {
    if (child.exitCode !== null) throw new Error(`The ${name} stopped while starting. Read its log.`)
    const ok = await fetch(url, { redirect: "manual" }).then(response => response.status < 500, () => false)
    if (ok) return
  }
  throw new Error(`The ${name} did not answer in two minutes. Read its log.`)
}

async function end(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return
  const ended = new Promise(resolve => child.once("exit", resolve))
  child.kill("SIGTERM")
  const inTime = await Promise.race([ended.then(() => true), delay(10_000, false)])
  if (!inTime) {
    child.kill("SIGKILL")
    await ended
  }
}

export async function startServer(databaseUrl: string, workDir: string): Promise<RunningServer> {
  if (!existsSync(join(ROOT, "apps/console/.next/BUILD_ID"))) throw new Error("Build the console first: pnpm --dir apps/console run build")
  mkdirSync(join(workDir, "data"), { recursive: true })
  const env = {
    HOME: join(workDir, "data"),
    NODE_ENV: "production",
    PATH: process.env.PATH ?? "",
    AS_PORT: String(AS_PORT),
    CONSOLE_PUBLIC_URL: BASE_URL,
    NEXT_TELEMETRY_DISABLED: "1",
    PDPP_AS_URL: `http://127.0.0.1:${AS_PORT}`,
    PDPP_BIND_HOST: "127.0.0.1",
    PDPP_CREDENTIAL_ENCRYPTION_KEY: "5e".repeat(32),
    PDPP_DATABASE_URL: databaseUrl,
    PDPP_DATA_DIR: join(workDir, "data"),
    PDPP_DB_PATH: join(workDir, "data/unused.sqlite"),
    PDPP_EMBEDDING_DOWNLOAD_ALLOWED: "0",
    PDPP_OWNER_PASSWORD: PASSWORD,
    PDPP_REFERENCE_MODE: "composed",
    PDPP_REFERENCE_ORIGIN: BASE_URL,
    PDPP_RS_URL: RS_URL,
    // Search is not timed here, and a made-up index would only add background work.
    PDPP_SEMANTIC_EMBEDDING_BACKEND: "disabled",
    PDPP_STORAGE_BACKEND: "postgres",
    RS_PORT: String(RS_PORT),
  }
  const launch = (name: string, cwd: string, args: string[]): ChildProcess => {
    const log = openSync(join(workDir, `${name}.log`), "a")
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", log, log] })
    closeSync(log)
    return child
  }
  const began = Date.now()
  const server = launch("server", join(ROOT, "reference-implementation"), ["server/index.ts"])
  const console_ = launch("console", join(ROOT, "apps/console"), [join(ROOT, "apps/console/node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", String(WEB_PORT)])
  const stop = async (): Promise<void> => {
    await Promise.all([end(server), end(console_)])
  }
  try {
    await answers(`http://127.0.0.1:${AS_PORT}/.well-known/oauth-authorization-server`, server, "server")
    await answers(`${BASE_URL}/owner/login`, console_, "console")
  } catch (error) {
    await stop()
    throw error
  }
  return { startMs: Date.now() - began, stop }
}

export async function signIn(context: BrowserContext): Promise<void> {
  const page = await context.newPage()
  await page.goto(`${BASE_URL}/owner/login?return_to=%2Fsettings`)
  await page.locator("input[type=password]").fill(PASSWORD)
  await Promise.all([page.waitForURL(url => !url.pathname.startsWith("/owner/login"), { timeout: 60_000 }), page.keyboard.press("Enter")])
  await page.close()
}
