// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Says on a pull request what the release would refuse later: a built-in connector older than the published one.
// It runs the release's own check and never fails, because an old connector is no fault of the pull request.

import { spawnSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

const REPAIR = "pnpm --dir packages/local-collector run pin:collection-profiles"

/** Exit codes of `check:collection-profiles`: 0 none too old, 1 too old, anything else: it could not check. */
export function builtInConnectorsNotice(exitCode, output) {
  const rows = output
    .split("\n")
    .filter((line) => /^[\w-]+: built-in .+, published /u.test(line))
  // A failed package command also exits with 1; only the check's own rows prove that it looked.
  if (exitCode === 0 && rows.length > 0) {
    return { warning: null, summary: ["Built-in connectors: none is known to be too old for a release.", ...rows] }
  }
  const old = rows.filter((line) => /\((?:outdated|digest_mismatch|unpinned)\)$/u.test(line))
  if (exitCode === 1 && old.length > 0) {
    const text = `No new version can be released until these built-in connectors are updated: ${old.join("; ")}. To repair: ${REPAIR}`
    return { warning: text, summary: [text] }
  }
  const text = "Could not check whether the built-in connectors are current. The release checks this again."
  return { warning: text, summary: [text] }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const run = spawnSync(
    "pnpm",
    ["--dir", "packages/local-collector", "run", "check:collection-profiles"],
    { encoding: "utf8", timeout: 120_000 }
  )
  const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`
  console.log(output)
  const { warning, summary } = builtInConnectorsNotice(run.status, output)
  if (warning) console.log(`::warning title=Built-in connectors::${warning}`)
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.join("\n\n")}\n`)
  }
}
