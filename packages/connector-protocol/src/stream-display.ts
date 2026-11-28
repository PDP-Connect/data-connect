// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Presentation only; these declarations never change record access. */
export type FeedRole = "row" | "part" | "facet" | "account";

export interface FeedStream {
  display?: { feed_role?: unknown };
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
  const parentDeclared = Array.isArray(stream.parent_streams) && stream.parent_streams.length > 0;
  const expandedByParent = streams.some((parent) =>
    parent.query?.expand?.some((expand) =>
      parent.relationships?.some((relation) => relation.name === expand.name && relation.stream === stream.name)
    )
  );
  return parentDeclared || expandedByParent ? "part" : "row";
}
