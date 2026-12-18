// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isArchivedSource } from "@pdpp/display";
import { sourceConnectionDisplayName, sourcePresentationLines } from "../lib/connection-display-name.ts";
import type { ConnectionNameRow } from "../lib/connection-display-name.ts";
import { personDate } from "../history/day-cut.ts";
import { readPersonDateSettings } from "../history/server-day.ts";
import { listConnectorSummaries } from "../lib/ref-client.ts";
/** Lightweight identity inventory, once per page, never a read per app or permission. */
export async function loadSourceNames(): Promise<Map<string, string>> {
  return (await loadSourceInventory()).names;
}

export interface SourceInventory {
  /** Every data source's name by connection id, archived entries included. */
  readonly names: Map<string, string>;
  /** The ids that are archived entries: records saved from a removed data source, never a connected one. */
  readonly archived: Set<string>;
}

/** {@link loadSourceNames}, plus which of those ids are archived entries. */
export async function loadSourceInventory(): Promise<SourceInventory> {
  const rows: ConnectionNameRow[] = [];
  const archived = new Set<string>();
  const finish = async (): Promise<SourceInventory> => {
    const { language, zone } = await readPersonDateSettings();
    const now = Date.now();
    const lines = sourcePresentationLines(rows, date => personDate(date, zone, language, now));
    const names = new Map(
      rows.map((row) => [
        row.connection_id,
        // An archived entry stands alone on an app's page: "Steam (removed)".
        isArchivedSource(row) ? sourceConnectionDisplayName(row) : lines.get(row.connection_id) ?? "Data source",
      ])
    );
    return { archived, names };
  };
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    const page = await listConnectorSummaries({ sourcesVisibility: true, limit: 100, cursor });
    rows.push(...page.data);
    for (const row of page.data) {
      if (isArchivedSource(row)) archived.add(row.connection_id);
    }
    if (!page.has_more) {
      return finish();
    }
    if (!page.next_cursor || seen.has(page.next_cursor)) {
      throw new Error("Source inventory pagination did not advance");
    }
    cursor = page.next_cursor;
    seen.add(cursor);
  } while (cursor);
  return finish();
}
