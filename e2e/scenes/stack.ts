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
import { claimPort, releasePort } from "./claims.ts"
import { startFakeCdp } from "./fake-cdp.ts"
import { startDesktopService } from "./world/desktop-service.ts"
import { bootEnvironment, DEFAULT_DIALS, type Dials, writeDials } from "./world/dials.ts"
import { publish } from "./world/registry.ts"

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
  readonly localRevealProof?: string
  readonly clockFile: string
  readonly codeRoot: string
  /** Dials, the call log and the published registry of this world. */
  readonly worldDir: string
  /**
   * Stop the server and start it again with these dials, as changing an install's environment
   * and restarting it does. Needed for boot dials (search, password). Data and sessions persist.
   */
  readonly restart?: (dials: Dials) => Promise<void>
}

type Launch = (args: string[], options?: { cwd?: string; extraEnv?: Record<string, string>; output?: boolean }) => {
  readonly pid?: number
  readonly exitCode: number | null
  readonly signalCode: string | null
  diagnostic(): string
}

function portFree(port: number): Promise<boolean> {
  return new Promise(done => {
    const server = createServer()
    server.once("error", () => done(false))
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)))
  })
}

/**
 * Free ports from the scene range, never handed out twice by this process.
 * Claimed through claims.ts, so no other `scenes` process on this computer gets them
 * until this one releases them or exits.
 */
export async function takePorts(count: number): Promise<number[]> {
  const ports: number[] = []
  for (let port = PORT_RANGE[0]; port <= PORT_RANGE[1] && ports.length < count; port++) {
    if (!claimPort(port)) continue
    if (await portFree(port)) ports.push(port)
    else releasePort(port)
  }
  if (ports.length < count) {
    releasePorts(ports)
    throw new SceneError("environment", "No free ports left in 18700-18749", "Stop other scene runs or worlds (scenes ls, scenes down <id>), then retry")
  }
  return ports
}

export function releasePorts(ports: readonly number[]) {
  for (const port of ports) releasePort(port)
}

/**
 * Close every scene proxy with its own deadline, returning every error
 * instead of throwing. Ports of proxies whose close did not settle
 * cleanly are quarantined: passed to `releasePortsFn` as the
 * quarantined list so the caller releases every other port but never
 * returns a possibly-still-listening proxy port to the pool. Settled
 * cleanly means the close callback fired with no error, or with a
 * proven ERR_SERVER_NOT_RUNNING. Any other close error quarantines
 * too (the delay proxy's internal deadline resolves its callback with
 * a timeout error while the underlying close may still be pending).
 * `port` is required: an unsettled proxy without one would silently
 * drop out of quarantine and defeat the invariant. The default
 * deadline (3000ms) sits above the delay proxy's internal 1500ms.
 */
/** Out-of-band startup-failure state: never mutate a thrown error. */
const startupFailures = new WeakMap<object, { failedPorts: number[]; portsReleased: boolean }>()
export function sceneListenerCleanupFailedPorts(error: unknown): number[] {
  return (error && typeof error === "object" ? startupFailures.get(error)?.failedPorts : undefined) ?? []
}
function recordStartupFailure(error: unknown, failedPorts: number[]): object {
  const key = error && (typeof error === "object" || typeof error === "function")
    ? error as object
    : new Error(String(error), { cause: error })
  startupFailures.set(key, { failedPorts, portsReleased: startupFailures.get(key)?.portsReleased ?? false })
  return key
}

/**
 * Each listener is closed at most once, through one map shared by the
 * startup and teardown paths, and the verdict is memoized. There is
 * no `!listening` shortcut: a listener whose close was initiated
 * elsewhere already reports `listening === false` while its callback
 * is still pending, and reporting it settled would release a
 * still-bound port. Calling `close` joins that pending close (Node
 * queues the callback until the close completes, then reports
 * ERR_SERVER_NOT_RUNNING), and on a never-listening listener the same
 * error proves it was never running. A clean NOT_RUNNING verdict is
 * not kept memoized, so a listener that later starts listening can
 * still be closed for real; while a close is in flight the entry
 * Servers are single-lifecycle: after a real close, never re-listen
 * the same server object (its close verdict stays memoized); create
 * a new server object for a new lifecycle. NOT_RUNNING is the one
 * exception above, because no lifecycle had started yet.
 * stays, so concurrent callers join it instead of recording a
 * not-listening verdict of their own.
 */
type SceneServer = {
  close(callback: (error?: Error) => void): unknown
  listening?: boolean
  closeAllConnections?: () => void
}
const sceneCloses = new WeakMap<object, Promise<void>>()
function closeSceneServerOnce(server: SceneServer): Promise<void> {
  const existing = sceneCloses.get(server)
  if (existing) return existing
  let notRunning = false
  const closing = new Promise<void>((resolve, reject) => {
    server.close(error => {
      if (!error) resolve()
      else if ((error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING") {
        notRunning = true
        resolve()
      } else reject(error)
    })
  })
  sceneCloses.set(server, closing)
  void closing.then(
    () => { if (notRunning && sceneCloses.get(server) === closing) sceneCloses.delete(server) },
    () => undefined
  )
  return closing
}

/**
 * Release is tracked per server, not per set. Each server is closed
 * and its port handed to a release function exactly once, however
 * calls overlap: a partial overlap ([A] then [A,B]) tears down only
 * the fresh servers, an all-seen or empty set is already torn down
 * and calls no release function at all, and a repeat never releases
 * port claims a later scene has since re-claimed. `releasePortsFn`
 * runs once per call that has fresh servers, with the quarantined
 * ports among those fresh servers and the fresh ports themselves
 * (`tornDownPorts`); it must not release ports outside that fresh
 * set. Servers are marked before any await, so concurrent
 * overlapping calls partition correctly, and a throwing release
 * function still counts as the one release (its error is returned,
 * never retried). Errors from already-torn-down servers are
 * returned again so repeat callers see prior failures.
 */
const proxyTeardowns = new WeakMap<object, Promise<unknown[]>>()
export function teardownSceneProxies(
  proxies: readonly { port: number; server: { close(callback: (error?: Error) => void): unknown } }[],
  releasePortsFn: (quarantinedPorts: readonly number[], tornDownPorts: readonly number[]) => void,
  timeoutMs = 3_000
): Promise<unknown[]> {
  const unique = [...new Map(proxies.map(proxy => [proxy.server, proxy])).values()]
  const seen: Promise<unknown[]>[] = []
  const fresh: typeof unique = []
  const settle = new Map<object, (errors: unknown[]) => void>()
  for (const proxy of unique) {
    const existing = proxyTeardowns.get(proxy.server)
    if (existing) seen.push(existing)
    else {
      fresh.push(proxy)
      proxyTeardowns.set(proxy.server, new Promise<unknown[]>(resolve => settle.set(proxy.server, resolve)))
    }
  }
  return (async (): Promise<unknown[]> => {
    const errors: unknown[] = []
    if (fresh.length) {
      const settledCleanly = fresh.map(() => false)
      const results = await Promise.allSettled(fresh.map((proxy, index) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        return Promise.race([
          closeSceneServerOnce(proxy.server).then(() => { settledCleanly[index] = true }),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(Object.assign(new Error(`scene proxy close timed out after ${timeoutMs}ms`), { code: "SCENE_DEADLINE" })), timeoutMs)
          }),
        ]).finally(() => clearTimeout(timer))
      }))
      const quarantined = fresh.flatMap((proxy, index) => settledCleanly[index] ? [] : [proxy.port])
      let releaseError: unknown
      let releaseThrew = false
      try { releasePortsFn(quarantined, fresh.map(proxy => proxy.port)) } catch (error) { releaseThrew = true; releaseError = error }
      fresh.forEach((proxy, index) => {
        const own: unknown[] = []
        const result = results[index]!
        if (result.status === "rejected") own.push(result.reason ?? new Error("scene proxy close rejected without a reason"))
        if (releaseThrew) own.push(releaseError)
        settle.get(proxy.server)!(own)
        errors.push(...own)
      })
    }
    for (const prior of await Promise.all(seen)) errors.push(...prior)
    return [...new Set(errors)]
  })()
}

/**
 * The one stack teardown every caller shares: close the stack's
 * proxies (ports[3..], in proxy order) and release every port except
 * quarantined ones whose proxy close did not settle cleanly. Returns
 * close/release errors instead of throwing so callers can record them
 * beside any primary error.
 */
const stackTeardowns = new WeakMap<object, Promise<unknown[]>>()
export async function teardownStack(
  stack: { ports: readonly number[]; proxies: readonly { server: { close(callback: (error?: Error) => void): unknown } }[] },
  timeoutMs = 3_000
): Promise<unknown[]> {
  const existing = stackTeardowns.get(stack)
  if (existing) return existing
  const teardown = (async (): Promise<unknown[]> => {
    if (stack.proxies.length > stack.ports.length - 3) {
      // Mapping is broken: an extra proxy's port is unknown, so no
      // port can be proven safe to release. Quarantine them all --
      // but still close every proxy, or they keep listening for the
      // life of the process. The release function releases nothing;
      // proxies past the known ports get a placeholder port that is
      // never released.
      const mappingError = new Error(`teardownStack: ${stack.proxies.length} proxies for ${stack.ports.length} ports; ports quarantined`)
      const closeErrors = await teardownSceneProxies(
        stack.proxies.map((proxy, index) => ({ server: proxy.server, port: stack.ports[3 + index] ?? -1 - index })),
        () => undefined,
        timeoutMs
      )
      return [...closeErrors, mappingError]
    }
    // Release here, not inside teardownSceneProxies: with no proxies
    // (or all already torn down) it calls no release function, yet
    // the non-proxy ports are still this stack's to release once
    // (the stack memo above), and a partial overlap must not
    // re-release an already-torn-down proxy's port.
    let quarantined: readonly number[] = []
    let tornDown: readonly number[] = []
    const errors = await teardownSceneProxies(
      stack.proxies.map((proxy, index) => ({ server: proxy.server, port: stack.ports[3 + index] as number })),
      (quarantinedFresh, tornDownFresh) => { quarantined = quarantinedFresh; tornDown = tornDownFresh },
      timeoutMs
    )
    const nonProxyPorts = stack.ports.filter((_port, index) => index < 3 || index >= 3 + stack.proxies.length)
    try {
      releasePorts([...nonProxyPorts, ...tornDown.filter(port => !quarantined.includes(port))])
    } catch (error) {
      errors.push(error)
    }
    return errors
  })()
  stackTeardowns.set(stack, teardown)
  return teardown
}

async function waitReady(url: string, child: ReturnType<Launch>, signal: AbortSignal): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt++) {
    signal.throwIfAborted()
    if (child.exitCode !== null || child.signalCode !== null)
      throw new SceneError("environment", `A server exited during startup:\n${child.diagnostic()}`, "Run: pnpm --dir e2e run scenes doctor")
    try {
      const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) })
      await response.body?.cancel()
      if (response.status < 500) return
    } catch {
      // Not listening yet.
    }
    await delay(200)
  }
  throw new SceneError("environment", `Timed out waiting for ${url}`, "Run: pnpm --dir e2e run scenes doctor")
}

export function consoleBuildId(codeRoot: string): string | null {
  const file = join(codeRoot, "apps/console/.next/BUILD_ID")
  return existsSync(file) ? readFileSync(file, "utf8").trim() : null
}

type StackOptions = { advertisedOrigin?: string; root: string; launch: Launch; signal: AbortSignal; deployedImage?: boolean; dials?: Dials; catalogueWithdrawn?: readonly string[]; localDesktop?: boolean }
type StartedStack = Stack & { ports: number[]; proxies: DelayProxy[]; diagnostic: () => string }
type SceneListener = { server: import("node:http").Server }

function closeSceneListener(server: SceneListener["server"]): Promise<void> {
  // The shared close-once verdict, bounded for the startup path.
  // The bound is a race, not part of the memoized verdict: a close
  // that settles cleanly after it is still clean for teardown.
  const closing = closeSceneServerOnce(server)
  server.closeAllConnections()
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    closing,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("scene listener close timed out")), 2000)
    }),
  ]).finally(() => clearTimeout(timer))
}

/** Own each listener synchronously, before any later readiness step can fail. */
export async function ownSceneStartupListeners<T>(
  signal: AbortSignal,
  start: (own: <L extends SceneListener>(listener: L, port?: number) => L) => Promise<T>
): Promise<T> {
  const servers = new Set<SceneListener["server"]>()
  const portsByServer = new Map<SceneListener["server"], number>()
  const closeAll = () => Promise.allSettled([...servers].map(closeSceneListener))
  const onAbort = () => { void closeAll() }
  signal.addEventListener("abort", onAbort, { once: true })
  try {
    signal.throwIfAborted()
    const started = await start((listener, port) => {
      // Register the server and its port together, before the abort
      // check: an abort landing here must not leave a started
      // listener owned for cleanup but missing from the quarantine
      // mapping, or its port would be released while it may still
      // be listening.
      servers.add(listener.server)
      if (port !== undefined) portsByServer.set(listener.server, port)
      signal.throwIfAborted()
      return listener
    })
    // An abort after the final own(), while start() was still
    // awaiting, already closed the owned listeners via onAbort.
    // Fail here, inside the try, so the catch path joins those
    // closes and records the failed ports, instead of removing the
    // abort hook and handing out a stack whose listeners are gone.
    signal.throwIfAborted()
    return started
  } catch (error) {
    const serversList = [...servers]
    const results = await Promise.allSettled(serversList.map(closeSceneListener))
    const failures = results.filter(result => result.status === "rejected")
    // Name the listeners whose close did not settle cleanly so the
    // caller can quarantine exactly their ports instead of releasing
    // a possibly-still-listening port to the next scene.
    const failedServers = new Set(serversList.filter((_server, index) => results[index]?.status === "rejected"))
    const failedPorts = [...failedServers].flatMap(server => {
      const port = portsByServer.get(server)
      return port === undefined ? [] : [port]
    })
    if (failures.length) {
      const aggregate = new AggregateError([error, ...failures.map(failure => failure.reason)], `${String(error)}; scene listener cleanup failed`, { cause: error })
      throw recordStartupFailure(aggregate, failedPorts)
    }
    throw recordStartupFailure(error, failedPorts)
  } finally {
    // Ownership transfers to the caller on success: a later abort
    // must not close listeners out from under the running stack.
    signal.removeEventListener("abort", onAbort)
  }
}


export async function startStack(options: StackOptions, codeRoot = repoRoot): Promise<StartedStack> {
  if (!consoleBuildId(codeRoot))
    throw new SceneError("environment", `No console build in ${codeRoot}/apps/console/.next`, "Run: pnpm --dir e2e run scenes doctor --build")
  const ports = await takePorts(6)
  try {
    return await startStackOn(ports, options, codeRoot)
  } catch (error) {
    // The harness stops the processes; give the ports back for the next
    // scene, unless startStackOn already released selectively
    // (quarantining proxy ports whose listener close did not settle).
    if (!(error && typeof error === "object" && startupFailures.get(error)?.portsReleased)) releasePorts(ports)
    throw error
  }
}

async function startStackOn(
  ports: number[],
  { root, launch, signal, deployedImage, dials = DEFAULT_DIALS, catalogueWithdrawn = [], localDesktop, advertisedOrigin }: StackOptions,
  codeRoot: string
): Promise<StartedStack> {
  const [asPort, rsPort, webPort, asProxyPort, rsProxyPort, cdpPort] = ports
  const dataDir = join(root, "data")
  await mkdir(dataDir, { mode: 0o700, recursive: true })
  const password = randomBytes(24).toString("hex")
  const localRevealProof = localDesktop ? randomBytes(24).toString("hex") : undefined
  const clockFile = join(dataDir, "clock.json")
  await writeFile(clockFile, JSON.stringify({ offsetMs: 0 }))
  const baseUrl = `http://127.0.0.1:${webPort}`
  const worldDir = join(dataDir, "world")
  writeDials(worldDir, dials)
  // Before the server starts, so its first autostart read already has the desktop's report.
  if (dials.desktopService === "present") {
    signal.throwIfAborted()
    const stop = startDesktopService(dataDir, worldDir)
    signal.addEventListener("abort", stop, { once: true })
  }
  if (catalogueWithdrawn.length) {
    publish(worldDir, Object.fromEntries(catalogueWithdrawn.map(connector => [connector, { versions: [] }])))
  }
  if (dials.password === "desktop-chosen") {
    // What the desktop app records when the owner picks their own password.
    const { ownerPasswordOwnerSetMarkerPath } = await import(join(codeRoot, "reference-implementation/server/owner-password-owner-set.ts"))
    const marker = ownerPasswordOwnerSetMarkerPath(dataDir) as string
    await mkdir(join(marker, ".."), { recursive: true })
    await writeFile(marker, "{}\n")
  }
  const base = {
    AS_PORT: String(asPort),
    PDPP_AS_URL: `http://127.0.0.1:${asPort}`,
    PDPP_BIND_HOST: "127.0.0.1",
    PDPP_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
    PDPP_DATA_DIR: dataDir,
    PDPP_DB_PATH: join(dataDir, "scene.sqlite"),
    PDPP_EMBEDDING_DOWNLOAD_ALLOWED: "0",
    // SCENES_SELF_HOSTED=1 photographs the same scene as a server someone else runs: no desktop app.
    ...(process.env.SCENES_SELF_HOSTED === "1" ? {} : { PDPP_MANAGED_DESKTOP_HOST: "1", CONSOLE_PUBLIC_URL: baseUrl }),
    PDPP_OWNER_PASSWORD: password,
    ...(localRevealProof ? { PDPP_OWNER_CREDENTIAL_REVEAL_PROOF: localRevealProof } : {}),
    PDPP_REFERENCE_MODE: "composed",
    PDPP_REFERENCE_ORIGIN: advertisedOrigin ?? baseUrl,
    ...(advertisedOrigin ? { PDPP_TRUSTED_HOSTS: `localhost,127.0.0.1,${new URL(advertisedOrigin).hostname}` } : {}),
    PDPP_RS_URL: `http://127.0.0.1:${rsPort}`,
    PDPP_SEMANTIC_EMBEDDING_BACKEND: "stub",
    RS_PORT: String(rsPort),
    PDPP_SCENE_WORLD: "1",
    SCENE_CLOCK_FILE: clockFile,
    SCENE_CODE_ROOT: codeRoot,
    SCENE_WORLD_DIR: worldDir,
  }
  const shared = { ...base, ...bootEnvironment(dials, worldDir) }
  const clock = join(sceneDir, "clock.mjs")
  const startServer = (env: Record<string, string>) =>
    launch(["--import", "tsx", "--import", clock, join(sceneDir, "scene-server.ts")], {
      cwd: join(codeRoot, "reference-implementation"),
      extraEnv: env,
    })
  let server = startServer(shared)
  await waitReady(`${shared.PDPP_AS_URL}/.well-known/oauth-authorization-server`, server, signal)
  let current = dials
  const restart = async (next: Dials) => {
    // The console reads the password keeper from its own environment too: that needs a new world.
    if (next.password !== current.password)
      throw new SceneError("scene", "The password dial cannot change in a running world", "Start the world with --dial password=<value>")
    if (next.computer !== current.computer)
      throw new SceneError("scene", "The computer dial cannot change in a running world", "Start the world with --dial computer=<value>")
    // The proof cookie and the stand-in are set when the world starts: that needs a new world.
    if (next.desktopService !== current.desktopService)
      throw new SceneError("scene", "The desktopService dial cannot change in a running world", "Start the world with --dial desktopService=present")
    current = next
    writeDials(worldDir, next)
    const old = server as ReturnType<Launch> & { completion?: Promise<unknown> }
    if (old.pid) process.kill(-old.pid, "SIGTERM")
    await old.completion
    server = startServer({ ...base, ...bootEnvironment(next, worldDir) })
    await waitReady(`${shared.PDPP_AS_URL}/.well-known/oauth-authorization-server`, server, signal)
  }
  try {
    return await ownSceneStartupListeners(signal, async own => {
    // The console reaches the server through delay proxies so `--loading` can hold its reads.
    const asProxy = own(await startDelayProxy(asProxyPort, shared.PDPP_AS_URL), asProxyPort)
    const rsProxy = own(await startDelayProxy(rsProxyPort, shared.PDPP_RS_URL), rsProxyPort)
    const proxies = [asProxy, rsProxy]
    // The fake remote browser. The scene connector registers its address for an interaction
    // (it reads the address from this file: a connector's environment is filtered).
    const fakeCdp = own(await startFakeCdp(cdpPort as number, worldDir), cdpPort as number)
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
      ["--import", clock, join(codeRoot, "apps/console/node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", String(webPort)],
      {
        cwd: consoleCwd,
        extraEnv: {
          ...shared,
          ...(process.env.SCENES_CONSOLE_TIMEZONE ? { TZ: process.env.SCENES_CONSOLE_TIMEZONE } : {}),
          NEXT_TELEMETRY_DISABLED: "1",
          PDPP_ENABLE_CHAT: "1",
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
      ...(localRevealProof ? { localRevealProof } : {}),
      ports,
      proxies,
      restart,
      rsUrl: shared.PDPP_RS_URL,
      worldDir,
    }
    })
  } catch (error) {
    const quarantined = sceneListenerCleanupFailedPorts(error)
    releasePorts(ports.filter(port => !quarantined.includes(port)))
    const key = recordStartupFailure(error, quarantined)
    startupFailures.get(key)!.portsReleased = true
    throw key
  }
}
