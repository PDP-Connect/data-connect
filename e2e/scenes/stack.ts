// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One disposable stack per scene: the scene server (real reference server,
 * scene connector path, scene clock) on SQLite, and the production console
 * build, on ports from 18700-18749. Process groups and scratch are owned by
 * `runOwnedHarness` from e2e/harness.mjs, so cleanup on error, timeout and
 * signals is the harness's tested cleanup.
 */

import { randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { type DelayProxy, startDelayProxy } from "./delay-proxy.ts"
import { startFakeCdp } from "./fake-cdp.ts"

export const sceneDir = fileURLToPath(new URL(".", import.meta.url))
export const repoRoot = join(sceneDir, "../..")
export const PORT_RANGE = [18700, 18749] as const

export class SceneError extends Error {
  constructor(
    readonly code: "usage" | "environment" | "scene",
    message: string,
    readonly hint: string
  ) {
    super(message)
  }
}

export interface Stack {
  readonly baseUrl: string
  readonly asUrl: string
  readonly rsUrl: string
  readonly dataDir: string
  readonly dbPath: string
  readonly password: string
  readonly clockFile: string
  readonly codeRoot: string
}

type Launch = (args: string[], options?: { cwd?: string; extraEnv?: Record<string, string>; output?: boolean }) => {
  readonly pid?: number
  readonly exitCode: number | null
  readonly signalCode: string | null
  diagnostic(): string
}

const taken = new Set<number>()

function portFree(port: number): Promise<boolean> {
  return new Promise(done => {
    const server = createServer()
    server.once("error", () => done(false))
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)))
  })
}

/** Free ports from the scene range, never handed out twice by this process. */
export async function takePorts(count: number): Promise<number[]> {
  const ports: number[] = []
  for (let port = PORT_RANGE[0]; port <= PORT_RANGE[1] && ports.length < count; port++) {
    if (!taken.has(port) && (await portFree(port))) {
      taken.add(port)
      ports.push(port)
    }
  }
  if (ports.length < count)
    throw new SceneError("environment", "No free ports left in 18700-18749", "Stop other scene runs, then retry: npm --prefix e2e run scenes -- doctor")
  return ports
}

export function releasePorts(ports: readonly number[]) {
  for (const port of ports) taken.delete(port)
}

async function waitReady(url: string, child: ReturnType<Launch>, signal: AbortSignal): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt++) {
    signal.throwIfAborted()
    if (child.exitCode !== null || child.signalCode !== null)
      throw new SceneError("environment", `A server exited during startup:\n${child.diagnostic()}`, "Run: npm --prefix e2e run scenes -- doctor")
    try {
      const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) })
      await response.body?.cancel()
      if (response.status < 500) return
    } catch {
      // Not listening yet.
    }
    await delay(200)
  }
  throw new SceneError("environment", `Timed out waiting for ${url}`, "Run: npm --prefix e2e run scenes -- doctor")
}

export function consoleBuildId(codeRoot: string): string | null {
  const file = join(codeRoot, "apps/console/.next/BUILD_ID")
  return existsSync(file) ? readFileSync(file, "utf8").trim() : null
}

export async function startStack(
  { root, launch, signal, deployedImage }: { root: string; launch: Launch; signal: AbortSignal; deployedImage?: boolean },
  codeRoot = repoRoot
): Promise<Stack & { ports: number[]; proxies: DelayProxy[]; diagnostic: () => string }> {
  if (!consoleBuildId(codeRoot))
    throw new SceneError("environment", `No console build in ${codeRoot}/apps/console/.next`, "Run: npm --prefix e2e run scenes -- doctor --build")
  const ports = await takePorts(6)
  const [asPort, rsPort, webPort, asProxyPort, rsProxyPort, cdpPort] = ports
  const dataDir = join(root, "data")
  await mkdir(dataDir, { mode: 0o700, recursive: true })
  const password = randomBytes(24).toString("hex")
  const clockFile = join(dataDir, "clock.json")
  await writeFile(clockFile, JSON.stringify({ offsetMs: 0 }))
  const baseUrl = `http://127.0.0.1:${webPort}`
  const shared = {
    AS_PORT: String(asPort),
    PDPP_AS_URL: `http://127.0.0.1:${asPort}`,
    PDPP_BIND_HOST: "127.0.0.1",
    PDPP_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
    PDPP_DATA_DIR: dataDir,
    PDPP_DB_PATH: join(dataDir, "scene.sqlite"),
    PDPP_EMBEDDING_DOWNLOAD_ALLOWED: "0",
    PDPP_MANAGED_DESKTOP_HOST: "1",
    PDPP_OWNER_PASSWORD: password,
    PDPP_REFERENCE_MODE: "composed",
    PDPP_REFERENCE_ORIGIN: baseUrl,
    PDPP_RS_URL: `http://127.0.0.1:${rsPort}`,
    PDPP_SEMANTIC_EMBEDDING_BACKEND: "stub",
    RS_PORT: String(rsPort),
    SCENE_CLOCK_FILE: clockFile,
    SCENE_CODE_ROOT: codeRoot,
  }
  const clock = join(sceneDir, "clock.mjs")
  const server = launch(["--import", "tsx", "--import", clock, join(sceneDir, "scene-server.ts")], {
    cwd: join(codeRoot, "reference-implementation"),
    extraEnv: shared,
  })
  await waitReady(`${shared.PDPP_AS_URL}/.well-known/oauth-authorization-server`, server, signal)
  // The console reaches the server through delay proxies so `--loading` can hold its reads.
  const proxies = [
    await startDelayProxy(asProxyPort, shared.PDPP_AS_URL),
    await startDelayProxy(rsProxyPort, shared.PDPP_RS_URL),
  ]
  // The fake remote browser. The scene connector registers its address for an interaction
  // (it reads the address from this file: a connector's environment is filtered).
  const fakeCdp = await startFakeCdp(cdpPort as number)
  await mkdir(join(dataDir, "scene-queue"), { recursive: true })
  await writeFile(join(dataDir, "scene-queue", "cdp-ws"), fakeCdp.wsUrl)
  proxies.push(fakeCdp as unknown as DelayProxy)
  // A deployed image has no connector manifests next to the console: the console reads them
  // from the monorepo's package directories relative to its working directory. Run it from a
  // directory that links the build but has no `node_modules` or `packages` above it.
  let consoleCwd = join(codeRoot, "apps/console")
  if (deployedImage) {
    consoleCwd = join(root, "image/apps/console")
    await mkdir(consoleCwd, { recursive: true })
    for (const entry of await readdir(join(codeRoot, "apps/console")))
      await symlink(join(codeRoot, "apps/console", entry), join(consoleCwd, entry))
  }
  const web = launch(
    ["--import", clock, join(codeRoot, "node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", String(webPort)],
    {
      cwd: consoleCwd,
      extraEnv: {
        ...shared,
        NEXT_TELEMETRY_DISABLED: "1",
        PDPP_AS_URL: `http://127.0.0.1:${asProxyPort}`,
        PDPP_RS_URL: `http://127.0.0.1:${rsProxyPort}`,
      },
    }
  )
  await waitReady(`${baseUrl}/owner/login`, web, signal)
  return {
    asUrl: shared.PDPP_AS_URL,
    baseUrl,
    clockFile,
    codeRoot,
    dataDir,
    dbPath: shared.PDPP_DB_PATH,
    diagnostic: () => `server:\n${server.diagnostic()}\nconsole:\n${web.diagnostic()}`,
    password,
    ports,
    proxies,
    rsUrl: shared.PDPP_RS_URL,
  }
}
