// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import { sceneEvidencePlan } from "./ci-scope.ts"
import { sceneEvidenceProblems, type SceneEvidence } from "./ci-evidence.ts"

const plan = sceneEvidencePlan([{ id: "home-one" }, { id: "home-two" }, { id: "home-three" }, { id: "home-four" }], "ci", 2, ["light"])
const complete: SceneEvidence[] = plan.parts.map(part => ({
  part: part.part,
  failures: [],
  shots: part.scenes.flatMap(scene => plan.sizes.flatMap(name => plan.themes.map(theme => ({ scene, size: { name }, theme })))),
}))

test("a missing part is not a green scene result", () => {
  const problems = sceneEvidenceProblems(plan, complete.slice(0, 1))
  assert.equal(problems.length, 1)
  assert.match(problems[0]!, /Part 2\/2: missing/)
  for (const scene of plan.parts[1]!.scenes) assert.ok(problems[0]!.includes(scene))
})

test("a part with zero scenes names every missing scene and view", () => {
  const problems = sceneEvidenceProblems(plan, [complete[0]!, { ...complete[1]!, shots: [] }])
  assert.equal(problems.length, plan.parts[1]!.scenes.length * plan.sizes.length * plan.themes.length)
  for (const scene of plan.parts[1]!.scenes) assert.ok(problems.some(problem => problem.includes(scene)))
})

test("complete reports pass, but missing one view or duplicate part fails", () => {
  assert.deepEqual(sceneEvidenceProblems(plan, complete), [])
  assert.match(sceneEvidenceProblems(plan, [{ ...complete[0]!, shots: complete[0]!.shots.slice(1) }, complete[1]!])[0]!, /missing home-/)
  assert.match(sceneEvidenceProblems(plan, [...complete, complete[0]!])[0]!, /reported more than once/)
})
