// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const ADD_RELEASE_CHANGED = "connector_add_release_changed";
export const ADD_RELEASE_NOT_OFFERED = "connector_add_not_offered";

export function isAddInstallTier(tier: string | null | undefined): boolean {
  return tier === "supported" || tier === "preview";
}

export function isAddInstallTarget(
  release: { readonly latest?: boolean; readonly tier?: string } | null | undefined
): boolean {
  return release?.latest === true && isAddInstallTier(release.tier);
}
