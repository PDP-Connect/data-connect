// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A stream that an update adds and marks off at first stays off for the sources that already exist. The mark is read
 * when a source is added, so without this an update would start copying such a stream for every older source.
 */

import { streamsOffAtFirst } from "../off-at-first.ts";
import type { SystemScope } from "../person-scope.ts";
import { leaveStreamsOff } from "../stores/connector-instance-config-store.ts";

function streamNames(manifest: unknown): Set<unknown> {
  const streams = (manifest as { readonly streams?: unknown } | null)?.streams;
  return new Set(Array.isArray(streams) ? streams.map((stream) => (stream as { name?: unknown } | null)?.name) : []);
}

export async function leaveNewStreamsOff(
  scope: SystemScope,
  connectorId: string,
  installed: unknown,
  update: unknown
): Promise<void> {
  const had = streamNames(installed);
  const added = streamsOffAtFirst(update).filter((name) => !had.has(name));
  if (added.length > 0) {
    await leaveStreamsOff(scope, connectorId, added);
  }
}
