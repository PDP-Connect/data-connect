// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const ADD_RELEASE_CHANGED = "connector_add_release_changed";
export const ADD_RELEASE_NOT_OFFERED = "connector_add_not_offered";
/** An update was asked for one release, but the verified catalog now names another. */
export const UPDATE_RELEASE_CHANGED = "connector_update_release_changed";
/** A person who is not an admin asked to change the installed version of a connector, which is an admin's. */
export const UPDATE_NOT_ADMIN = "connector_update_not_admin";

export function isAddInstallTier(tier: string | null | undefined): boolean {
  return tier === "supported" || tier === "preview";
}

export function isAddInstallTarget(
  release: { readonly latest?: boolean; readonly tier?: string } | null | undefined
): boolean {
  return release?.latest === true && isAddInstallTier(release.tier);
}
