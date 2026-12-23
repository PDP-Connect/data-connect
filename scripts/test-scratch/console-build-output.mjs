// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"

const OWNER_FILE = ".pdpp-console-build-owner"
const SHARED_CLAIM = "console-build-claim"
const SHARED_RECEIPT = "console-build-receipt.json"
const SHARED_OUTCOME = "console-build-outcome.json"
const BUILD_NAME = /^\.next-test-[0-9a-f-]{36}$/

function readProcessStartTime() {
  return new Date(Date.now() - process.uptime() * 1000).toISOString()
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"))
  } catch {
    return null
  }
}

const readReceipt = directory => readJson(join(directory, OWNER_FILE))

/** A reader sees the whole file or none of it. */
async function publishJson(path, value) {
  const partial = `${path}.${randomUUID()}`
  await writeFile(partial, JSON.stringify(value), { flag: "wx", mode: 0o600 })
  await rename(partial, path)
}

/** Reserve a private Next distDir. Only its matching owner marker permits cleanup. */
export async function createOwnedConsoleBuild(consoleDir) {
  const name = `.next-test-${randomUUID()}`
  const directory = join(consoleDir, name)
  const receipt = {
    ownerPid: process.pid,
    ownerStartTime: readProcessStartTime(),
    path: directory,
    outputDir: join(directory, "output"),
    runId: randomUUID(),
    startedAt: new Date().toISOString(),
  }
  await mkdir(directory, { recursive: false })
  try {
    await writeFile(join(directory, OWNER_FILE), JSON.stringify(receipt), { flag: "wx", mode: 0o600 })
  } catch (error) {
    await rm(directory, { force: true, recursive: true })
    throw error
  }

  let cleaned = false
  return {
    distDir: `${name}/output`,
    outputDir: join(directory, "output"),
    receiptPath: join(directory, OWNER_FILE),
    runId: receipt.runId,
    directory,
    async cleanup() {
      if (cleaned) return false
      const current = await readReceipt(directory)
      if (!current || current.runId !== receipt.runId || current.ownerPid !== receipt.ownerPid) return false
      await rm(directory, { recursive: true, force: false })
      cleaned = true
      return true
    },
  }
}

/** Delete only after the launcher has observed its consumer process exit. */
export async function cleanupOwnedConsoleBuildAfterExit(owned, exitObserved, report = console.error) {
  if (!owned) return true
  if (!exitObserved) {
    report(`Preserved Console build at ${owned.directory}: consumer exit was not observed; ownership receipt: ${owned.receiptPath}`)
    return false
  }
  if (await owned.cleanup()) return true

  try {
    await lstat(owned.directory)
  } catch (error) {
    if (error?.code === "ENOENT") return true
    report(`Preserved Console build at ${owned.directory}: could not verify ownership (${error}); ownership receipt: ${owned.receiptPath}`)
    return false
  }

  report(`Preserved Console build at ${owned.directory}: owner marker is missing or no longer matches this allocation; ownership receipt: ${owned.receiptPath}`)
  return false
}

/** Keep the owned distDir alive for the full build-and-consume callback. */
export async function withOwnedConsoleBuild(consoleDir, use) {
  const owned = await createOwnedConsoleBuild(consoleDir)
  try {
    return await use(owned)
  } finally {
    await owned.cleanup()
  }
}

async function claimSharedBuild(scratchRoot) {
  try {
    await writeFile(join(scratchRoot, SHARED_CLAIM), String(process.pid), { flag: "wx", mode: 0o600 })
    return true
  } catch (error) {
    if (error?.code === "EEXIST") return false
    throw error
  }
}

async function claimantIsGone(scratchRoot) {
  const pid = Number(await readFile(join(scratchRoot, SHARED_CLAIM), "utf8"))
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error?.code === "ESRCH"
  }
}

/**
 * One Console build for all test files of a run. A build needs gigabytes, so two at once can exceed the memory limit of
 * the test sandbox. The first caller in `scratchRoot` builds; the others wait for its outcome, and share a failure too
 * instead of starting the same build again. The launcher removes the output (`removeSharedConsoleBuild`).
 */
export async function sharedConsoleBuild(consoleDir, scratchRoot, build, { pollMs = 250, report = console.error } = {}) {
  const outcomePath = join(scratchRoot, SHARED_OUTCOME)
  const first = await claimSharedBuild(scratchRoot)
  // The test runner kills a file that prints nothing for two minutes.
  const progress = setInterval(() => report(first ? "Building the Console" : "Waiting for the Console build of this run"), 30_000)
  try {
    if (first) {
      let outcome
      try {
        const owned = await createOwnedConsoleBuild(consoleDir)
        await publishJson(join(scratchRoot, SHARED_RECEIPT), { directory: owned.directory, runId: owned.runId })
        await build(owned.distDir)
        outcome = { distDir: owned.distDir }
      } catch (error) {
        outcome = { failure: error instanceof Error ? error.message : String(error) }
      }
      await publishJson(outcomePath, outcome)
    }
    for (;;) {
      const gone = await claimantIsGone(scratchRoot)
      const outcome = await readJson(outcomePath)
      if (outcome?.distDir) return outcome.distDir
      if (outcome) throw new Error(`The Console build of this run failed: ${outcome.failure}`)
      if (gone) throw new Error("The test process that built the Console for this run ended before the build did")
      await new Promise(resolve => setTimeout(resolve, pollMs))
    }
  } finally {
    clearInterval(progress)
  }
}

/** For the launcher, after every process of the run is gone. It outlives the sandbox, so a killed run is cleaned too. */
export async function removeSharedConsoleBuild(scratchRoot, report = console.error) {
  const shared = await readJson(join(scratchRoot, SHARED_RECEIPT))
  if (!shared) return false
  const owner = await readReceipt(shared.directory)
  if (!BUILD_NAME.test(basename(shared.directory)) || !owner || owner.runId !== shared.runId) {
    report(`Preserved Console build at ${shared.directory}: its owner marker does not match this run`)
    return false
  }
  await rm(shared.directory, { recursive: true })
  return true
}
