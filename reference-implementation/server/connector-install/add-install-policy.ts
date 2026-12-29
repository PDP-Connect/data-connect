// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const ADD_RELEASE_CHANGED = "connector_add_release_changed";
export const ADD_RELEASE_NOT_OFFERED = "connector_add_not_offered";
/** An update was asked for one release, but the verified catalog now names another. */
export const UPDATE_RELEASE_CHANGED = "connector_update_release_changed";

export function isAddInstallTier(tier: string | null | undefined): boolean {
  return tier === "supported" || tier === "preview";
}

/** `runs_here` is the server's mark on a release in development that the switch and this installation allow. */
export function isAddInstallTarget(
  release: { readonly latest?: boolean; readonly runs_here?: boolean; readonly tier?: string } | null | undefined
): boolean {
  return release?.latest === true && (isAddInstallTier(release.tier) || (release.tier === "development" && release.runs_here === true));
}

/**
 * Whether a recorded hold is about this release. One rule for the server's Update all and the console's rows: a hold
 * says "this exact release asks for review", so it stops that release and no other. A newer release is judged again on
 * its own, also while automatic updates are off and the hold is never re-evaluated.
 */
export function holdAppliesTo(
  held: { readonly digest: string } | null | undefined,
  releaseDigest: string | undefined
): boolean {
  return held != null && releaseDigest !== undefined && held.digest === releaseDigest;
}
