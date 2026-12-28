// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Delivery of one queued record batch, in as many requests as the server's limits ask for.

import type { RecordBatchPayload } from "./collector-runner.ts";
import type { IngestBatchReceipt, LocalDeviceClient } from "./local-device-client.ts";
import {
  accountsForEveryRecord,
  LocalDeviceHttpError,
  LocalDeviceReceiptValidationError,
} from "./local-device-client.ts";
import { buildLocalDeviceIngestBatchRequest } from "./local-device-envelope.ts";

/**
 * The largest ingest request that carries more than one record. A server takes up to 50 MiB; this stays well below it,
 * also for a proxy in front of it.
 */
export const MAX_INGEST_BATCH_REQUEST_BYTES = 8 * 1024 * 1024;

export interface IngestRequestLimits {
  /** The largest ingest request that carries more than one record. */
  readonly maxBatchBytes: number;
  /** The largest request the server takes. */
  readonly serverMaxBytes: number;
}

/**
 * The limits a collector works with. The server's is its `HOSTED_INGEST_MAX_REQUEST_BYTES`; no server version states
 * it. Only tests pass other limits, so that they need no large data.
 */
export const DEFAULT_INGEST_REQUEST_LIMITS: IngestRequestLimits = {
  maxBatchBytes: MAX_INGEST_BATCH_REQUEST_BYTES,
  serverMaxBytes: 50 * 1024 * 1024,
};

const sizeText = (bytes: number): string =>
  bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${bytes}-byte`;

/** The bytes of a message as the client sends it. */
export function requestBytes(message: unknown): number {
  return Buffer.byteLength(JSON.stringify(message));
}

/** Records the server did not take and that stay in the queue. Sending the row again as it is would change nothing. */
export class RecordsHeldBackError extends Error {
  constructor(overLimit: readonly HeldRecord[], underLimit: readonly HeldRecord[], serverMaxBytes: number) {
    const limit = sizeText(serverMaxBytes);
    const parts: string[] = [];
    const [first] = underLimit;
    if (first) {
      parts.push(
        `${underLimit.length} record(s) of "${first.stream}" (${first.bytes} bytes) refused as too large under the server's ${limit} limit: something in front of it takes less; raise that, then run \`recover --apply\``
      );
    }
    const [over] = overLimit;
    if (over) {
      parts.push(
        `${overLimit.length} record(s) of "${over.stream}" (${over.bytes} bytes) over the server's ${limit} limit: \`recover --apply\` copies the queue and sets them aside`
      );
    }
    super(`local record batch waits: ${parts.join("; ")}`);
    this.name = "RecordsHeldBackError";
  }
}

interface HeldRecord {
  readonly bytes: number;
  readonly stream: string;
}

/**
 * Sends one queued record batch, in parts where it is too large for one request.
 *
 * The server knows a batch by its id, so each part gets its own, derived from the batch id and its place. Sent
 * again after a stop, the same parts carry the same ids, and the server answers those it already holds with the
 * first receipt. The queued row stays as it is until every record is through, so nothing behind it can overtake.
 *
 * A record the server does not take stays in the row, and every later version of it waits with it: sent first,
 * the later one would be overwritten when the row is sent again. The other records go on. With `setAside`, which
 * says that the caller holds a copy of the row, a record over the server's own limit is given up instead.
 *
 * Returns how many records the server kept as refused, and how many were given up. Throws
 * {@link RecordsHeldBackError} when a record stays.
 */
export async function sendRecordBatch(
  client: Pick<LocalDeviceClient, "ingestBatch">,
  batch: RecordBatchPayload,
  options: {
    readonly beforeRequest?: (() => void) | undefined;
    readonly limits?: IngestRequestLimits | undefined;
    readonly setAside: boolean;
  }
): Promise<{ recordsRefused: number; recordsSetAside: number }> {
  const limits = options.limits ?? DEFAULT_INGEST_REQUEST_LIMITS;
  const keyOf = (record: RecordBatchPayload["records"][number]) => JSON.stringify([record.stream, record.record_key]);
  const held = new Set<string>();
  const overLimit: HeldRecord[] = [];
  const underLimit: HeldRecord[] = [];
  let refused = 0;
  let setAside = 0;

  const partOf = (suffix: string, records: RecordBatchPayload["records"]): RecordBatchPayload => {
    const batchId = `${batch.batchId}${suffix}`;
    return { ...batch, batchId, records: records.map((record) => ({ ...record, batch_id: batchId })) };
  };
  // Halves keep their ids from one attempt to the next. A batch that holds two versions of a record goes one by one,
  // so that no request carries an earlier version of a record the server already has in a later one.
  const repeats = new Set(batch.records.map(keyOf)).size < batch.records.length;
  const split = (part: RecordBatchPayload): RecordBatchPayload[] => {
    const suffix = part.batchId.slice(batch.batchId.length);
    if (repeats) {
      return part.records.map((record, index) => partOf(`.${index + 1}`, [record]));
    }
    const middle = Math.ceil(part.records.length / 2);
    return [part.records.slice(0, middle), part.records.slice(middle)].map((records, index) =>
      partOf(`${suffix}.${index + 1}`, records)
    );
  };

  // A record over the server's own limit is not sent: no server takes it.
  const takeOverLimit = (record: RecordBatchPayload["records"][number], bytes: number): void => {
    if (!options.setAside) {
      held.add(keyOf(record));
      overLimit.push({ bytes, stream: record.stream });
      return;
    }
    setAside += 1;
    process.stderr.write(
      `${batch.connectorId} one record of "${record.stream}" is larger than the server takes (${bytes} bytes); it is set aside, and the copy of the queue made by this command holds it\n`
    );
  };

  /** Sends one request. False when the server finds it too large. */
  const deliver = async (request: ReturnType<typeof buildLocalDeviceIngestBatchRequest>): Promise<boolean> => {
    options.beforeRequest?.();
    try {
      const receipt = await client.ingestBatch(request);
      assertAcceptedIngestBatchReceipt(receipt, request.records.length);
      refused += receipt.rejected_record_count;
      return true;
    } catch (error) {
      if (error instanceof LocalDeviceHttpError && error.status === 413) {
        return false;
      }
      throw error;
    }
  };

  const send = async (part: RecordBatchPayload): Promise<void> => {
    const single = part.records.length === 1 ? part.records[0] : undefined;
    if (single && held.has(keyOf(single))) {
      return;
    }
    const request = buildLocalDeviceIngestBatchRequest(part);
    const bytes = requestBytes(request);
    if (single && bytes > limits.serverMaxBytes) {
      takeOverLimit(single, bytes);
      return;
    }
    // An older server can end the connection before its refusal arrives, so an oversized batch is not tried whole.
    if ((single || bytes <= limits.maxBatchBytes) && (await deliver(request))) {
      return;
    }
    if (single) {
      held.add(keyOf(single));
      underLimit.push({ bytes, stream: single.stream });
      return;
    }
    for (const smaller of split(part)) {
      await send(smaller);
    }
  };

  await send(batch);
  if (overLimit.length > 0 || underLimit.length > 0) {
    throw new RecordsHeldBackError(overLimit, underLimit, limits.serverMaxBytes);
  }
  return { recordsRefused: refused + setAside, recordsSetAside: setAside };
}

function assertAcceptedIngestBatchReceipt(receipt: IngestBatchReceipt, submittedRecordCount: number): void {
  if (
    receipt?.object !== "device_ingest_batch_result" ||
    receipt.status !== "accepted" ||
    !accountsForEveryRecord(receipt, submittedRecordCount)
  ) {
    throw new LocalDeviceReceiptValidationError("device ingest batch response does not account for every record");
  }
}
