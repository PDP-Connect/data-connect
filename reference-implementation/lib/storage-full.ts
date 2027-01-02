// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const INGEST_STORAGE_FULL = "ingest_storage_full";
export const STORAGE_FULL_WORDS = "DataConnect has no free disk space left. Free some space, then try again.";

/** The system, SQLite, PostgreSQL (`disk_full`) and this server each name a full disk in their own way. */
export function isStorageFullCode(code: unknown): boolean {
  return code === "ENOSPC" || code === "53100" || code === "SQLITE_FULL" || code === INGEST_STORAGE_FULL;
}
