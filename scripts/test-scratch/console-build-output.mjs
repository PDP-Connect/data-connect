// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

const OWNER_FILE = ".pdpp-console-build-owner"

function readProcessStartTime() {
  return new Date(Date.now() - process.uptime() * 1000).toISOString()
}

async function readReceipt(directory) {
  try {
    return JSON.parse(await readFile(join(directory, OWNER_FILE), "utf8"))
  } catch {
    return null
  }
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
