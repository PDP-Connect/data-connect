// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, Socket } from "node:net"
import { createInterface } from "node:readline"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { once } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import { requireDiskFloor } from "../scripts/reachability/disk-floor.mjs"
import { createOwnedConsoleBuild } from "../scripts/test-scratch/console-build-output.mjs"
import {
  assertLoopbackOnly,
  MARKER,
  refuseConsoleEnvFiles,
  refuseExternalTargets,
} from "./harness-safety.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, "..")
const require = createRequire(import.meta.url)
// The one supported isolation: a loopback-only network and PID namespace from
// the vendored wrapper. --pidns lets it reap detached descendants (Playwright's
// browsers) that leave the process group; every PID this harness records lives
// in its own scratch, so the wrapper's opt-in caveat does not apply.
const SANDBOX = [
  join(repo, "scripts/test-sandbox/test-sandbox"),
  "--net",
  "none",
  "--pidns",
  "--",
]

export const signalExitCode = signal =>
  signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1

const interruption = signal =>
  Object.assign(new Error(`E2E interrupted by ${signal}`), { signal })

export function cleanEnvironment(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) =>
      [
        "PATH",
        "LANG",
        "LC_ALL",
        "TEST_TMPDIR",
        "PLAYWRIGHT_BROWSERS_PATH",
        "PLAYWRIGHT_EXECUTABLE_PATH",
      ].includes(name)
    )
  )
}

function diskWaiverEnvironment(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => name.startsWith("PDPP_LOCAL_DISK_"))
  )
}

async function freePort() {
  const server = createServer()
  await new Promise((resolveListen, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolveListen)
  })
  const { port } = server.address()
  await new Promise(resolveClose => server.close(resolveClose))
  return port
}

function groupExists(pid) {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    throw error
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (error.code !== "ESRCH") throw error
  }
}

export async function stopProcess(child) {
  if (!child.pid) return
  signalGroup(child.pid, "SIGTERM")
  const deadline = Date.now() + 3000
  while (groupExists(child.pid) && Date.now() < deadline) await delay(50)
  if (groupExists(child.pid)) signalGroup(child.pid, "SIGKILL")
  // The leader's exit is bounded; completion never waits on stray pipe holders.
  await settleOrTimeout(child.completion, 5000)
  const killedDeadline = Date.now() + 3000
  while (groupExists(child.pid) && Date.now() < killedDeadline) await delay(50)
  if (groupExists(child.pid))
    throw new Error(`E2E process group ${child.pid} did not exit`)
}

async function settleOrTimeout(work, timeoutMs) {
  let timeout
  try {
    return await Promise.race([
      Promise.resolve(work).then(() => true),
      new Promise(resolve => { timeout = setTimeout(() => resolve(false), timeoutMs) }),
    ])
  } finally {
    clearTimeout(timeout)
  }
}

// Only an explicit listener collision is eligible for another fresh start.
// This marker survives the owned harness only if its existing cleanup succeeds.
class StartupPortCollision extends Error {
  constructor(cause) {
    super(cause.message, { cause })
  }
}

export function startupBindError(error, diagnostic = "") {
  const bindFailure = diagnostic.split("\n").some(line => {
    if (/^\s*(?:Error:\s*)?listen EADDRINUSE: address already in use\b/.test(line)) return true
    try {
      const row = JSON.parse(line), detail = row?.err ?? row
      return detail?.code === "EADDRINUSE" && detail?.syscall === "listen"
    } catch { return false }
  })
  if (error?.code === "EADDRINUSE" || bindFailure)
    return new StartupPortCollision(error)
  return error
}

export async function retryPortStartup(start) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await start()
    } catch (error) {
      if (!(error instanceof StartupPortCollision)) throw error
      if (attempt === 3) throw error.cause
    }
  }
}

/** Own all mutable state and process groups, including partial startup failures. */
export async function runOwnedHarness(
  start,
  { timeoutMs = 600_000, onState = () => {}, stopProcessFn = stopProcess } = {}
) {
  const controller = new AbortController()
  const owned = []
  const cleanups = []
  let teardownStarted = false
  let root
  let failure
  let work
  let exitCode = 1
  const reportUnreaped = (reason, recovery = {}) => {
    console.error(
      `Preserved Console build at ${recovery.path ?? "unknown path"}: ${reason}; ownership receipt: ${recovery.receiptPath ?? "unavailable"}`
    )
  }
  const interrupt = signal => controller.abort(interruption(signal))
  const sigint = () => interrupt("SIGINT")
  const sigterm = () => interrupt("SIGTERM")
  process.on("SIGINT", sigint)
  process.on("SIGTERM", sigterm)
  const timeout = setTimeout(
    () => controller.abort(new Error("E2E harness timed out")),
    timeoutMs
  )
  const aborted = new Promise((_, reject) =>
    controller.signal.addEventListener(
      "abort",
      () => reject(controller.signal.reason),
      { once: true }
    )
  )
  // Teardown aborts too, so this rejects on every run. Only the race below
  // observes it; a start that throws before the race must not leave it unhandled.
  aborted.catch(() => {})
  try {
    root = await mkdtemp(
      join(process.env.TEST_TMPDIR || tmpdir(), "dataconnect-e2e-")
    )
    const env = {
      ...cleanEnvironment(),
      HOME: root,
      TMPDIR: root,
      PLAYWRIGHT_BROWSERS_PATH:
        process.env.PLAYWRIGHT_BROWSERS_PATH ||
        join(homedir(), ".cache/ms-playwright"),
    }
    const launch = (
      args,
      { cwd = repo, extraEnv = {}, output = false } = {}
    ) => {
      controller.signal.throwIfAborted()
      const child = spawn(process.execPath, args, {
        cwd,
        env: { ...env, ...extraEnv },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      })
      // Resolve when the leader exits. 'close' also waits for every holder of
      // the pipes, and a descendant that left the group (setsid) can hold them
      // forever: give the tail one second to flush, then drop the pipes.
      child.completion = new Promise((resolveExit, reject) => {
        child.once("error", reject)
        child.once("exit", async (code, signal) => {
          await Promise.race([once(child, "close"), delay(1000)])
          child.stdout.destroy()
          child.stderr.destroy()
          resolveExit(code ?? signalExitCode(signal))
        })
      })
      // Keep rejection observed even if a later startup step fails first.
      child.completion.catch(() => {})
      let tail = ""
      const secrets = [
        extraEnv.PDPP_OWNER_PASSWORD,
        extraEnv.E2E_OWNER_PASSWORD,
        extraEnv.E2E_DESKTOP_PROOF,
        extraEnv.PDPP_OWNER_CREDENTIAL_REVEAL_PROOF,
      ].filter(Boolean)
      const redact = line => {
        for (const secret of secrets)
          line = line.replaceAll(secret, "[redacted]")
        return /cookie|authorization/i.test(line)
          ? "[redacted authentication log]"
          : line
      }
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", chunk => {
          tail = (tail + chunk).slice(-16_384)
        })
        if (output)
          createInterface({ input: stream, crlfDelay: Infinity }).on(
            "line",
            line => console.log(redact(line))
          )
      }
      child.diagnostic = () =>
        tail.split("\n").map(redact).slice(-12).join("\n")
      owned.push(child)
      onState({ root, pid: child.pid })
      return child
    }
    const ownCleanup = (cleanup, recovery) => {
      if (teardownStarted) {
        reportUnreaped("artifact registered after teardown began", recovery)
        return
      }
      cleanups.push({ cleanup, recovery })
    }
    onState({ root })
    work = Promise.resolve(
      start({ root, launch, signal: controller.signal, env, ownCleanup })
    )
    exitCode = await Promise.race([work, aborted])
  } catch (error) {
    failure = error
  } finally {
    teardownStarted = true
    controller.abort(new Error("E2E teardown"))
    clearTimeout(timeout)
    const results = await Promise.allSettled(owned.reverse().map(stopProcessFn))
    // Readiness observes abort; a test process completes once its group exits.
    const workSettled = work ? await settleOrTimeout(work.catch(() => {}), 1000) : true
    const cleanupErrors = results
      .filter(result => result.status === "rejected")
      .map(result => result.reason)
    const failedStops = cleanupErrors.length > 0
    if (failedStops || !workSettled) {
      const reason = failedStops
        ? "an owned process group did not stop cleanly"
        : "startup or acquisition was still running after bounded teardown"
      for (const item of cleanups) reportUnreaped(reason, item.recovery)
    } else {
      for (const item of cleanups.reverse()) {
        try {
          await item.cleanup()
        } catch (error) {
          cleanupErrors.push(error)
          reportUnreaped(`cleanup failed: ${error.message}`, item.recovery)
        }
      }
    }
    try {
      if (root)
        await rm(root, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        })
    } catch (error) {
      cleanupErrors.push(error)
    }
    for (const error of cleanupErrors)
      console.error(`E2E cleanup failed: ${error.message}`)
    if (cleanupErrors.length && exitCode === 0) exitCode = 1
    // Never retry while any earlier owned startup or cleanup is unconfirmed.
    if (failure instanceof StartupPortCollision && (cleanupErrors.length || !workSettled))
      failure = failure.cause
    process.off("SIGINT", sigint)
    process.off("SIGTERM", sigterm)
  }
  if (failure) throw failure
  return exitCode
}

async function waitReady(url, child, signal) {
  const started = performance.now()
  for (;;) {
    signal.throwIfAborted()
    if (child.exitCode !== null || child.signalCode !== null) {
      // completion includes the existing bounded tail drain.
      await child.completion.catch(() => {})
      const diagnostic = child.diagnostic()
      throw startupBindError(new Error(`Server exited during startup\n${diagnostic}`), diagnostic)
    }
    try {
      const response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      })
      await response.body?.cancel()
      if (response.status >= 200 && response.status < 400)
        return ((performance.now() - started) / 1000).toFixed(2)
    } catch (error) {
      if (signal.aborted) throw error
    }
    if (performance.now() - started > 120_000)
      throw new Error(`Server readiness timed out\n${child.diagnostic()}`)
    await delay(200, undefined, { signal })
  }
}

const reachabilityModes = new Map([
  ["--reachability-setup", "setup"],
  ["--reachability", "unknown"],
])

async function startStack({ root, launch, signal, ownCleanup }, args, reuseBuildId) {
  const reachabilityMode = reachabilityModes.get(args.find(arg => reachabilityModes.has(arg)))
  args = args.filter(arg => !reachabilityModes.has(arg))
  // `--console-dev` serves `next dev` so the dev-only `?demo=` routes render;
  // only look.spec.ts uses it, and only to photograph those routes.
  const consoleDev = args.includes("--console-dev")
  args = args.filter(arg => arg !== "--console-dev")
  // `--registry` starts the reference server as the scenes do: the product's own install service,
  // with only its three calls to ghcr.io answered locally (e2e/scenes/world/registry.ts).
  const registry = args.includes("--registry")
  args = args.filter(arg => arg !== "--registry")
  const data = join(root, "data")
  await mkdir(data, { mode: 0o700 })
  const nonce = randomBytes(24).toString("hex")
  const password = randomBytes(32).toString("hex")
  // The desktop window's proof that it is this computer: the console shows "This computer" only to a
  // browser carrying it (cookie pdpp_owner_credential_reveal), as the desktop app's own window does.
  const desktopProof = randomBytes(32).toString("hex")
  await writeFile(join(data, MARKER), nonce, { mode: 0o600 })
  const ports = new Set()
  while (ports.size < 3) ports.add(await freePort())
  const [asPort, rsPort, consolePort] = [...ports]
  const origin = `http://127.0.0.1:${consolePort}`
  const shared = {
    PDPP_DATA_DIR: data,
    PDPP_MANAGED_DESKTOP_HOST: "1",
    PDPP_DB_PATH: join(data, "e2e.sqlite"),
    PDPP_OWNER_PASSWORD: password,
    PDPP_OWNER_CREDENTIAL_REVEAL_PROOF: desktopProof,
    PDPP_REFERENCE_MODE: "composed",
    PDPP_REFERENCE_ORIGIN: origin,
    PDPP_AS_URL: `http://127.0.0.1:${asPort}`,
    PDPP_RS_URL: `http://127.0.0.1:${rsPort}`,
    PDPP_BIND_HOST: "127.0.0.1",
    PDPP_EMBEDDING_DOWNLOAD_ALLOWED: "0",
    PDPP_SEMANTIC_EMBEDDING_BACKEND: "stub",
    AS_PORT: String(asPort),
    RS_PORT: String(rsPort),
  }
  const worldDir = join(data, "world")
  const registryEnvironment = registry
    ? {
        PDPP_SCENE_WORLD: "1",
        SCENE_WORLD_DIR: worldDir,
        PDPP_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
        // A test turns the registry off and must see the server notice within seconds.
        PDPP_CONNECTOR_CATALOG_TTL_MS: "1000",
      }
    : {}
  const entry = registry ? join(here, "scenes/scene-server.ts") : "server/index.ts"
  const reference = launch(["--import", "tsx", ...(reachabilityMode ? [join(repo, "scripts/reachability/reference-fixture.mjs"), reachabilityMode] : [entry])], {
    cwd: join(repo, "reference-implementation"),
    // cleanEnvironment drops the local disk waiver; the fixture applies the same
    // floor check, so hand it the waiver the harness already honoured.
    extraEnv: { ...shared, ...diskWaiverEnvironment(), ...registryEnvironment },
  })
  console.log(
    `Reference startup: ${await waitReady(`${shared.PDPP_AS_URL}/.well-known/oauth-authorization-server`, reference, signal)}s`
  )
  // A production build, not `next dev`: dev opens an HMR websocket whose
  // reconnect refreshes the router and reloads the page, which races the relay
  // test that cuts every socket. The desktop app runs a staged standalone
  // server.js via launch.mjs (scripts/ensure-console-stack.js); staging through
  // stageConsoleStack is a follow-up. `next start` prints a warning because
  // next.config.ts sets `output: "standalone"`; it still serves the build.
  const next = join(repo, "apps/console/node_modules/next/dist/bin/next")
  // A reused build is the one already in apps/console/.next; an owned, empty distDir would hide it.
  const consoleBuild = consoleDev || reuseBuildId
    ? null
    : await createOwnedConsoleBuild(join(repo, "apps/console"))
  if (consoleBuild) {
    ownCleanup(consoleBuild.cleanup, {
      path: consoleBuild.directory,
      receiptPath: consoleBuild.receiptPath,
    })
  }
  const consoleOptions = {
    cwd: join(repo, "apps/console"),
    extraEnv: {
      ...shared,
      ...(consoleBuild ? { PDPP_TEST_NEXT_DIST_DIR: consoleBuild.distDir } : {}),
      NEXT_TELEMETRY_DISABLED: "1",
    },
  }
  if (reachabilityMode) {
    await requireDiskFloor(process.env, repo, 110_000_000_000)
  }
  if (reuseBuildId) {
    console.log(`Reusing verified CI Console build ${reuseBuildId}`)
  } else if (!consoleDev) {
    const buildStarted = performance.now()
    const build = launch([next, "build", "--webpack"], consoleOptions)
    if ((await build.completion) !== 0)
      throw new Error(`Console build failed\n${build.diagnostic()}`)
    console.log(
      `Console build: ${((performance.now() - buildStarted) / 1000).toFixed(2)}s`
    )
  }
  const web = launch(
    [next, consoleDev ? "dev" : "start", ...(consoleDev ? ["--webpack"] : []), "--hostname", "127.0.0.1", "--port", String(consolePort)],
    consoleOptions
  )
  console.log(
    `Console startup (next ${consoleDev ? "dev" : "start"}): ${await waitReady(`${origin}/owner/login`, web, signal)}s`
  )
  const browser = launch(
    [require.resolve("@playwright/test/cli"), "test", ...args],
    {
      cwd: here,
      output: true,
      extraEnv: {
        E2E_BASE_URL: origin,
        E2E_AS_URL: shared.PDPP_AS_URL,
        E2E_RS_URL: shared.PDPP_RS_URL,
        E2E_DATA_DIR: data,
        E2E_OWNER_PASSWORD: password,
        E2E_DESKTOP_PROOF: desktopProof,
        E2E_HARNESS_ROOT: root,
        E2E_HARNESS_NONCE: nonce,
        ...(registry ? { E2E_WORLD_DIR: worldDir } : {}),
        E2E_CONSOLE_MODE: consoleDev ? "dev" : "production",
      },
    }
  )
  const code = await browser.completion
  if (code !== 0) {
    console.error(`Console diagnostics:\n${web.diagnostic()}`)
    console.error(`Reference diagnostics:\n${reference.diagnostic()}`)
  }
  return code
}

// Fd 3 carries the outer-to-inner signal: test-sandbox starts its command with
// `&`, so stdin is /dev/null there. EOF means SIGTERM (also when the outer dies);
// an optional payload names SIGINT.
export function receiveSignals() {
  const channel = new Socket({ fd: 3, readable: true, writable: false })
  let payload = ""
  let stopped = false
  channel.setEncoding("utf8")
  channel.on("data", chunk => {
    payload += chunk
  })
  channel.on("error", () => {})
  channel.on("close", () => {
    if (!stopped)
      process.emit(payload.trim() === "SIGINT" ? "SIGINT" : "SIGTERM")
  })
  return () => {
    stopped = true
    channel.destroy()
  }
}

/** Run `node args` inside the wrapper; fail before any spawn if it is missing. */
export async function runInSandbox(args, wrapper = SANDBOX) {
  if (!existsSync(wrapper[0]))
    throw new Error(
      `${wrapper[0]} is missing, and the E2E harness supports no other isolation. No servers started.`
    )
  const ownedRoot = wrapper === SANDBOX && args.some(arg => reachabilityModes.has(arg))
  const child = spawn(
    wrapper[0],
    ownedRoot
      ? ["--isolate", "cgroup", "--", process.execPath, join(here, "owned-root-sandbox.mjs"), "--", process.execPath, ...args]
      : [...wrapper.slice(1), process.execPath, ...args],
    {
      detached: true,
      stdio: ["ignore", "inherit", "inherit", "pipe"],
      // Fail before any launch if cgroup or bwrap enforcement is missing.
      env: { ...process.env, TEST_SANDBOX_REQUIRE: "1", ...(ownedRoot ? { TEST_SANDBOX_NET: "host" } : {}) },
    }
  )
  const channel = child.stdio[3]
  channel.on("error", () => {})
  let requested
  let killTimer
  const forward = signal => {
    if (requested) return
    requested = signal
    channel.end(`${signal}\n`)
    killTimer = setTimeout(() => signalGroup(child.pid, "SIGKILL"), 20_000)
  }
  const forwardInt = () => forward("SIGINT")
  const forwardTerm = () => forward("SIGTERM")
  process.on("SIGINT", forwardInt)
  process.on("SIGTERM", forwardTerm)
  try {
    return await new Promise((resolveExit, reject) => {
      child.once("error", reject)
      child.once("exit", (code, signal) =>
        resolveExit(
          requested
            ? signalExitCode(requested)
            : (code ?? signalExitCode(signal))
        )
      )
    })
  } finally {
    clearTimeout(killTimer)
    process.off("SIGINT", forwardInt)
    process.off("SIGTERM", forwardTerm)
  }
}

export async function main({
  args = process.argv.slice(2),
  env = process.env,
  consoleDir = join(repo, "apps/console"),
  wrapper = SANDBOX,
  interfaces,
} = {}) {
  // Refuse before namespace setup, process launch, or filesystem writes.
  refuseExternalTargets(env)
  refuseConsoleEnvFiles(consoleDir)
  args = [...args]
  const reusePrefix = "--reuse-ci-console-build="
  const reuseOptions = args.filter(arg => arg.startsWith(reusePrefix))
  const reuseBuildId = reuseOptions[0]?.slice(reusePrefix.length)
  if (reuseOptions.length) {
    if (reuseOptions.length !== 1 || !/^[a-z0-9_-]{1,128}$/i.test(reuseBuildId ?? ""))
      throw new Error("Specify one CI Console build ID")
    if (args.includes("--console-dev"))
      throw new Error("A CI Console build cannot be used with --console-dev")
    const output = join(consoleDir, ".next")
    const buildId = join(output, "BUILD_ID")
    for (const path of [buildId, join(output, "prerender-manifest.json"), join(output, "standalone/apps/console/server.js")])
      if (!existsSync(path)) throw new Error(`CI Console build is incomplete: ${path}`)
    if ((await readFile(buildId, "utf8")).trim() !== reuseBuildId)
      throw new Error("CI Console build ID does not match the artifact receipt")
  }
  const reexeced = args[0] === "--isolated"
  if (reexeced) args.shift()
  // In-place mode trusts the caller. test-sandbox exports TEST_SANDBOX_ACTIVE=1
  // before it checks TEST_SANDBOX_DISABLE or enforcement, and not its network
  // mode, so the flag plus a loopback-only check is no proof; only a
  // DISABLE=1 run is refused. Wanted export: TEST_SANDBOX_NET, for the tool
  // owner. The caller's scope is what reaps detached descendants in place.
  if (reexeced || env.TEST_SANDBOX_ACTIVE === "1") {
    if (env.TEST_SANDBOX_DISABLE === "1")
      throw new Error(
        "TEST_SANDBOX_DISABLE=1 runs without isolation; the E2E harness refuses to start in place."
      )
    assertLoopbackOnly(interfaces)
    const stopReceiving = reexeced ? receiveSignals() : () => {}
    try {
      // `--harness-minutes=N` lifts the 10-minute ceiling for long photo runs.
      const minutes = Number(args.find(arg => arg.startsWith("--harness-minutes="))?.split("=")[1])
      args = args.filter(arg => !arg.startsWith("--harness-minutes=") && !arg.startsWith(reusePrefix))
      return await retryPortStartup(() => runOwnedHarness(state => startStack(state, args, reuseBuildId), Number.isFinite(minutes) && minutes > 0 ? { timeoutMs: minutes * 60_000 } : {}))
    } finally {
      stopReceiving()
    }
  }
  return runInSandbox(
    [fileURLToPath(import.meta.url), "--isolated", ...args],
    wrapper
  )
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main()
    .then(code => {
      process.exitCode = code
    })
    .catch(error => {
      console.error(error.message)
      process.exitCode = signalExitCode(error.signal)
    })
}
