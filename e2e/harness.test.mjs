// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import {
  assertHarnessOwnership,
  MARKER,
  refuseConsoleEnvFiles,
  startWatcher,
  TARGET_VARIABLES,
} from "./harness-safety.mjs"
import { cleanEnvironment, main, runOwnedHarness, signalExitCode } from "./harness.mjs"

test("shutdown signal labels map to conventional process result codes", () => {
  assert.equal(signalExitCode("SIGINT"), 130)
  assert.equal(signalExitCode("SIGTERM"), 143)
})

test("unknown and missing shutdown labels remain generic failures", () => {
  assert.equal(signalExitCode("synthetic-label"), 1)
  assert.equal(signalExitCode(undefined), 1)
})

const loopback = { lo: [{ internal: true }] }
const harness = fileURLToPath(new URL("harness.mjs", import.meta.url))

async function snapshot(path) {
  const info = await stat(path)
  return {
    hash: createHash("sha256")
      .update(await readFile(path))
      .digest("hex"),
    mtime: info.mtimeMs,
    size: info.size,
  }
}

test("external targets are refused before process creation or filesystem writes", async t => {
  const root = await mkdtemp(join(tmpdir(), "e2e-refusal-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sentinel = join(root, "autostart.json")
  await writeFile(sentinel, '{"enabled":true}\n')
  const before = await snapshot(sentinel)
  // A preload fails the test if the harness tries to spawn even namespace setup.
  const preload = join(root, "no-spawn.cjs")
  await writeFile(
    preload,
    `const cp = require("node:child_process"); for (const key of ["spawn", "spawnSync", "exec", "execSync", "execFile", "fork"]) cp[key] = () => { console.error("CHILD_STARTED"); process.exit(99) }; require("node:module").syncBuiltinESMExports();`
  )
  const contents = await readdir(root)
  const directoryBefore = await stat(root)
  for (const name of TARGET_VARIABLES) {
    for (const value of [
      name.endsWith("DATA_DIR") ? root : "https://pdpp.example.com",
      "",
    ]) {
      const env = { ...process.env, TEST_TMPDIR: root }
      for (const key of TARGET_VARIABLES) delete env[key]
      env[name] = value
      const result = spawnSync(
        process.execPath,
        ["--require", preload, harness],
        { env, encoding: "utf8" }
      )
      assert.equal(result.status, 1, result.stderr)
      assert.match(
        result.stderr,
        new RegExp(`Refusing externally supplied ${name}`)
      )
      assert.doesNotMatch(result.stderr, /CHILD_STARTED/)
      assert.deepEqual(await snapshot(sentinel), before)
      assert.deepEqual(await readdir(root), contents)
      assert.equal((await stat(root)).mtimeMs, directoryBefore.mtimeMs)
    }
  }
})

test("every console env file except *.example is refused before any spawn", async t => {
  const dir = await mkdtemp(join(tmpdir(), "e2e-env-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, ".env.example"), "")
  refuseConsoleEnvFiles(dir)
  // A missing wrapper would be the next error, so a refusal message proves order.
  const env = { PATH: process.env.PATH }
  const wrapper = [join(dir, "no-such-wrapper")]
  for (const name of [
    ".env",
    ".env.local",
    ".env.development",
    ".env.production",
    ".env.production.local",
    ".env.test.local",
  ]) {
    await writeFile(join(dir, name), "AS_PUBLIC_URL=https://example.com\n")
    await assert.rejects(
      main({ args: [], env, consoleDir: dir, wrapper }),
      new RegExp(`Refusing console environment file apps/console/${name}`)
    )
    await rm(join(dir, name))
  }
})

test("a missing or failing test-sandbox is fatal and no other isolation is tried", async t => {
  const dir = await mkdtemp(join(tmpdir(), "e2e-wrapper-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH }
  await assert.rejects(
    main({ args: [], env, consoleDir: dir, wrapper: [join(dir, "missing")] }),
    /missing, and the E2E harness supports no other isolation/
  )
  // A wrapper that fails never runs the command: its exit status is ours.
  const failing = join(dir, "failing.sh")
  const record = join(dir, "args")
  await writeFile(
    failing,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > ${JSON.stringify(record)}\nprintf '%s' "$TEST_SANDBOX_REQUIRE" > ${JSON.stringify(record + ".require")}\nexit 3\n`,
    { mode: 0o755 }
  )
  assert.equal(
    await main({
      args: ["a.spec.ts"],
      env,
      consoleDir: dir,
      wrapper: [failing],
    }),
    3
  )
  assert.deepEqual((await readFile(record, "utf8")).trim().split("\n"), [
    process.execPath,
    harness,
    "--isolated",
    "a.spec.ts",
  ])
  assert.equal(
    await readFile(record + ".require", "utf8"),
    "1",
    "missing cgroup or bwrap enforcement must fail before any launch"
  )
})

test("inside a sandbox, a network that is not loopback-only is refused before servers start", async t => {
  const dir = await mkdtemp(join(tmpdir(), "e2e-ownership-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const interfaces of [{ ...loopback, eth0: [{ internal: false }] }, {}])
    await assert.rejects(
      main({
        args: [],
        env: { PATH: process.env.PATH, TEST_SANDBOX_ACTIVE: "1" },
        consoleDir: dir,
        interfaces,
      }),
      /loopback-only/
    )
})

test("in place, a sandbox that was disabled is refused before servers start", async t => {
  const dir = await mkdtemp(join(tmpdir(), "e2e-disabled-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await assert.rejects(
    main({
      args: [],
      env: {
        PATH: process.env.PATH,
        TEST_SANDBOX_ACTIVE: "1",
        TEST_SANDBOX_DISABLE: "1",
      },
      consoleDir: dir,
      interfaces: loopback,
    }),
    /TEST_SANDBOX_DISABLE=1/
  )
})

test("ownership guard refuses each unsafe condition before a write", async t => {
  const root = await mkdtemp(join(tmpdir(), "e2e-guard-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const data = join(root, "data")
  const outside = join(root, "outside")
  await mkdir(data)
  await mkdir(outside)
  await writeFile(join(data, MARKER), "nonce")
  await writeFile(join(outside, MARKER), "nonce")
  const sentinel = join(data, "autostart.json")
  await writeFile(sentinel, "original")
  const before = await snapshot(sentinel)
  const env = {
    E2E_BASE_URL: "http://127.0.0.1:1234",
    E2E_HARNESS_ROOT: data,
    E2E_DATA_DIR: data,
    E2E_HARNESS_NONCE: "nonce",
    E2E_OWNER_PASSWORD: "test-only",
  }
  const valid = { ...env, E2E_HARNESS_ROOT: root }
  await assertHarnessOwnership(valid, loopback)
  await symlink(outside, join(data, "escape"))
  const cases = [
    [{ ...valid, E2E_BASE_URL: "" }, loopback, /Missing disposable/],
    [valid, { ...loopback, eth0: [{ internal: false }] }, /loopback-only/],
    [
      { ...valid, E2E_BASE_URL: "https://pdpp.example.com" },
      loopback,
      /must be loopback/,
    ],
    [{ ...env, E2E_DATA_DIR: outside }, loopback, /resolve inside/],
    [
      { ...env, E2E_DATA_DIR: join(data, "escape") },
      loopback,
      /resolve inside/,
    ],
    [
      { ...valid, E2E_HARNESS_NONCE: "wrong" },
      loopback,
      /nonce does not match/,
    ],
    [{ ...valid, E2E_HARNESS_NONCE: "" }, loopback, /Missing disposable/],
  ]
  for (const name of ["E2E_REMOTE_BASE_URL", "E2E_BUFFERING_BASE_URL"]) {
    cases.push([
      { ...valid, [name]: "https://pdpp.example.com" },
      loopback,
      /must be loopback/,
    ])
  }
  for (const [candidate, interfaces, message] of cases) {
    await assert.rejects(async () => {
      await assertHarnessOwnership(candidate, interfaces)
      await writeFile(sentinel, "unsafe write")
    }, message)
    assert.deepEqual(await snapshot(sentinel), before)
  }
})

test("ownership guard fails without an existing owned data path or marker", async t => {
  const root = await mkdtemp(join(tmpdir(), "e2e-owner-missing-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const data = join(root, "data")
  const sentinel = join(root, "sentinel")
  await writeFile(sentinel, "untouched")
  const before = await snapshot(sentinel)
  const env = {
    E2E_BASE_URL: "http://127.0.0.1:1234",
    E2E_HARNESS_ROOT: root,
    E2E_DATA_DIR: data,
    E2E_HARNESS_NONCE: "fixture-nonce",
    E2E_OWNER_PASSWORD: "test-only",
  }
  await t.test("a missing data directory is not created", async () => {
    await assert.rejects(assertHarnessOwnership(env, loopback), { code: "ENOENT", path: data })
    assert.deepEqual(await snapshot(sentinel), before)
  })
  await t.test("an existing data directory without a marker is not adopted", async () => {
    await mkdir(data)
    await assert.rejects(assertHarnessOwnership(env, loopback), { code: "ENOENT", path: join(data, MARKER) })
    await assert.rejects(readFile(join(data, MARKER), "utf8"), { code: "ENOENT" })
    assert.deepEqual(await snapshot(sentinel), before)
  })
})

test("watcher stop waits for an in-flight write and prevents subsequent ticks", async () => {
  let release
  let started
  const inFlight = new Promise(resolve => {
    started = resolve
  })
  const blocked = new Promise(resolve => {
    release = resolve
  })
  let writes = 0
  const stop = startWatcher(async () => {
    started()
    await blocked
    writes++
  }, 1)
  await inFlight
  let stopped = false
  const stopping = stop().then(() => {
    stopped = true
  })
  await delay(10)
  assert.equal(stopped, false, "stop must await the write already in flight")
  release()
  await stopping
  assert.equal(writes, 1)
  await delay(20)
  assert.equal(writes, 1, "no write may start after awaited stop")
})

test("watcher stop surfaces the original asynchronous tick error without retrying it", async () => {
  const error = new Error("fixture write failed")
  let attempts = 0
  const stop = startWatcher(async () => {
    attempts++
    throw error
  }, 1)
  await assert.rejects(stop(), err => err === error)
  await assert.rejects(stop(), err => err === error)
  assert.equal(attempts, 1)
})

for (const reason of [false, null, undefined]) {
  test(`watcher preserves a rejected tick with reason ${String(reason)}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    let ticks = 0
    let rejectTick
    const pending = new Promise((_, reject) => { rejectTick = reject })
    const stop = startWatcher(() => { ticks += 1; return pending }, 1)
    try {
      await Promise.resolve()
      rejectTick(reason)
      await new Promise(resolve => setImmediate(resolve))
      t.mock.timers.tick(1)
      await Promise.resolve()
      assert.equal(ticks, 1)
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await stop().then(
          () => ({ rejected: false }),
          error => ({ rejected: true, error }),
        )
        assert.deepEqual(result, { rejected: true, error: reason })
      }
    } finally {
      await stop().catch(() => {})
    }
  })
}

test("watcher stop also preserves a synchronous tick failure", async () => {
  const stop = startWatcher(() => { throw new TypeError("fixture invalid state") }, 1)
  await assert.rejects(stop(), { name: "TypeError", message: "fixture invalid state" })
})

test("child environment excludes ambient backend, credential, and loader configuration", () => {
  assert.deepEqual(
    cleanEnvironment({
      PATH: "/bin",
      PDPP_DB_PATH: "shared",
      E2E_BASE_URL: "live",
      NODE_OPTIONS: "--require evil",
      DATABASE_URL: "postgres://host",
      HTTP_PROXY: "live",
    }),
    { PATH: "/bin" }
  )
})

test("streamed diagnostics redact a password split between chunks and authentication headers", async () => {
  const lines = []
  const log = console.log
  console.log = line => lines.push(line)
  try {
    assert.equal(
      await runOwnedHarness(async ({ launch }) => {
        const child = launch(
          [
            "-e",
            'process.stdout.write("secret-"); setTimeout(() => { console.log("value"); console.log("Cookie: session-token"); console.error("Authorization: bearer-token") }, 10)',
          ],
          {
            extraEnv: { E2E_OWNER_PASSWORD: "secret-value" },
            output: true,
          }
        )
        return child.completion
      }),
      0
    )
  } finally {
    console.log = log
  }
  assert.ok(lines.includes("[redacted]"))
  assert.doesNotMatch(
    lines.join("\n"),
    /secret-value|session-token|bearer-token/
  )
})

test("owned harness preserves a startup error and removes its scratch directory", async () => {
  const failure = new Error("synthetic startup failure")
  let root
  await assert.rejects(runOwnedHarness(({ root: ownedRoot }) => {
    root = ownedRoot
    throw failure
  }), error => error === failure)
  assert.ok(root)
  await assert.rejects(stat(root), { code: "ENOENT" })
})

test("owned harness preserves a nonzero result and removes its scratch directory", async () => {
  let root
  const result = await runOwnedHarness(async ({ root: ownedRoot }) => {
    root = ownedRoot
    await writeFile(join(root, "fixture.txt"), "scratch fixture")
    return 17
  })
  assert.equal(result, 17)
  assert.ok(root)
  await assert.rejects(stat(root), { code: "ENOENT" })
})

test("the CI Console reuse option rejects missing or mismatched output before launch", async t => {
  const consoleDir = await mkdtemp(join(tmpdir(), "pdpp-console-reuse-test-"))
  t.after(() => rm(consoleDir, { recursive: true, force: true }))
  const options = {
    args: ["--reuse-ci-console-build=ci-build-id"],
    consoleDir,
    env: {},
    wrapper: [join(consoleDir, "never-launch")],
  }
  await assert.rejects(main(options), /CI Console build is incomplete/)
  const output = join(consoleDir, ".next")
  const standalone = join(output, "standalone/apps/console")
  await mkdir(standalone, { recursive: true })
  await writeFile(join(output, "BUILD_ID"), "different-build")
  await writeFile(join(output, "prerender-manifest.json"), "{}")
  await writeFile(join(standalone, "server.js"), "")
  await assert.rejects(main(options), /CI Console build ID does not match/)
  await writeFile(join(output, "BUILD_ID"), "ci-build-id\n")
  await assert.rejects(main(options), /never-launch.*missing/)
  await assert.rejects(main({
    ...options,
    args: [...options.args, "--console-dev"],
  }), /cannot be used with --console-dev/)
})
