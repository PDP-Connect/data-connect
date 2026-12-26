// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * File-backed persistence for `RemoteAccessConfig`, owned by the reference
 * server.
 *
 * Reads and writes `remote-access.json` under `PDPP_DATA_DIR` (the same
 * directory the Tauri desktop supervisor already grants this process for
 * `PDPP_DB_PATH` -- see `src-tauri/src/unified.rs::ri_environment`). In the
 * managed desktop stack, `PDPP_DATA_DIR` is `<app-data-dir>/unified`, which is
 * ALSO the directory `src-tauri/src/remote_access.rs::remote_access_config_path`
 * now points at, so the Rust supervisor and this server read and write the
 * exact same file -- one persisted config, not two. A plain self-hosted
 * deployment with no Tauri present gets its own file under its own
 * `PDPP_DATA_DIR` (defaulting next to the SQLite DB path) and applies a
 * changed posture the same way it applies any other reachability change:
 * restart the process.
 */

import { randomUUID } from "node:crypto"
import { statSync } from "node:fs"
import { mkdir, open, readFile, rename, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { DesktopLanPauseReason } from "./reachability/lan-pause.ts"
import {
  offRemoteAccessConfig,
  parseOriginVerification,
  type RemoteAccessConfig,
  validateRemoteAccessConfig,
} from "./remote-access-config.ts"

const REMOTE_ACCESS_CONFIG_FILE = "remote-access.json"

type LoadedRemoteAccessConfig = RemoteAccessConfig & { lan_paused?: DesktopLanPauseReason }

export interface RemoteAccessConfigStore {
  load: () => Promise<LoadedRemoteAccessConfig>
  save: (config: RemoteAccessConfig) => Promise<RemoteAccessConfig>
}

export function remoteAccessConfigPath(dataDir: string): string {
  return join(dataDir, REMOTE_ACCESS_CONFIG_FILE)
}

/** Write beside the file, sync, then rename: a stop halfway leaves the earlier settings whole. */
async function replaceFile(path: string, content: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    const file = await open(temporary, "wx", 0o600)
    try {
      await file.writeFile(content, "utf8")
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

// `onWrite` runs after every save; the server passes the live channel's `bump`.
export function createRemoteAccessConfigStore(
  dataDir: string,
  onWrite: () => void = () => undefined,
  // The supervised process's own boot observation. Never take this from disk or a request.
  observed: { lanPaused?: DesktopLanPauseReason } = {}
): RemoteAccessConfigStore {
  const path = remoteAccessConfigPath(dataDir)

  async function load(): Promise<LoadedRemoteAccessConfig> {
    let content: string
    try {
      content = await readFile(path, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return offRemoteAccessConfig()
      }
      throw new Error(`Failed to read remote-access configuration: ${(error as Error).message}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(content)
    } catch (error) {
      throw new Error(`Failed to parse remote-access configuration: ${(error as Error).message}`)
    }
    const stored = parsed as RemoteAccessConfig
    if (observed.lanPaused && stored?.posture === "my_devices_only") {
      const port = stored.console_port ?? null
      if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
        throw new Error("Stored remote-access configuration is invalid: Pinned console port must be an integer between 1 and 65535.")
      }
      return {
        ...offRemoteAccessConfig(),
        posture: "my_devices_only",
        console_port: port,
        lan_paused: observed.lanPaused,
      }
    }
    const validated = validateRemoteAccessConfig(stored)
    if (!validated.ok) {
      throw new Error(`Stored remote-access configuration is invalid: ${validated.message}`)
    }
    // Validation rebuilds the owner's settings and drops everything else,
    // including the supervisor's observation. Re-attach it here, on the read
    // path only, so the console can show what the supervisor saw. Only for
    // a Public URL: no other posture has a public origin to verify.
    const originVerified =
      validated.config.posture === "public_url"
        ? parseOriginVerification((parsed as { origin_verified?: unknown }).origin_verified)
        : null
    return originVerified ? { ...validated.config, origin_verified: originVerified } : validated.config
  }

  async function save(config: RemoteAccessConfig): Promise<RemoteAccessConfig> {
    // An observation is the supervisor's to write, never a request's.
    const { origin_verified: _observation, ...ownerConfig } = config
    const validated = validateRemoteAccessConfig(ownerConfig)
    if (!validated.ok) {
      throw new Error(validated.message)
    }
    await mkdir(dirname(path), { recursive: true })
    await replaceFile(path, `${JSON.stringify(validated.config, null, 2)}\n`)
    onWrite()
    return validated.config
  }

  return { load, save }
}

/**
 * Whether the saved remote-access posture is anything but "off", for a check that runs on every request.
 * `isOn()` reads only the file's size, inode and modification time; when they change it loads the file again
 * through the store's own validated `load()` and answers "on" until that load settles. A missing file is "off";
 * a file that cannot be read, parsed or validated counts as on. `ready` settles once the first load has.
 */
export function remoteAccessPostureOnReader(dataDir: string): { isOn: () => boolean; ready: Promise<void> } {
  const path = remoteAccessConfigPath(dataDir)
  const store = createRemoteAccessConfigStore(dataDir)
  let loadedStamp: string | null = null
  let loadingStamp: string | null = null
  let on = true
  let ready: Promise<void> = Promise.resolve()
  const isOn = (): boolean => {
    let current: string
    try {
      const stat = statSync(path, { bigint: true })
      current = `${stat.ino}:${stat.size}:${stat.mtimeNs}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return false
      }
      return true
    }
    if (current === loadedStamp) {
      return on
    }
    if (current !== loadingStamp) {
      loadingStamp = current
      ready = store.load().then(
        (config) => {
          if (loadingStamp === current) {
            on = config.posture !== "off"
            loadedStamp = current
          }
        },
        () => {
          if (loadingStamp === current) {
            on = true
            loadedStamp = current
          }
        }
      )
    }
    return true
  }
  isOn()
  return { isOn, ready }
}
