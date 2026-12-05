// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a source page's head says: the title is the source's own name ("ChatGPT"), and only when two or more
 * connections of the same source exist does the line under it say which account this page is for. The count of
 * records has its own line (the page kind draws it), never squeezed beside the title.
 */
export interface SourceHeaderLines {
  title: string;
  /** The account, on the line under the title. Null when the source has one connection or the account has no name of its own. */
  account: string | null;
}

const SEPARATORS = /^\s*(?:·|-|–|—|:|\|)\s*/u;

/** The part of a connection's display name that is not the source's name: "ChatGPT · Alex" gives "Alex". */
export function accountPartOfName(displayName: string, serviceName: string): string | null {
  const name = displayName.trim();
  const service = serviceName.trim();
  if (!name || name.toLowerCase() === service.toLowerCase()) {
    return null;
  }
  const rest = name.toLowerCase().startsWith(service.toLowerCase()) ? name.slice(service.length).replace(SEPARATORS, "").trim() : name;
  return rest && rest.toLowerCase() !== service.toLowerCase() ? rest : null;
}

export function sourceHeaderLines({ displayName, serviceName, sameSourceConnections }: { displayName: string; serviceName: string; sameSourceConnections: number }): SourceHeaderLines {
  return { account: sameSourceConnections >= 2 ? accountPartOfName(displayName, serviceName) : null, title: serviceName };
}
