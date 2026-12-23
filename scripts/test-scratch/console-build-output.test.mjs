// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  cleanupOwnedConsoleBuildAfterExit,
  createOwnedConsoleBuild,
  removeSharedConsoleBuild,
  sharedConsoleBuild,
  withOwnedConsoleBuild,
} from "./console-build-output.mjs"
import { runOwnedHarness, stopProcess } from "../../e2e/harness.mjs"

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "owned-console-build-"))
  t.after(() => rm(root, { force: true, recursive: true }))
  const consoleDir = join(root, "apps", "console")
  await mkdir(consoleDir, { recursive: true })
  return { consoleDir, root }
}

test("an owned build serves its consumer and is removed after the consumer closes", async t => {
  const { consoleDir } = await fixture(t)
  const preexisting = join(consoleDir, ".next")
  await mkdir(preexisting)
  await writeFile(join(preexisting, "developer-build"), "keep")
  let closeConsumer
  let ownedOutput
  let consumerReady
  const ready = new Promise(resolve => { consumerReady = resolve })
  const run = withOwnedConsoleBuild(consoleDir, async owned => {
    ownedOutput = owned.outputDir
    // Fake `next build`: write a marker tree to the selected distDir.
    await mkdir(owned.outputDir)
    await writeFile(join(owned.outputDir, "BUILD_ID"), "fake-build")
    assert.equal(await readFile(join(owned.outputDir, "BUILD_ID"), "utf8"), "fake-build")
    closeConsumer = () => {}
    consumerReady()
    await new Promise(resolve => { closeConsumer = resolve })
  })
  await ready
  await Promise.resolve()
  assert.equal(await readFile(join(ownedOutput, "BUILD_ID"), "utf8"), "fake-build", "output stays while the consumer is alive")
  assert.equal(await readFile(join(preexisting, "developer-build"), "utf8"), "keep")
  closeConsumer()
  await run
  await assert.rejects(readFile(join(ownedOutput, "BUILD_ID")))
  assert.equal(await readFile(join(preexisting, "developer-build"), "utf8"), "keep")
})

test("SIGTERM teardown stops consumers before removing their owned output", async t => {
  const { consoleDir } = await fixture(t)
  const harnessUrl = new URL("../../e2e/harness.mjs", import.meta.url).href
  const ownerUrl = new URL("./console-build-output.mjs", import.meta.url).href
  const source = `
    import { mkdir, writeFile } from "node:fs/promises";
    import { runOwnedHarness } from ${JSON.stringify(harnessUrl)};
    import { createOwnedConsoleBuild } from ${JSON.stringify(ownerUrl)};
    await runOwnedHarness(async ({ launch, ownCleanup, signal }) => {
      const owned = await createOwnedConsoleBuild(${JSON.stringify(consoleDir)});
      await mkdir(owned.outputDir);
      await writeFile(owned.outputDir + "/BUILD_ID", "fake-build");
      ownCleanup(owned.cleanup, { path: owned.directory, receiptPath: owned.receiptPath });
      const interrupted = new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      launch(["-e", "setInterval(() => {}, 1000)"]);
      process.stdout.write(owned.outputDir + "\\n");
      await interrupted;
    }, { timeoutMs: 30000 });
  `
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], { stdio: ["ignore", "pipe", "pipe"] })
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL") })
  let output = ""
  let ready
  const started = new Promise(resolve => { ready = resolve })
  child.stdout.on("data", chunk => {
    output += chunk.toString()
    if (output.includes("\n")) ready()
  })
  const closed = once(child, "close")
  await started
  const outputDir = output.trim()
  assert.ok(outputDir)
  assert.equal(await readFile(join(outputDir, "BUILD_ID"), "utf8"), "fake-build")
  child.kill("SIGTERM")
  const [code, signal] = await closed
  assert.equal(signal, null)
  assert.notEqual(code, 0, "the harness reports the interrupted run as failed")
  await assert.rejects(readFile(join(outputDir, "BUILD_ID")))
})

test("cleanup leaves directories whose owner marker is missing or changed", async t => {
  const { consoleDir } = await fixture(t)
  const missing = await createOwnedConsoleBuild(consoleDir)
  await rm(join(consoleDir, missing.distDir.split("/")[0], ".pdpp-console-build-owner"))
  await mkdir(missing.outputDir)
  await writeFile(join(missing.outputDir, "BUILD_ID"), "keep")
  assert.equal(await missing.cleanup(), false)
  assert.equal(await readFile(join(missing.outputDir, "BUILD_ID"), "utf8"), "keep")

  const changed = await createOwnedConsoleBuild(consoleDir)
  await writeFile(join(consoleDir, changed.distDir.split("/")[0], ".pdpp-console-build-owner"), "someone else")
  await mkdir(changed.outputDir)
  assert.equal(await changed.cleanup(), false)
  assert.equal(await readFile(join(consoleDir, changed.distDir.split("/")[0], ".pdpp-console-build-owner"), "utf8"), "someone else")
})

test("a consumer outliving its recorded owner keeps the output on later allocation", async t => {
  const { consoleDir } = await fixture(t)
  const abandoned = join(consoleDir, ".next-test-dead-owner")
  const outputDir = join(abandoned, "output")
  await mkdir(outputDir, { recursive: true })
  await writeFile(join(outputDir, "BUILD_ID"), "consumer-still-uses-this")
  await writeFile(join(abandoned, ".pdpp-console-build-owner"), JSON.stringify({
    ownerPid: 99_999_999,
    ownerStartTime: "2020-01-01T00:00:00.000Z",
    path: abandoned,
    outputDir,
    runId: "dead-run",
    startedAt: "2020-01-01T00:00:00.000Z",
  }))
  const consumer = spawn(process.execPath, ["-e", `setTimeout(() => process.stdout.write(require('fs').readFileSync(${JSON.stringify(join(outputDir, "BUILD_ID"))}, 'utf8')), 30)`], { stdio: ["ignore", "pipe", "ignore"] })
  const consumed = once(consumer, "close")
  const nextOwner = await createOwnedConsoleBuild(consoleDir)
  const [code] = await consumed
  assert.equal(code, 0)
  assert.equal(await readFile(join(outputDir, "BUILD_ID"), "utf8"), "consumer-still-uses-this")
  assert.ok(nextOwner.directory)
})

test("reference cleanup preserves output without an observed consumer exit", async t => {
  const { consoleDir } = await fixture(t)
  const owned = await createOwnedConsoleBuild(consoleDir)
  await mkdir(owned.outputDir)
  await writeFile(join(owned.outputDir, "BUILD_ID"), "preserve")
  let report = ""
  const cleaned = await cleanupOwnedConsoleBuildAfterExit(owned, false, message => { report = message })
  assert.equal(cleaned, false)
  assert.equal(await readFile(join(owned.outputDir, "BUILD_ID"), "utf8"), "preserve")
  assert.ok(report.includes(owned.receiptPath))
})

test("reference cleanup deletes output after observing consumer exit", async t => {
  const { consoleDir } = await fixture(t)
  const owned = await createOwnedConsoleBuild(consoleDir)
  await mkdir(owned.outputDir)
  await writeFile(join(owned.outputDir, "BUILD_ID"), "remove")
  assert.equal(await cleanupOwnedConsoleBuildAfterExit(owned, true), true)
  await assert.rejects(readFile(join(owned.outputDir, "BUILD_ID")))
})

test("observed consumer exit preserves and reports output with a changed owner marker", async t => {
  const { consoleDir } = await fixture(t)
  const owned = await createOwnedConsoleBuild(consoleDir)
  await mkdir(owned.outputDir)
  await writeFile(join(owned.outputDir, "BUILD_ID"), "preserve")
  const ownerPath = join(consoleDir, owned.distDir.split("/")[0], ".pdpp-console-build-owner")
  const owner = JSON.parse(await readFile(ownerPath, "utf8"))
  await writeFile(ownerPath, JSON.stringify({ ...owner, runId: `${owned.runId}-other` }))
  let report = ""

  const cleaned = await cleanupOwnedConsoleBuildAfterExit(owned, true, message => { report = message })

  assert.equal(cleaned, false)
  assert.equal(await readFile(join(owned.outputDir, "BUILD_ID"), "utf8"), "preserve")
  assert.ok(report.includes(owned.directory))
  assert.ok(report.includes("owner marker is missing or no longer matches"))
  assert.ok(report.includes(owned.receiptPath))
})

test("failed process-group stop preserves and reports its marked Console output", async t => {
  const { consoleDir } = await fixture(t)
  let owned
  let output = ""
  const originalError = console.error
  console.error = (...parts) => { output += `${parts.join(" ")}\n` }
  try {
    await runOwnedHarness(async ({ launch, ownCleanup }) => {
      owned = await createOwnedConsoleBuild(consoleDir)
      await mkdir(owned.outputDir)
      await writeFile(join(owned.outputDir, "BUILD_ID"), "preserve")
      ownCleanup(owned.cleanup, { path: owned.directory, receiptPath: owned.receiptPath })
      launch(["-e", "setInterval(() => {}, 1000)"])
      return 0
    }, {
      stopProcessFn: async child => {
        await stopProcess(child)
        throw new Error("simulated stop failure")
      },
    })
  } finally {
    console.error = originalError
  }
  assert.equal(await readFile(join(owned.outputDir, "BUILD_ID"), "utf8"), "preserve")
  assert.ok(output.includes(owned.directory))
  assert.match(output, /ownership receipt:/)
})

test("late cleanup registration preserves and reports the output", async t => {
  const { consoleDir } = await fixture(t)
  let owned
  let output = ""
  const originalError = console.error
  console.error = (...parts) => { output += `${parts.join(" ")}\n` }
  try {
    await assert.rejects(runOwnedHarness(async ({ ownCleanup, signal }) => {
      owned = await createOwnedConsoleBuild(consoleDir)
      await mkdir(owned.outputDir)
      await writeFile(join(owned.outputDir, "BUILD_ID"), "late")
      await new Promise(resolve => signal.addEventListener("abort", () => setTimeout(() => {
        ownCleanup(owned.cleanup, { path: owned.directory, receiptPath: owned.receiptPath })
        resolve()
      }, 10), { once: true }))
    }, { timeoutMs: 20 }))
  } finally {
    console.error = originalError
  }
  assert.equal(await readFile(join(owned.outputDir, "BUILD_ID"), "utf8"), "late")
  assert.match(output, /registered after teardown began/)
  assert.match(output, /ownership receipt:/)
})

const moduleUrl = new URL("./console-build-output.mjs", import.meta.url).href
const launcher = fileURLToPath(new URL("./run-command.ts", import.meta.url))

/** A test file's process: builds or waits, prints the build it got, and leaves a line in `log` for each build it makes. */
const consumerSource = ({ consoleDir, log, duringBuild = "" }) => `
  import { appendFile, mkdir, writeFile } from "node:fs/promises";
  import { join } from "node:path";
  import { sharedConsoleBuild } from ${JSON.stringify(moduleUrl)};
  const consoleDir = ${JSON.stringify(consoleDir)};
  const distDir = await sharedConsoleBuild(consoleDir, process.env.PDPP_TEST_SCRATCH_ROOT, async distDir => {
    await appendFile(${JSON.stringify(log)}, "build\\n");
    await mkdir(join(consoleDir, distDir));
    ${duringBuild}
    await new Promise(resolve => setTimeout(resolve, 200));
    await writeFile(join(consoleDir, distDir, "BUILD_ID"), "one");
  }, { pollMs: 10 });
  process.stdout.write(distDir + "\\n");
`

async function runNode(args, env = {}) {
  const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", chunk => { stdout += chunk })
  child.stderr.on("data", chunk => { stderr += chunk })
  const [code, signal] = await once(child, "close")
  return { code, signal, stdout, stderr }
}

const buildsIn = async consoleDir => (await readdir(consoleDir)).filter(name => name.startsWith(".next-test-"))

test("the test files of one run share one Console build", async t => {
  const { consoleDir, root } = await fixture(t)
  const log = join(root, "builds")
  const source = consumerSource({ consoleDir, log })
  const runs = await Promise.all(["a", "b", "c"].map(() =>
    runNode(["--input-type=module", "-e", source], { PDPP_TEST_SCRATCH_ROOT: root })))
  for (const run of runs) assert.equal(run.code, 0, run.stderr)
  assert.equal(new Set(runs.map(run => run.stdout)).size, 1)
  assert.equal(await readFile(log, "utf8"), "build\n")
  assert.equal((await buildsIn(consoleDir)).length, 1)

  assert.equal(await removeSharedConsoleBuild(root), true)
  assert.deepEqual(await buildsIn(consoleDir), [])
})

test("a failed Console build fails every waiting file and is not started again", async t => {
  const { consoleDir, root } = await fixture(t)
  let builds = 0
  const build = async () => {
    builds += 1
    throw new Error("out of memory")
  }
  const outcomes = await Promise.allSettled([1, 2].map(() => sharedConsoleBuild(consoleDir, root, build, { pollMs: 10 })))
  for (const outcome of outcomes) assert.match(String(outcome.reason), /Console build of this run failed: out of memory/)
  assert.equal(builds, 1)
})

test("a file whose builder was killed stops waiting", async t => {
  const { consoleDir, root } = await fixture(t)
  const source = consumerSource({ consoleDir, log: join(root, "builds"), duringBuild: 'process.kill(process.pid, "SIGKILL");' })
  const killed = await runNode(["--input-type=module", "-e", source], { PDPP_TEST_SCRATCH_ROOT: root })
  assert.equal(killed.signal, "SIGKILL")
  await assert.rejects(sharedConsoleBuild(consoleDir, root, () => assert.fail("no second build"), { pollMs: 10 }), /ended before the build did/)
})

test("the launcher removes the build of a run that ended, failed or was killed", async t => {
  const { consoleDir, root } = await fixture(t)
  const log = join(root, "builds")
  const endings = { ended: "", failed: 'throw new Error("no");', killed: 'process.kill(process.pid, "SIGKILL");' }
  const inherited = Object.fromEntries(Object.keys(process.env).filter(name => name.startsWith("PDPP_TEST_SCRATCH_")).map(name => [name, undefined]))
  for (const [ending, duringBuild] of Object.entries(endings)) {
    const source = consumerSource({ consoleDir, log, duringBuild })
    const run = await runNode(["--import", "tsx", launcher, "--", process.execPath, "--input-type=module", "-e", source], { ...inherited, TMPDIR: root })
    assert.equal(run.code === 0, ending === "ended", `${ending}: ${run.stderr}`)
    assert.deepEqual(await buildsIn(consoleDir), [], ending)
  }
  assert.equal(await readFile(log, "utf8"), "build\n".repeat(3))
})

test("the launcher keeps a build whose owner marker is not this run's", async t => {
  const { consoleDir, root } = await fixture(t)
  const distDir = await sharedConsoleBuild(consoleDir, root, async () => {})
  const directory = join(consoleDir, distDir.split("/")[0])
  await writeFile(join(directory, ".pdpp-console-build-owner"), JSON.stringify({ runId: "other" }))
  let report = ""
  assert.equal(await removeSharedConsoleBuild(root, message => { report = message }), false)
  assert.equal((await buildsIn(consoleDir)).length, 1)
  assert.ok(report.includes(directory))
})
