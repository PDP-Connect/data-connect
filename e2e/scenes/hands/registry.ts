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
import { claim, startTime } from "../claims.ts"
import type { Dials } from "../world/dials.ts"

export const WORLDS_HOME = process.env.SCENE_WORLDS_HOME ?? join(homedir(), ".tmp/dc-scenes-worlds")
/** Each world run's trace and pictures, under an id that is never reused (`<world>-<start time>`). */
export const RUNS_HOME = process.env.SCENE_RUNS_HOME ?? join(homedir(), ".tmp/dc-scenes-runs")

export interface WorldState {
  readonly id: string
  readonly status: "starting" | "ready" | "failed" | "stopped"
  readonly pid: number
  /** The host's kernel start time: a reused pid with another start time is not this host. */
  readonly pidStart?: string | null
  readonly scene: string
  readonly url?: string
  readonly size?: string
  readonly signedIn?: boolean
  readonly dials?: Dials
  /** For a person opening `url` in their own browser; the password itself is never printed. */
  readonly passwordFile?: string
  readonly startedAt: string
  /** This run's trace and pictures; kept after the world stops. */
  readonly runDir?: string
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

/** The world's host is still the process that wrote the state (pid and kernel start time). */
export function hostAlive(state: Pick<WorldState, "pid" | "pidStart">): boolean {
  if (!alive(state.pid)) return false
  if (!state.pidStart) return true
  const now = startTime(state.pid)
  return now === null || now === state.pidStart
}

/** The next free id (`w1`, `w2`, ...), claimed for `pid` so two `up`s never share one. */
export function newWorldId(): string {
  mkdirSync(WORLDS_HOME, { recursive: true })
  for (let n = 1; ; n++) {
    const id = `w${n}`
    const state = readState(id)
    if (state && hostAlive(state)) continue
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

/** True while the `up` that took this id still holds its claim (the host may not have written state yet). */
function beingCreated(id: string): boolean {
  try {
    const owner = Number(JSON.parse(readFileSync(join(WORLDS_HOME, `${id}.claim`), "utf8")).pid)
    return Number.isInteger(owner) && alive(owner)
  } catch {
    return false
  }
}

/**
 * Worlds whose host is running. The control directories of stopped worlds are removed; their
 * traces live on under RUNS_HOME. A world still being created is left alone.
 */
export function listWorlds(): WorldState[] {
  if (!existsSync(WORLDS_HOME)) return []
  const out: WorldState[] = []
  for (const name of readdirSync(WORLDS_HOME).filter(item => /^w\d+$/.test(item)).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))) {
    const state = readState(name)
    if (state && hostAlive(state)) out.push(state)
    else if (!beingCreated(name)) rmSync(worldHome(name), { force: true, recursive: true })
  }
  return out
}

export function isRunning(state: WorldState | null): state is WorldState {
  return Boolean(state && hostAlive(state))
}
