// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";

const READABLE_FIELDS_LIST = /readable fields: ([^.]*)\./;

/** The field names an error message lists after "readable fields:". */
export function listedReadableFields(message: unknown): string[] {
  const listed = READABLE_FIELDS_LIST.exec(String(message))?.[1];
  assert.ok(listed, `expected a readable-fields list in: ${message}`);
  return listed.split(", ");
}
