// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Owner-scoped choices for which connection/kind pairs appear on Today. */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { dirname } from "node:path"

export interface ShowOnTodayStore {
  list(ownerSubjectId: string): Promise<Array<{ connectionId: string; stream: string }>>
  set(ownerSubjectId: string, connectionId: string, stream: string, show: boolean): Promise<void>
}

export function createShowOnTodayStore(path: string): ShowOnTodayStore {
  let queue: Promise<unknown> = Promise.resolve()
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const pending = queue.then(fn, fn)
    queue = pending.catch(() => undefined)
    return pending
  }
  async function load(): Promise<Record<string, Array<{ connectionId: string; stream: string }>>> {
    try {
      const value: unknown = JSON.parse(await readFile(path, "utf8"))
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Today preferences")
      return value as Record<string, Array<{ connectionId: string; stream: string }>>
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
      throw error
    }
  }
  async function save(value: Record<string, Array<{ connectionId: string; stream: string }>>): Promise<void> {
    await mkdir(dirname(path), { recursive: true })
    const temporary = `${path}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 })
    await rename(temporary, path)
  }
  return {
    list: async ownerSubjectId => (await load())[createHash("sha256").update(ownerSubjectId).digest("hex")] ?? [],
    set: (ownerSubjectId, connectionId, stream, show) => serialize(async () => {
      const all = await load()
      const key = createHash("sha256").update(ownerSubjectId).digest("hex")
      const choices = all[key] ?? []
      const found = choices.some(choice => choice.connectionId === connectionId && choice.stream === stream)
      all[key] = show
        ? choices.filter(choice => choice.connectionId !== connectionId || choice.stream !== stream)
        : found ? choices : [...choices, { connectionId, stream }]
      await save(all)
    }),
  }
}
