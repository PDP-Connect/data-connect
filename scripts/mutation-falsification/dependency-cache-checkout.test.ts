// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { load } from "js-yaml"
import { expect, it } from "vitest"

type Step = {
  id?: string
  if?: string
  run?: string
  uses?: string
  with?: Record<string, unknown>
}

it("loads the base cache action when the candidate predates it", () => {
  const actionFile = ".github/actions/dependency-download-cache/action.yml"
  const manifest = readFileSync(actionFile, "utf8")
  const workflow = load(readFileSync(".github/workflows/mutation.yml", "utf8")) as {
    jobs: { mutation: { steps: Step[] } }
  }
  const steps = workflow.jobs.mutation.steps
  const checkouts = steps.filter(step => step.uses?.startsWith("actions/checkout@"))
  const [candidateCheckout, baseCheckout] = checkouts
  const cache = steps.find(step => step.uses?.endsWith("/dependency-download-cache"))

  const fixture = mkdtempSync(join(tmpdir(), "mutation-cache-"))
  try {
    const workspace = join(fixture, "candidate")
    const base = join(fixture, "base")
    mkdirSync(workspace)
    mkdirSync(dirname(join(base, actionFile)), { recursive: true })
    writeFileSync(join(workspace, "package-lock.json"), '{"name":"candidate"}')
    writeFileSync(join(base, "package-lock.json"), '{"name":"base"}')
    writeFileSync(join(base, actionFile), manifest)
    expect(existsSync(join(workspace, actionFile))).toBe(false)

    expect(candidateCheckout?.with).toMatchObject({
      ref: "${{ github.event.pull_request.head.sha || github.sha }}",
      "fetch-depth": 0,
      "persist-credentials": false,
    })
    expect(candidateCheckout?.with?.path).toBeUndefined()
    const baseInputs = baseCheckout?.with
    expect(baseInputs).toMatchObject({
      ref: "${{ github.event.pull_request.base.sha || github.sha }}",
      "persist-credentials": false,
      path: expect.stringMatching(/^[\w.-]+$/),
      "sparse-checkout": `/${dirname(actionFile)}/`,
      "sparse-checkout-cone-mode": false,
    })
    assert(baseCheckout && typeof baseInputs?.path === "string")
    assert(cache?.uses)
    const reservePath = steps.findIndex(step => step.run === `mkdir ${baseInputs.path}`)
    expect(reservePath).toBeGreaterThan(steps.indexOf(candidateCheckout))
    expect(steps.indexOf(baseCheckout)).toBeGreaterThan(reservePath)
    expect(cache.uses).toMatch(/^\.\//)
    expect(steps.indexOf(cache)).toBeGreaterThan(steps.indexOf(baseCheckout))
    expect(cache.if).toBe("steps.cache-action.outputs.present == 'true'")

    const trustedCheckout = resolve(workspace, baseInputs.path)
    expect(dirname(trustedCheckout)).toBe(workspace)
    const actionDir = dirname(actionFile)
    cpSync(join(base, actionDir), join(trustedCheckout, actionDir), { recursive: true })
    const resolvedAction = resolve(workspace, cache.uses, "action.yml")
    expect(resolvedAction).toBe(join(trustedCheckout, actionFile))
    expect(readFileSync(resolvedAction, "utf8")).toBe(manifest)
    expect(manifest).toContain("hashFiles('package-lock.json')")
    expect(readFileSync(join(workspace, "package-lock.json"), "utf8")).toBe('{"name":"candidate"}')
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

it("still runs the job steps when the base predates the cache action", () => {
  const workflow = load(readFileSync(".github/workflows/mutation.yml", "utf8")) as {
    jobs: { mutation: { steps: Step[] } }
  }
  const steps = workflow.jobs.mutation.steps
  const check = steps.find(step => step.id === "cache-action")
  const cache = steps.find(step => step.uses?.endsWith("/dependency-download-cache"))
  assert(check?.run && cache)
  // The cache step is the only step that needs the base's action, and it is skipped
  // when the check finds none; every other step runs either way.
  expect(steps.indexOf(check)).toBeLessThan(steps.indexOf(cache))
  expect(steps.filter(step => step.uses?.startsWith("./") && step !== cache)).toEqual([])

  const fixture = mkdtempSync(join(tmpdir(), "mutation-no-action-"))
  try {
    const run = (withAction: boolean) => {
      const dir = join(fixture, withAction ? "with" : "without")
      mkdirSync(join(dir, ".mutation-base", ".github", "actions"), { recursive: true })
      if (withAction) {
        const action = join(dir, ".mutation-base/.github/actions/dependency-download-cache")
        mkdirSync(action, { recursive: true })
        writeFileSync(join(action, "action.yml"), "name: x\n")
      }
      const output = join(dir, "output")
      writeFileSync(output, "")
      const result = spawnSync("bash", ["-eo", "pipefail", "-c", check.run as string], {
        cwd: dir,
        env: { ...process.env, GITHUB_OUTPUT: output },
        encoding: "utf8",
      })
      expect(result.status).toBe(0)
      return readFileSync(output, "utf8").trim()
    }
    expect(run(false)).toBe("present=false")
    expect(run(true)).toBe("present=true")
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})
