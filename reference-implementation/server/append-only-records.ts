// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// A stream declared `append_only` holds events that never change (PDPP Core, "Re-emitted append-only records"). A
// record sent again under a key that is already stored never replaces the stored one: the same data is a retry, and
// different data is a conflict that the sender is told about. Deletion is not affected.

import { isDeepStrictEqual } from "node:util";

export function isAppendOnlyStream(stream: { readonly semantics?: unknown } | null | undefined): boolean {
  return stream?.semantics === "append_only";
}

/** Two stored record texts hold the same data as JSON values: member order and number spelling do not matter. */
export function sameRecordData(left: string | null, right: string | null): boolean {
  return left === right || isDeepStrictEqual(JSON.parse(left ?? "null"), JSON.parse(right ?? "null"));
}
