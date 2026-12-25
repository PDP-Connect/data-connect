// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { parseIfDigitsWouldChange, WHOLE_NUMBER_NOT_EXACT } from "../lib/whole-number-digits.ts";

export const RECORD_REJECTION_GENERATION = "record-rejection-v2";

/**
 * What makes two refused lines the same. A record with a whole number that is too long comes back, unchanged, on
 * every full sync, and only `emitted_at` differs: its key and data, with every digit, are its identity. Any other
 * refused line may not even be JSON, so it is itself.
 */
function refusedLineIdentity(payload: Buffer, reasonCode: string): Buffer | string {
  if (reasonCode !== WHOLE_NUMBER_NOT_EXACT) {
    return payload;
  }
  const record = parseIfDigitsWouldChange(payload.toString("utf8")) as { data?: unknown; key?: unknown } | null;
  return record ? JSON.stringify([record.key, record.data]) : payload;
}

export function recordRejectionReplayKey(input: {
  readonly connectorInstanceId: string;
  readonly ownerSubjectId: string;
  readonly payload: Buffer;
  readonly reasonCode: string;
  readonly stream: string;
}): string {
  const digest = createHash("sha256").update(refusedLineIdentity(input.payload, input.reasonCode)).digest("hex");
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.ownerSubjectId,
        input.connectorInstanceId,
        input.stream,
        digest,
        input.reasonCode,
        RECORD_REJECTION_GENERATION,
      ]),
      "utf8"
    )
    .digest("hex");
}
