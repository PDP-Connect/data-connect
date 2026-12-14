// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The desktop app's background service, as far as Settings reads it.
 *
 * What the console asks for, traced from the settings page:
 * - "This computer" and "Recovery code" show only in the desktop app's own
 *   window: the proof cookie matching `PDPP_OWNER_CREDENTIAL_REVEAL_PROOF`
 *   (settings/page.tsx, lib/owner-credential-client.ts). The stack sets that
 *   proof for `localDesktop` scenes and seed.ts plants the cookie.
 * - Launch at login, start minimized and keep-running read the reference
 *   server (`/v1/owner/autostart`, `/v1/owner/app-config` through
 *   desktop-settings-actions.ts). App config is the server's own store with
 *   defaults, so it answers without the desktop. Autostart is the desktop's
 *   report: until the desktop writes `autostart-state.json` in the data
 *   directory the server answers "not reported" and the toggle is disabled
 *   with "couldn't read this setting". A change writes a command file under
 *   `autostart-commands/` for the desktop to apply and answer under
 *   `autostart-results/` (the same files e2e/live-settings.spec.ts fakes).
 * - The recovery code is exported by the server itself
 *   (`/v1/owner/recovery-kit/export`, recovery-key-actions.ts) after the
 *   owner re-enters their password. No desktop call is involved, so this
 *   stand-in answers none of it and no practice code is invented: scenes
 *   photograph the row in its normal, unrevealed state.
 * - Remote access is a separate service (DEPENDENCIES.md row 11); scenes
 *   that need its row quiet use the existing `healthyReachability` reply.
 *
 * So the smallest stand-in is the autostart report plus the command watcher,
 * with launch at login initially off, as on a fresh install.
 */

import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { logCall } from "./call-log.ts"

interface AutostartCommand {
  commandId: string
  kind: "set_autostart_enabled"
  desiredEnabled: boolean
  createdAt: string
}

function writeJson(path: string, value: object): void {
  const temporary = `${path}.${randomUUID()}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, "utf8")
  renameSync(temporary, path)
}

/** The report the desktop keeps current: what launch at login is set to. */
function reportAutostart(dataDir: string, enabled: boolean): void {
  writeJson(join(dataDir, "autostart-state.json"), {
    enabled,
    error: null,
    observedAt: new Date().toISOString(),
    revision: randomUUID(),
  })
}

/**
 * Answer every autostart change command the server has written and not yet
 * had answered, the way the desktop watcher does. Returns how many were
 * answered, so a test can drive it without waiting for the watcher tick.
 */
export function applyAutostartCommands(dataDir: string, worldDir: string): number {
  const commandsDir = join(dataDir, "autostart-commands")
  if (!existsSync(commandsDir)) return 0
  const commands: AutostartCommand[] = []
  for (const name of readdirSync(commandsDir)) {
    if (/^ast_[A-Za-z0-9_-]+\.json$/.test(name)) {
      commands.push(JSON.parse(readFileSync(join(commandsDir, name), "utf8")) as AutostartCommand)
    }
  }
  commands.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  let answered = 0
  for (const command of commands) {
    const resultPath = join(dataDir, "autostart-results", `${command.commandId}.json`)
    if (existsSync(resultPath)) continue
    reportAutostart(dataDir, command.desiredEnabled)
    writeJson(resultPath, { ...command, status: "succeeded", enabled: command.desiredEnabled, error: null })
    logCall(worldDir, {
      answer: "ok",
      caller: "desktop-settings",
      dependency: "desktopService",
      detail: { enabled: command.desiredEnabled },
      dial: "present",
      operation: "autostart-command",
    })
    answered += 1
  }
  return answered
}

/**
 * Start the stand-in in a world's data directory: report launch at login
 * off, then watch for change commands. The timer is unref'd, so it never
 * keeps a scene process alive; the returned stop is for tests.
 */
export function startDesktopService(dataDir: string, worldDir: string): () => void {
  mkdirSync(join(dataDir, "autostart-commands"), { recursive: true })
  mkdirSync(join(dataDir, "autostart-results"), { recursive: true })
  reportAutostart(dataDir, false)
  logCall(worldDir, {
    answer: "ok",
    caller: "scene-stack",
    dependency: "desktopService",
    detail: { enabled: false },
    dial: "present",
    operation: "autostart-report",
  })
  const timer = setInterval(() => {
    try {
      applyAutostartCommands(dataDir, worldDir)
    } catch {
      // A half-written command file is answered on the next tick.
    }
  }, 250)
  timer.unref()
  return () => clearInterval(timer)
}
