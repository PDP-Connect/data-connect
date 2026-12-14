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
import { isCommandFileName } from "../../../reference-implementation/server/autostart-store.ts"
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

/** Answer the server's published autostart commands in acceptance order. */
function applyAutostartCommands(dataDir: string, worldDir: string): void {
  const commandsDir = join(dataDir, "autostart-commands")
  const commands: AutostartCommand[] = []
  for (const name of readdirSync(commandsDir)) {
    if (!isCommandFileName(name) || existsSync(join(dataDir, "autostart-results", name))) continue
    let command: AutostartCommand | null
    try {
      command = JSON.parse(readFileSync(join(commandsDir, name), "utf8")) as AutostartCommand | null
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      continue
    }
    if (command?.commandId !== name.slice(0, -5) || command.kind !== "set_autostart_enabled" ||
        typeof command.desiredEnabled !== "boolean" || typeof command.createdAt !== "string") continue
    commands.push(command)
  }
  commands.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  for (const command of commands) {
    const resultPath = join(dataDir, "autostart-results", `${command.commandId}.json`)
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
  }
}

/**
 * Start the stand-in in a world's data directory: report launch at login
 * off, then watch for change commands. The timer is unref'd, so it never
 * keeps a scene process alive. Stop it when the world is torn down.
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
  const timer = setInterval(() => applyAutostartCommands(dataDir, worldDir), 250)
  timer.unref()
  return () => clearInterval(timer)
}
