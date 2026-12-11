// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
export function needsHomeSetup({
  noSources,
  everAllowed,
  activeToken,
  known,
}: {
  noSources: boolean;
  everAllowed: boolean;
  activeToken: boolean;
  known: boolean;
}) {
  return known && (noSources || (!everAllowed && !activeToken));
}
