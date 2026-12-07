// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface AppPresentationInput {
  readonly hrefId: string;
  readonly lastRead: string | null;
  readonly sources: readonly string[];
  readonly state: "reading" | "stopped" | "waiting";
  readonly presentationIdentity?: string;
  /** The name and place the app list searches by. A group's search covers every member, not only the primary. */
  readonly name?: string;
  readonly place?: string;
}

/** Deliberately cannot be passed to grant or registration mutation helpers. */
export interface AppPresentationRow {
  readonly hrefId: string;
  readonly lastRead: string | null;
  readonly sources: readonly string[];
  /**
   * The text the app list matches for this row: every member's name and place, the same fields the search uses for
   * a single registration. Grouping is a presentation step, so the search must match what the group represents,
   * all its registrations; otherwise grouping hides apps from search.
   */
  readonly searchText: string;
  readonly earlier: readonly { readonly hrefId: string; readonly lastRead: string | null }[];
}

export function verifiedPresentationIdentity(origin: string | null, name: string, returnsHere: boolean): string | undefined {
  if (!origin || !name.trim() || returnsHere) return undefined;
  const parsed = URL.parse(origin);
  if (parsed?.protocol !== "https:" || parsed.origin !== origin) return undefined;
  return JSON.stringify([origin, name.trim()]);
}

function timestamp(value: string | null): number {
  const time = Date.parse(value ?? "");
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

export function presentAppRegistrations(entries: readonly AppPresentationInput[]): AppPresentationRow[] {
  const groups = new Map<string, AppPresentationInput[]>();
  for (const entry of entries) {
    const key = entry.presentationIdentity ? `verified:${entry.presentationIdentity}` : `registration:${entry.hrefId}`;
    const previous = groups.get(key);
    if (previous) previous.push(entry);
    else groups.set(key, [entry]);
  }
  return [...groups.values()].flatMap((entries) => {
    const ordered = [...entries].sort((a, b) =>
      Number(b.state === "reading") - Number(a.state === "reading") ||
      (timestamp(b.lastRead) - timestamp(a.lastRead)) ||
      a.hrefId.localeCompare(b.hrefId, "en")
    );
    const [primary, ...earlier] = ordered;
    if (!primary) return [];
    const used = ordered.filter(({ lastRead }) => Number.isFinite(timestamp(lastRead))).sort((a, b) => timestamp(b.lastRead) - timestamp(a.lastRead));
    return [{
      hrefId: primary.hrefId,
      lastRead: used[0]?.lastRead ?? null,
      searchText: ordered.map(({ name, place }) => `${name ?? ""} ${place ?? ""}`).join(" ").trim(),
      sources: [...new Set(ordered.filter(({ state }) => state === "reading").flatMap(({ sources }) => sources))],
      earlier: earlier.map(({ hrefId, lastRead }) => ({ hrefId, lastRead })),
    }];
  });
}
