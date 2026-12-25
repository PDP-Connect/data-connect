// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What every address accepts unless its route states more. The server holds such
 * a body before it knows who is asking, so it stays small.
 */
export const ORDINARY_REQUEST_MAX_BYTES = 1024 * 1024;

/** Current hosted NDJSON request ceiling, shared by transport and durable rejection storage. */
export const HOSTED_INGEST_MAX_REQUEST_BYTES = 50 * 1024 * 1024;

/** A single NDJSON line cannot exceed the request that carries it. */
export const HOSTED_INGEST_MAX_LINE_BYTES = HOSTED_INGEST_MAX_REQUEST_BYTES;
