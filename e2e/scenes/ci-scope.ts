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

/**
 * The scenes whose checks failed in the sweep of 10 December (and now pass), and the ones that check a screen reader
 * hears the sign-in helper's words once. They run on every pull request, so a page that drifts from its scene fails there.
 */
export const sweptScenes: readonly string[] = [
  "accept-intro-open",
  "accept-invalid",
  "accept-other-person",
  "activity-member",
  "add-signin-form-submitted",
  "app-remove-confirm",
  "app-request-expired-review",
  "approval",
  "approval-shared",
  "apps-member",
  "assistant-completion-four-sources",
  "assistant-completion-three-sources",
  "assistant-connected-questions",
  "assistant-first-read",
  "connect-member",
  "connect-member-provider",
  "explore-member",
  "explore-reads-failed",
  "first-records",
  "first-sync-failed",
  "first-sync-result-read-failed",
  "first-sync-unverified",
  "helper-browser-lost",
  "helper-waiting-for-password",
  "helper-waiting-for-security-code",
  "invite-home",
  "invite-home-long-name",
  "invite-pages",
  "invite-recovery",
  "my-signin",
  "notifications-member",
  "packages-install-verification",
  "people-invite-unavailable",
  "provider-admission",
  "provider-failed",
  "routes-one-source-detail",
  "routes-tools",
  "row-16-some-did-not-come",
  "row-6-first-sync-zero",
  "schedules-member",
  "settings-sections",
  "signin-several-forgot",
  "sync-detail-stopped",
  "today-member",
  "unknown-first-scheduled",
  "unknown-third-scheduled",
]

export const ciScope: CiScope = {
  match: [
    /^approval-order-picker-large$/, /^large-account$/, /^home-/, /^before-invite-/, /^approval-picker-archived-entry$/,
    /^invite-(?:pages|home|recovery)$/, /^desktop-password-(?:unset|chosen)$/,
    /^desktop-settings-(?:this-computer|recovery-code)$/, /^recover-password$/, /^signin-several$/, /^approval-chatgpt-(?:one-source|no-sources)$/,
    /^sources-mixed-six$/, // Website Data sources picture; Home and Explore already match.
    new RegExp(`^(?:${sweptScenes.join("|")})$`),
  ],
  skip: {},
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
