// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Dials: how each outside dependency of a world behaves. One key per dependency in
 * e2e/scenes/DEPENDENCIES.md. A value names a way the real dependency behaves or fails.
 * A dependency with no stand-in yet has one value, the way a world always finds it.
 *
 * Dials live in one control file, `<world dir>/dials.json`. The stand-ins run in two
 * processes (the server and the tool's own fake browser), the scene clock already
 * works this way, and a file outlives a server restart. Live dials are read on every
 * call, so a change takes effect on the next call; boot dials are read when the
 * server starts (they are its environment), so a change needs a restart.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

export const DIAL_VALUES = {
  /** The connector registry (ghcr.io): the catalogue, artifact downloads, manifests. */
  catalogue: ["ok", "down", "slow", "refuses", "denied", "install-fails", "one-install-fails", "empty"],
  /** Whether the disposable server has a key for encrypted sign-in storage. */
  credentialStorage: ["ready", "missing"],
  /** The provider a typed sign-in is checked against (GitHub API, Gmail IMAP). */
  provider: ["ok", "rejects", "down"],
  /** The remote browser a sign-in helper shows. */
  browser: ["ok", "down"],
  /** The search-by-meaning model: stub (no download), off, or a local model that is not on disk. */
  search: ["ok", "off", "model-missing"],
  /** Who keeps the owner password: the install's environment, or the desktop app (generated or chosen). */
  password: ["env", "desktop", "desktop-chosen"],
  /** The desktop app's background service (remote access, start at login, recovery code). "present" starts the stand-in in world/desktop-service.ts. */
  desktopService: ["absent", "present"],
  /** The computer the desktop app runs on: the one the scene runs on, or a Mac. */
  computer: ["this", "mac"],
  /** Remote access providers. No stand-in yet: needs the background service. */
  remoteAccess: ["absent"],
  /** Push notification services. No stand-in yet. */
  push: ["unconfigured"],
  /** Providers behind shared sign-in apps (OAuth token and user-info endpoints). No stand-in yet. */
  signInApp: ["absent"],
  /** Another computer that redeems a pairing code. No stand-in yet; codes are local. */
  pairedComputer: ["none"],
  /** The disk under the data directory. Real; no stand-in. */
  disk: ["real"],
  /** The scene clock (clock.mjs). Moved by scene steps, not by a dial. */
  clock: ["scene"],
} as const

export type DialName = keyof typeof DIAL_VALUES
export type Dials = { readonly [K in DialName]: (typeof DIAL_VALUES)[K][number] }

/** Read on every call by a stand-in (live), or only when the server starts (boot). */
export const DIAL_APPLIES: Record<DialName, "live" | "boot" | "fixed"> = {
  browser: "live",
  catalogue: "live",
  credentialStorage: "boot",
  clock: "fixed",
  computer: "boot",
  desktopService: "boot",
  disk: "fixed",
  pairedComputer: "fixed",
  password: "boot",
  provider: "live",
  push: "fixed",
  remoteAccess: "fixed",
  search: "boot",
  signInApp: "fixed",
}

export const DEFAULT_DIALS: Dials = {
  browser: "ok",
  catalogue: "ok",
  credentialStorage: "ready",
  clock: "scene",
  computer: "this",
  desktopService: "absent",
  disk: "real",
  pairedComputer: "none",
  password: "env",
  provider: "ok",
  push: "unconfigured",
  remoteAccess: "absent",
  search: "ok",
  signInApp: "absent",
}

export class DialError extends Error {}

/** `catalogue=down` -> ["catalogue", "down"], checked against the typed values. */
export function parseDial(text: string): [DialName, string] {
  const [name, value] = text.split("=", 2)
  if (!(name && value !== undefined)) throw new DialError(`A dial is name=value, not "${text}"`)
  if (!(name in DIAL_VALUES)) throw new DialError(`Unknown dial "${name}". Dials: ${Object.keys(DIAL_VALUES).join(", ")}`)
  const allowed = DIAL_VALUES[name as DialName] as readonly string[]
  if (!allowed.includes(value)) throw new DialError(`Dial ${name} takes ${allowed.join(" | ")}, not "${value}"`)
  return [name as DialName, value]
}

export function withDials(base: Dials, changes: Partial<Record<DialName, string>> | readonly string[]): Dials {
  const pairs = Array.isArray(changes)
    ? (changes as readonly string[]).map(parseDial)
    : Object.entries(changes).map(([name, value]) => parseDial(`${name}=${value}`))
  return { ...base, ...Object.fromEntries(pairs) } as Dials
}

export const dialsFile = (worldDir: string) => join(worldDir, "dials.json")

export function readDials(worldDir: string): Dials {
  const file = dialsFile(worldDir)
  if (!existsSync(file)) return DEFAULT_DIALS
  try {
    return { ...DEFAULT_DIALS, ...(JSON.parse(readFileSync(file, "utf8")) as Partial<Dials>) }
  } catch {
    // A half-written file is never read: writes are atomic. Anything else is a broken world.
    throw new DialError(`${file} is not valid JSON`)
  }
}

export function writeDials(worldDir: string, dials: Dials): void {
  const file = dialsFile(worldDir)
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(dials, null, 2)}\n`)
  renameSync(temp, file)
}

/** Environment for the boot dials, merged over the stack's own environment. */
export function bootEnvironment(dials: Dials, worldDir: string): Record<string, string> {
  const env: Record<string, string> = {}
  if (dials.credentialStorage === "missing") env.PDPP_CREDENTIAL_ENCRYPTION_KEY = ""
  if (dials.search === "ok") env.PDPP_SEMANTIC_EMBEDDING_BACKEND = "stub"
  if (dials.search === "off") env.PDPP_SEMANTIC_EMBEDDING_BACKEND = "disabled"
  if (dials.search === "model-missing") {
    // The local model with an empty cache and downloads refused: what an install that never
    // fetched its model (or lost its cache) has.
    env.PDPP_SEMANTIC_EMBEDDING_BACKEND = "local"
    env.PDPP_EMBEDDING_DOWNLOAD_ALLOWED = "0"
    env.PDPP_EMBEDDING_CACHE_DIR = join(worldDir, "empty-model-cache")
  }
  if (dials.password === "desktop" || dials.password === "desktop-chosen") {
    env.PDPP_MANAGED_DESKTOP_HOST = "1"
    env.PDPP_OWNER_PASSWORD_SOURCE = "desktop_generated"
  }
  if (dials.computer === "mac") env.PDPP_DESKTOP_PLATFORM = "darwin"
  return env
}
