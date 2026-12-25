// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf-8")

/** The commands in lib.rs's `generate_handler!` lists, by the name a page calls them. */
function registeredCommands(): Set<string> {
  const lists = [...read("src-tauri/src/lib.rs").matchAll(/generate_handler!\[(.*?)\n\s*\]/gs)]
  return new Set(
    lists.flatMap(([, list]) =>
      list
        .replace(/#\[[^\]]*\]/g, "")
        .split(",")
        .map(entry => entry.trim().split("::").at(-1) ?? "")
        .filter(Boolean)
    )
  )
}

/** Every command name written in a call to `invoke` or to attach.html's own `attach`. */
const calledCommands = (source: string) =>
  [...source.matchAll(/\b(?:invoke|attach)\(\s*"([a-z_]+)"/g)].map(([, command]) => command)

describe("the commands that the desktop app's own pages call", () => {
  it.each([
    [
      "attach.html",
      ["public/attach.html"],
      [
        "attach_window_view",
        "attach_with_owner_password",
        "attach_with_pairing_code",
        "detach_from_server",
        "inspect_server",
        "preview_attach_target",
      ],
    ],
    // The page hands its bridge to the script, which makes the call.
    [
      "owner-password.html",
      ["public/owner-password.html", "public/passphrase/dialog.js"],
      ["set_desktop_owner_password"],
    ],
    [
      "recovery.html",
      ["public/recovery.html"],
      ["import_database_encryption_recovery_code", "show_startup_recovery_log"],
    ],
    [
      "startup.html",
      ["public/startup.html"],
      ["startup_retry", "startup_show_logs", "startup_window_status"],
    ],
  ])("%s calls only registered commands", (_page, sources, expected) => {
    const called = [...new Set(sources.flatMap(source => calledCommands(read(source))))].sort()
    expect(called).toEqual(expected)
    const registered = registeredCommands()
    expect(called.filter(command => !registered.has(command))).toEqual([])
  })
})
