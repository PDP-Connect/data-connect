// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReadableChildRelationship } from "@pdpp/display";

/** Rows of one page that may look for children at once; a page is about this long. */
export const CHILD_SUMMARY_LOOKUPS_PER_PAGE = 25;
const LEAD_MAX_CHARS = 120;
const LEAD_LINES = 2;
const NAMED_CHILDREN = 2;
/** Children read per row: enough to name two and count a few more. */
const CHILD_READ_LIMIT = 20;

export interface ChildSummaryRow {
  readonly connectionId?: string | null | undefined;
  readonly connectorId: string;
  readonly recordId: string;
  readonly stream: string;
}

interface ChildPage {
  readonly data: readonly { readonly data?: Record<string, unknown> | null }[];
  readonly has_more?: boolean;
}

export type ChildRecordReader = (
  connectorId: string,
  stream: string,
  opts: { connectionId?: string | null; filter: Record<string, string>; keyPrefix: string; limit: number },
) => Promise<ChildPage>;

function leadLines(data: Record<string, unknown> | null | undefined, fields: readonly string[]): string[] {
  for (const field of fields) {
    const value = data?.[field];
    if (typeof value !== "string") continue;
    const lines = value.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    if (lines.length) return lines;
  }
  return [];
}

function clip(text: string): string {
  return text.length > LEAD_MAX_CHARS ? `${text.slice(0, LEAD_MAX_CHARS - 1).trimEnd()}…` : text;
}

/**
 * What a record with no text of its own leads with: for many children (attachments, files), the first
 * few by name and how many more there are ("report.pdf, photo.jpg and 3 more"); for one child (a mail's
 * body), the first lines of its text. Undefined when the children carry nothing readable.
 */
export function summarizeChildPage(child: ReadableChildRelationship, page: ChildPage): string | undefined {
  if (child.cardinality === "has_one") {
    const lines = leadLines(page.data[0]?.data, child.contentFields).slice(0, LEAD_LINES);
    return lines.length ? clip(lines.join(" ")) : undefined;
  }
  const names = page.data.flatMap((record) => leadLines(record.data, child.contentFields).slice(0, 1)).map(clip);
  if (names.length === 0) return undefined;
  const shown = names.slice(0, NAMED_CHILDREN);
  const list = shown.join(", ");
  const more = page.data.length - shown.length;
  if (page.has_more) return `${list} and more`;
  return more > 0 ? `${list} and ${more} more` : list;
}

/**
 * The lead of each row that has readable children, in the order of `rows` (undefined where there is none).
 * One bounded read per row, for at most CHILD_SUMMARY_LOOKUPS_PER_PAGE rows, each asking the child stream for
 * the records whose foreign key equals the row's key. A failed or empty answer leaves the row without a lead.
 */
export async function summarizeChildren<Row extends ChildSummaryRow>(
  rows: readonly Row[],
  childrenOf: (row: Row) => readonly ReadableChildRelationship[],
  read: ChildRecordReader,
): Promise<(string | undefined)[]> {
  let budget = CHILD_SUMMARY_LOOKUPS_PER_PAGE;
  return Promise.all(rows.map(async (row) => {
    const children = childrenOf(row);
    if (children.length === 0 || budget <= 0) return undefined;
    budget -= 1;
    for (const child of children) {
      try {
        const page = await read(row.connectorId, child.stream, {
          connectionId: row.connectionId ?? null,
          // A bounded range on the child's record key; the foreign key is the residual check that the key
          // prefix was no coincidence. A child whose key does not begin with its parent's is not found.
          filter: { [child.foreignKey]: row.recordId },
          keyPrefix: row.recordId,
          limit: CHILD_READ_LIMIT,
        });
        const summary = summarizeChildPage(child, page);
        if (summary) return summary;
      } catch {
        // The row keeps "No text": a child that cannot be read is not evidence of one.
      }
    }
    return undefined;
  }));
}
