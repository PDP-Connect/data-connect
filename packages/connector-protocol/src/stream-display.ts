// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Presentation only; these declarations never change record access. */
export type FeedRole = "row" | "part" | "facet" | "account";

export interface FeedStream {
  /** `sensitive: true` keeps this kind out of mixed presentation feeds. */
  display?: { feed_role?: unknown; sensitive?: boolean };
  name: string;
  parent_streams?: unknown;
  query?: { expand?: Array<{ name: string }> };
  relationships?: Array<{ name: string; stream?: string }>;
}

export function parseFeedRole(value: unknown): FeedRole | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "row" || value === "part" || value === "facet" || value === "account") {
    return value;
  }
  throw new Error("display.feed_role must be row, part, facet or account");
}

export function streamFeedRole(stream: FeedStream, streams: readonly FeedStream[] = []): FeedRole {
  const explicit = parseFeedRole(stream.display?.feed_role);
  if (explicit) {
    return explicit;
  }
  const parents = declaredParents([...streams, stream]);
  const ancestors = (name: string): Set<string> => {
    const seen = new Set<string>();
    const pending = [name];
    while (pending.length) {
      const current = pending.pop();
      if (current === undefined || seen.has(current)) {
        continue;
      }
      seen.add(current);
      pending.push(...(parents.get(current) ?? []));
    }
    return seen;
  };
  // A cycle alone has no containing record. An ancestor outside it supplies one.
  for (const parent of ancestors(stream.name)) {
    if (parent !== stream.name && !ancestors(parent).has(stream.name)) {
      return "part";
    }
  }
  return "row";
}

/** Normalize both declaration forms into child-to-parent edges. */
function declaredParents(streams: readonly FeedStream[]): Map<string, Set<string>> {
  const parents = new Map<string, Set<string>>();
  for (const item of streams) {
    const declared = parents.get(item.name) ?? new Set<string>();
    for (const name of Array.isArray(item.parent_streams) ? item.parent_streams : []) {
      if (typeof name === "string" && name !== item.name) {
        declared.add(name);
      }
    }
    parents.set(item.name, declared);
    for (const expand of item.query?.expand ?? []) {
      const target = item.relationships?.find((relation) => relation.name === expand.name)?.stream;
      if (target && target !== item.name) {
        const childParents = parents.get(target) ?? new Set<string>();
        childParents.add(item.name);
        parents.set(target, childParents);
      }
    }
  }
  return parents;
}
