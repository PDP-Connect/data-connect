// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What every address accepts unless its route states more. The server holds such
 * a body before it knows who is asking, so it stays small.
 */
export const ORDINARY_REQUEST_MAX_BYTES = 1024 * 1024;

/** Current hosted NDJSON request ceiling, shared by transport and durable rejection storage. */
export const HOSTED_INGEST_MAX_REQUEST_BYTES = 50 * 1024 * 1024;

/** The file limit is independent of the limit on a batch of records. */
const DEFAULT_BLOB_UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** Connectors get the same number as PDPP_BLOB_UPLOAD_MAX_BYTES, to name a larger file instead of sending it. */
export function blobUploadMaxBytes(): number {
  const given = Number(process.env.PDPP_BLOB_UPLOAD_MAX_BYTES);
  return Number.isSafeInteger(given) && given > 0 ? given : DEFAULT_BLOB_UPLOAD_MAX_BYTES;
}

/** A single NDJSON line cannot exceed the request that carries it. */
export const HOSTED_INGEST_MAX_LINE_BYTES = HOSTED_INGEST_MAX_REQUEST_BYTES;

/**
 * The longest stored id an address may carry in one path part. Ingest puts no limit on a record key but the line that
 * holds it, so no shorter one applies when the record is read. What a request can carry in fact is less: Node refuses
 * an address and headers over `http.maxHeaderSize` together.
 */
export const LONGEST_STORED_ID = HOSTED_INGEST_MAX_LINE_BYTES;
