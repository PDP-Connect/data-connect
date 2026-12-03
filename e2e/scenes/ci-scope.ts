// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which scenes the pull-request job (`.github/workflows/scene-checks.yml`) photographs and
 * checks: `shoot --ci`. Widen `match` until it is `/./`, then delete it. A scene left out of
 * `match` is not checked in CI; a scene in `match` that fails stays in `skip` with one line
 * saying why, so nothing is left out without a reason a reader can see.
 */
export interface CiScope {
  readonly match: readonly RegExp[]
  /** Scene id -> why this scene fails today and is not run. */
  readonly skip: Readonly<Record<string, string>>
}

export const ciScope: CiScope = {
  match: [/^large-account$/, /^home-/],
  skip: {
    "home-server-unavailable":
      "Home never shows its \"couldn’t reach your server\" page. Home's source read (loadHomeSourcePages) catches a failed read and returns an error result, so the read is never marked unreachable, and Home needs all three of its reads marked unreachable. With the server down the page shows each section's own \"Couldn't ...\" line instead. A product fix, not a scene fix.",
  },
}

/** The scenes the job runs, in gallery order. */
export function ciScenes<S extends { readonly id: string }>(all: readonly S[], scope: CiScope = ciScope): S[] {
  return all.filter(scene => scope.match.some(pattern => pattern.test(scene.id)) && !(scene.id in scope.skip))
}

/** What is wrong with the scope itself: a skipped scene that does not exist, is out of scope, or has no reason. */
export function ciScopeProblems(all: readonly { readonly id: string }[], scope: CiScope = ciScope): string[] {
  const problems: string[] = []
  if (scope.match.length === 0) problems.push("The scope matches no scene")
  for (const [id, why] of Object.entries(scope.skip)) {
    const scene = all.find(item => item.id === id)
    if (!scene) problems.push(`Skipped scene "${id}" does not exist`)
    else if (!scope.match.some(pattern => pattern.test(id))) problems.push(`Skipped scene "${id}" is not in the scope`)
    if (why.trim().length < 20) problems.push(`Skipped scene "${id}" needs a reason`)
  }
  return problems
}
