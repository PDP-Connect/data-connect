// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
export { archivedEntryName, connectionDisplayName, connectionNameDisambiguators, NO_NAME_FALLBACK, sourceAccountLabels, sourceConnectionDisplayName } from "@pdpp/display";
export type { ConnectionNameRow } from "@pdpp/display";
import type { ConnectionNameRow } from "@pdpp/display";
import { connectionPresentationNames } from "../../../../../../reference-implementation/vendor/display/src/identity/connection-display-name.ts";
export { connectionPresentationNames } from "../../../../../../reference-implementation/vendor/display/src/identity/connection-display-name.ts";
/**
 * THE name of a data source, the same on every page (Home, Data sources, Sync history, an app's
 * page, Explore): the Dec 9 presentation line for each connection id, e.g. "Steam · added Dec 12"
 * or "Spotify · Weekend". Callers pass every row they hold so duplicates are told apart the same
 * way everywhere; a caller must not invent its own plain/account split.
 */
export function sourcePresentationLines(
  rows: readonly ConnectionNameRow[],
  formatDate: (at: string) => string,
): Map<string, string> {
  return new Map([...connectionPresentationNames(rows, formatDate)].map(([id, name]) => [id, name.line]));
}
export { soleLiveConnectionIds, sourceNameBreakParts, sourcePresentationName, type SourceInventoryLiveness, type SourcePresentationName } from "../../../../../../reference-implementation/vendor/display/src/identity/source-presentation-name.ts";
