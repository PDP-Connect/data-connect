// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { pairwiseBindingLogHooks } from "../server/pairwise-as-logging.ts";

test("binding diagnostics identify the connector and stage without echoing error contents", () => {
  const writes: Record<string, unknown>[] = [];
  const { onAttachError } = pairwiseBindingLogHooks({ error: (fields) => writes.push(fields) });
  const error = Object.assign(new Error("synthetic record contents"), { code: "foreign text" });
  const info = {} as Parameters<NonNullable<typeof onAttachError>>[0];
  onAttachError?.(info, error, { connectorId: "gmail", stage: "owner_source" });
  onAttachError?.(info, error, { connectorId: "private words", stage: "owner_handle" });
  assert.deepEqual(writes, [
    { connectorId: "gmail", errorClass: "Error", failureCode: "pairwise_owner_source" },
    { errorClass: "Error", failureCode: "pairwise_owner_handle" },
  ]);
});
