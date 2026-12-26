// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The part of the owner's data that the console searches: only these data sources and kinds, or everything except them.
 *
 * The console sends it in a header of its own, so the public search keeps its parameters. The search plans only what is
 * in the scope, before anything is ranked: results, counts and cursors all belong to the narrowed question. Dropping
 * hits from a finished page instead would hide matches, because every source gets only a few places on a page.
 */

/** URL-encoded JSON of an `OwnerSearchScope`. Not part of the public API; see `consoleHeader` in routes/rs-read.ts. */
export const SEARCH_SCOPE_HEADER = "x-dc-search-scope";

const LISTS = ["connections", "excludeConnections", "excludeStreams", "streams"] as const;

/** An empty `connections` or `streams` means all of them. */
export type OwnerSearchScope = Readonly<Record<(typeof LISTS)[number], ReadonlySet<string>>>;

interface OwnerBinding {
  readonly connectorInstanceId: string;
}

/** Throws `invalid_request` for a malformed value: searching everything instead would answer another question. */
export function parseOwnerSearchScope(header: string): OwnerSearchScope {
  let value: unknown;
  try {
    value = JSON.parse(decodeURIComponent(header));
  } catch {
    throw malformedScope();
  }
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !LISTS.some((list) => list === key))
  ) {
    throw malformedScope();
  }
  const read = (list: (typeof LISTS)[number]): ReadonlySet<string> => {
    const ids: unknown = (value as Record<string, unknown>)[list] ?? [];
    if (!(Array.isArray(ids) && ids.every((id) => typeof id === "string" && id !== ""))) {
      throw malformedScope();
    }
    return new Set(ids as string[]);
  };
  return {
    connections: read("connections"),
    excludeConnections: read("excludeConnections"),
    excludeStreams: read("excludeStreams"),
    streams: read("streams"),
  };
}

export function streamInSearchScope(scope: OwnerSearchScope, stream: string): boolean {
  return (scope.streams.size === 0 || scope.streams.has(stream)) && !scope.excludeStreams.has(stream);
}

/**
 * The bindings the scope names, by their own id or by the id of the account they belong to: the console shows an account
 * that was connected more than once as one data source, under one id. `accountIds` gives the account id of each binding.
 */
export function bindingsInSearchScope<T extends OwnerBinding>(
  scope: OwnerSearchScope,
  bindings: readonly T[],
  accountIds: ReadonlyMap<string, string>
): T[] {
  const named = (ids: ReadonlySet<string>, { connectorInstanceId }: T): boolean =>
    ids.has(connectorInstanceId) || ids.has(accountIds.get(connectorInstanceId) ?? connectorInstanceId);
  return bindings.filter(
    (binding) =>
      (scope.connections.size === 0 || named(scope.connections, binding)) && !named(scope.excludeConnections, binding)
  );
}

function malformedScope(): Error {
  return Object.assign(new Error("The search scope is malformed."), { code: "invalid_request", param: SEARCH_SCOPE_HEADER });
}
