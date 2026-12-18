// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ChildProcess } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"

export async function collectSceneFlushChild(
  child: ChildProcess, start: unknown, { timeoutMs = 10_000, readDelayMs = 500 } = {}
): Promise<{ output: string; code: number | null }> {
  const stdout = child.stdout
  const stdin = child.stdin
  if (!stdout || !stdin) throw new Error("scene flush child needs piped input and output")
  const controller = new AbortController()
  let spawnError: Error | undefined
  let inputError: Error | undefined
  stdin.on("error", error => { inputError = error })
  child.once("error", error => { spawnError = error })
  const closed = new Promise<number | null>(resolve => child.once("close", resolve))
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("scene connector flush child timed out")), timeoutMs)
  })
  const work = async () => {
    stdin.end(`${JSON.stringify(start)}\n`)
    await delay(readDelayMs, undefined, { signal: controller.signal })
    let output = ""
    for await (const chunk of stdout) output += chunk
    const code = await closed
    if (spawnError || inputError) throw spawnError ?? inputError
    return { output, code }
  }
  try {
    return await Promise.race([work(), deadline])
  } catch (error) {
    controller.abort()
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    let reapTimer: ReturnType<typeof setTimeout> | undefined
    const reaped = await Promise.race([
      closed.then(() => true),
      new Promise<boolean>(resolve => { reapTimer = setTimeout(() => resolve(false), 1000) }),
    ])
    clearTimeout(reapTimer)
    if (!reaped) {
      stdin.destroy()
      stdout.destroy()
      child.unref()
      throw new Error("scene connector flush child did not close after being killed", { cause: error })
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}
