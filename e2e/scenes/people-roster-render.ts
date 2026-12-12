// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Prints the console's People roster, as the server renders it, for the roster model given as the first argument,
 * with the stylesheets the roster's parts import. A CSS module's class names are kept as written, so the page that
 * loads this markup can use the module files as they are. Run from `apps/console` with
 * `TSX_TSCONFIG_PATH=tsconfig.json node --import tsx`; `people-roster-phone.test.ts` does.
 */

import { readFileSync } from "node:fs"
import { createRequire } from "node:module"

// tsx loads the console's sources through `require`, so the stand-ins go where `require` looks.
const consoleRequire = createRequire(new URL("../../apps/console/package.json", import.meta.url))
const navigation = consoleRequire.resolve("next/navigation")
consoleRequire.cache[navigation] = {
  exports: { useRouter: () => ({ refresh() {} }) }, filename: navigation, id: navigation, loaded: true,
} as unknown as NodeJS.Module
const styles: string[] = []
const classNames = new Proxy({}, { get: (_, key) => typeof key === "string" && key !== "__esModule" ? key : undefined })
consoleRequire.extensions[".css"] = (module, filename) => {
  if (filename.endsWith(".module.css")) {
    styles.push(readFileSync(filename, "utf8"))
    module.exports = classNames
  }
}

const roster = JSON.parse(process.argv[2] ?? "")
const { createElement } = await import("react")
const { renderToStaticMarkup } = await import("react-dom/server")
const { PeopleRoster } = await import("../../apps/console/src/app/(console)/settings/people/people-roster.tsx")
const done = async () => ({ ok: true as const })
const markup = renderToStaticMarkup(createElement(PeopleRoster, { cancelInvite: done, changePerson: done, inviteAction: null, roster }))
process.stdout.write(JSON.stringify({ markup, styles }))
