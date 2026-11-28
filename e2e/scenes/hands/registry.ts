// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Running worlds on this computer. Each lives in `~/.tmp/dc-scenes-worlds/<id>/`:
 * `state.json` (what `up` printed), `control.sock` (the host's control socket),
 * `trace.jsonl` (every step), `host.log`, `pictures/`. A world whose host process
 * is gone is not running; `ls` drops its directory.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { claim } from "../claims.ts"
import type { Dials } from "../world/dials.ts"

export const WORLDS_HOME = process.env.SCENE_WORLDS_HOME ?? join(homedir(), ".tmp/dc-scenes-worlds")

export interface WorldState {
  readonly id: string
  readonly status: "starting" | "ready" | "failed" | "stopped"
  readonly pid: number
  readonly scene: string
  readonly url?: string
  readonly size?: string
  readonly signedIn?: boolean
  readonly dials?: Dials
  /** For a person opening `url` in their own browser; the password itself is never printed. */
  readonly passwordFile?: string
  readonly startedAt: string
  readonly error?: { readonly code: string; readonly message: string; readonly hint: string }
}

export const worldHome = (id: string) => join(WORLDS_HOME, id)
export const controlSocket = (id: string) => join(worldHome(id), "control.sock")

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** The next free id (`w1`, `w2`, ...), claimed for `pid` so two `up`s never share one. */
export function newWorldId(): string {
  mkdirSync(WORLDS_HOME, { recursive: true })
  for (let n = 1; ; n++) {
    const id = `w${n}`
    const state = readState(id)
    if (state && alive(state.pid)) continue
    if (claim(join(WORLDS_HOME, `${id}.claim`), `world ${id}`)) {
      rmSync(worldHome(id), { force: true, recursive: true })
      mkdirSync(join(worldHome(id), "pictures"), { recursive: true })
      return id
    }
  }
}

export function readState(id: string): WorldState | null {
  const file = join(worldHome(id), "state.json")
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, "utf8")) as WorldState
  } catch {
    return null
  }
}

export function writeState(state: WorldState): void {
  const file = join(worldHome(state.id), "state.json")
  writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`)
  renameSync(`${file}.tmp`, file)
}

/** Worlds whose host is running. Directories of stopped worlds are removed. */
export function listWorlds(): WorldState[] {
  if (!existsSync(WORLDS_HOME)) return []
  const out: WorldState[] = []
  for (const name of readdirSync(WORLDS_HOME).filter(item => /^w\d+$/.test(item)).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))) {
    const state = readState(name)
    if (state && alive(state.pid)) out.push(state)
    else rmSync(worldHome(name), { force: true, recursive: true })
  }
  return out
}

export function isRunning(state: WorldState | null): state is WorldState {
  return Boolean(state && alive(state.pid))
}
