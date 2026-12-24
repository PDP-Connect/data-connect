// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// A stream declared `append_only` holds events that never change (PDPP Core, "Re-emitted append-only records"). A
// record sent again under a key that is already stored never replaces the stored one: the same data is a retry, and
// different data is a conflict that the sender is told about. Deletion is not affected.

import { isDeepStrictEqual } from "node:util";
import { canonicalConnectorKey } from "./connector-key.ts";
import { RELEASED_WITH_WRONG_SEMANTICS } from "./released-connector-corrections.ts";

export function isAppendOnlyStream(stream: { readonly semantics?: unknown } | null | undefined): boolean {
  return stream?.semantics === "append_only";
}

/** Whether a stored record of this stream stays as it is when the source sends a changed copy. */
export function keepsFirstCopy(connectorId: string, streamName: string, declaredAppendOnly: boolean): boolean {
  if (!declaredAppendOnly) return false;
  const key = canonicalConnectorKey(connectorId)?.replaceAll("_", "-") ?? "";
  return !(Object.hasOwn(RELEASED_WITH_WRONG_SEMANTICS, key) && RELEASED_WITH_WRONG_SEMANTICS[key]?.includes(streamName));
}

/** Two stored record texts hold the same data as JSON values: member order and number spelling do not matter. */
export function sameRecordData(left: string | null, right: string | null): boolean {
  return left === right || isDeepStrictEqual(JSON.parse(left ?? "null"), JSON.parse(right ?? "null"));
}
