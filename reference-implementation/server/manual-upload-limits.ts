// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Manual-upload transport body-size ceiling — a deployment resource/quota
 * policy, not a protocol constant. This is the OUTER bound enforced at the
 * HTTP transport layer (both the console's upload addresses in
 * apps/console/src/lib/request-body.ts, and the RI route's own `bodyLimit`
 * in ref-manual-upload-draft-connection.ts). Individual
 * connectors declare their own, typically tighter, `max_file_bytes` in their
 * manifest (e.g. Netflix 50 MiB, Google Maps 100 MiB, WhatsApp much larger to
 * accommodate "export chat with media") — this constant only needs to be
 * large enough to admit the LARGEST of those, never smaller.
 *
 * Both call sites import this SAME module so the limit cannot silently
 * diverge into two different literals that drift out of sync.
 *
 * Configurable via PDPP_MANUAL_UPLOAD_MAX_BYTES so an operator can raise (or
 * lower) it for their deployment without a code change. Defaults to 24 GiB —
 * comfortably above the WhatsApp connector's own default archive ceiling
 * (WHATSAPP_MAX_ARCHIVE_BYTES, see connectors/whatsapp/parsers.ts, default 20
 * GiB) so a legitimate large WhatsApp "export chat with media" is never
 * rejected at the transport layer before it can even reach connector-level
 * validation.
 */

export const MAX_MANUAL_IMPORT_FILES = 100;
export const CONNECTION_UPLOAD_MAX_FILES = 100_000;
export const LEGACY_CONNECTION_UPLOAD_MAX_FILES = 10_000;
export const CONNECTION_UPLOAD_MANIFEST_FILES = 256;
export const CONNECTION_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
// Larger files need a full read to verify their digest. Do it while saving the
// set in the background so it cannot hold the last byte request open.
export const CONNECTION_UPLOAD_INLINE_DIGEST_BYTES = 64 * 1024 * 1024;

export function connectionUploadFileCountMessage() {
  return "Choose a folder or ZIP with 100,000 files or fewer. Split larger folders into smaller uploads.";
}

export function connectionUploadFileSizeMessage(path: string) {
  return `“${path}” exceeds the size limit for one file. Choose a smaller file or remove it from the folder or ZIP.`;
}

/** Sort each directory's descendants together, before the next sibling. */
export function connectionUploadPathKey(path: string): string {
  return path.normalize("NFC").toLowerCase().replaceAll("/", "\0");
}

export function manualUploadSingleFileMessage(source: string): string {
  return `${source} takes one export file at a time. Import them one after another.`;
}

const DEFAULT_MANUAL_UPLOAD_MAX_BYTES = 24 * 1024 * 1024 * 1024;

export function manualUploadMaxBytes(): number {
  const raw = process.env.PDPP_MANUAL_UPLOAD_MAX_BYTES;
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MANUAL_UPLOAD_MAX_BYTES;
}
