// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { ciScopeProblems, sceneEvidencePlan } from "./ci-scope.ts"
import { scenes } from "./scenes/index.ts"

const [scope, theme, total] = process.argv.slice(2)
const count = Number(total) - 1 // one tooling job, the rest are scene slices
const themes = theme?.split(",") ?? []
if ((scope !== "ci" && scope !== "all") || !Number.isInteger(count) || count < 1 || themes.length === 0
  || themes.some(value => value !== "light" && value !== "dark")) {
  throw new Error("Expected scene scope, themes and matrix job count")
}
const problems = ciScopeProblems(scenes)
if (scope === "ci" && problems.length) throw new Error(problems.join("; "))
const plan = sceneEvidencePlan(scenes, scope, count, themes)
if (plan.parts.some(part => part.scenes.length === 0)) throw new Error("A planned scene part holds no scene")
process.stdout.write(`${JSON.stringify(plan)}\n`)
