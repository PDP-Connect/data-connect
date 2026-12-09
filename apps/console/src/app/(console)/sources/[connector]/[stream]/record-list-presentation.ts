// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { CanonicalReadWarning } from "../../../lib/read-envelope.ts";
import { type ConnectionNameRow, connectionPresentationName } from "../../../lib/connection-display-name.ts";

export function partialReadSentence(warnings: readonly CanonicalReadWarning[]): string | null {
  return warnings.some((warning) => warning.code === "partial_results") ? "Some records could not be read." : null;
}

/**
 * What an empty list says. A list is called empty only after a complete read;
 * a partial read with nothing in it says the records could not all be read.
 */
export function emptyListNote(warnings: readonly CanonicalReadWarning[]): string {
  return partialReadSentence(warnings) ?? "No records.";
}

/**
 * The data source's name on its record list, the one its source page shows: the service's name when the person has one
 * connection of it, "Service - Account" when they have more. `others` is their other connections of the service, read as the
 * source page reads them; left out (could not be read), the name keeps the account it was saved with. Never the lowercase
 * connector key.
 */
export function sourceDisplayName(
  connection: ConnectionNameRow,
  others?: readonly ConnectionNameRow[],
  formatDate?: (date: string) => string,
): string {
  return connectionPresentationName(connection, others, formatDate).line;
}
