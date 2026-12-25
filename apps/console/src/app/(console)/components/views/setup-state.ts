// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether Home is the "Set up DataConnect" page instead of the usual one. It decides only from what is known at first paint:
 * the data sources. With at least one source it is the usual page; what an assistant can read is the Apps section's to say,
 * once its reads arrive.
 */
export function needsHomeSetup({ noSources, known }: { noSources: boolean; known: boolean }) {
  return known && noSources;
}
