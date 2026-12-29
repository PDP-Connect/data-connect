#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Writes scripts/merge-gate-triggers.json: for each workflow other than the
// merge gate, its file, name and the pull_request and merge_group filters GitHub
// applies. The merge gate reads it to know which workflows start for an event
// without parsing YAML. scripts/merge-gate.test.mjs fails when it is stale.
// Usage: node scripts/write-merge-gate-triggers.mjs

import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { load } from "js-yaml"

const FILTER_KEYS = ["types", "branches", "branches-ignore", "paths", "paths-ignore"]

function filter(trigger) {
  if (trigger === undefined) return null
  const kept = {}
  for (const key of FILTER_KEYS) if (trigger?.[key] !== undefined) kept[key] = trigger[key]
  return kept
}

export function buildMergeGateTriggers(root) {
  const dir = join(root, ".github", "workflows")
  return readdirSync(dir)
    .filter((file) => /\.ya?ml$/.test(file) && file !== "merge-gate.yml")
    .sort()
    .map((file) => {
      const workflow = load(readFileSync(join(dir, file), "utf8"))
      const on = typeof workflow.on === "string" ? { [workflow.on]: null } : Array.isArray(workflow.on) ? Object.fromEntries(workflow.on.map((event) => [event, null])) : workflow.on
      return {
        path: `.github/workflows/${file}`,
        name: workflow.name ?? `.github/workflows/${file}`,
        pullRequest: "pull_request" in on ? filter(on.pull_request ?? {}) : null,
        mergeGroup: "merge_group" in on ? filter(on.merge_group ?? {}) : null,
      }
    })
}

export function formatMergeGateTriggers(workflows) {
  return `${JSON.stringify(workflows, null, 2)}\n`
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = new URL("..", import.meta.url).pathname
  writeFileSync(join(root, "scripts", "merge-gate-triggers.json"), formatMergeGateTriggers(buildMergeGateTriggers(root)))
}
