// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from "node:crypto";
import { statfs } from "node:fs/promises";
import { Readable } from "node:stream";
import { exec, getOne, getOneOn, referenceQueries } from "../../lib/db.ts";
import { getDb } from "../db.ts";
import { blobUploadMaxBytes } from "../hosted-ingest-limits.ts";
import type { PersonScope } from "../person-scope.ts";
import { getPostgresBulkPool, isPostgresStorageBackend, postgresFreeDiskBytes, postgresQuery } from "../postgres-storage.ts";

// Stored positions are in units of PIECE_BYTES. The inline threshold also appears in the two blob row queries.
const PIECE_BYTES = 1024 * 1024;
const INLINE_BYTES = 8 * PIECE_BYTES;
const HEADROOM = 1024n ** 3n;
let reserved = 0;
const localWriters = new Set<string>();

export interface StagedBlob {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly uploadId: string;
}

export class BlobUploadRefusal extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: 413 | 507) {
    super(status === 413 ? "File exceeds the upload limit." : "The server has no space left for this upload.");
    this.status = status;
    this.code = status === 413 ? "payload_too_large" : "upload_disk_full";
  }
}

async function checkSpace(): Promise<void> {
  // PostgreSQL can be remote. In that case fall back to the local volume and
  // translate the database's own disk-full error if the remote write fails.
  const free = isPostgresStorageBackend() ? await postgresFreeDiskBytes() : null;
  const path = getDb().name;
  const available = free === null
    ? await statfs(path === ":memory:" || !path ? process.cwd() : path, { bigint: true }).then((v) => v.bavail * v.bsize)
    : BigInt(free);
  if (available < HEADROOM + BigInt(reserved)) throw new BlobUploadRefusal(507);
}

function writerAlive(id: string, pid: number): boolean {
  if (pid === process.pid) return localWriters.has(id);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Only an unpublished upload without a live writer can be reclaimed on startup. */
export async function discardAbandonedBlobUploads(): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(`WITH pending AS MATERIALIZED (SELECT upload_id FROM blob_uploads WHERE blob_id IS NULL)
      DELETE FROM blob_uploads WHERE blob_id IS NULL AND upload_id IN
      (SELECT upload_id FROM pending WHERE pg_try_advisory_xact_lock(hashtextextended(upload_id, 0)))`);
    return;
  }
  let after = "";
  for (;;) {
    const pending = getOne<{ upload_id: string; writer_pid: number }>(referenceQueries.blobsPendingUpload, [after]);
    if (!pending) return;
    after = pending.upload_id;
    if (!writerAlive(after, pending.writer_pid)) exec(referenceQueries.blobsDiscardUpload, [after]);
  }
}

async function beginUpload() {
  const id = randomUUID();
  const client = isPostgresStorageBackend() ? await getPostgresBulkPool().connect() : null;
  if (client) {
    // A session lock survives the short, separate commits and vanishes if the writer dies.
    try {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [id]);
      await client.query("INSERT INTO blob_uploads(upload_id, writer_pid) VALUES ($1, $2)", [id, process.pid]);
    } catch (error) {
      client.release(true);
      throw error;
    }
  } else {
    exec(referenceQueries.blobsBeginUpload, [id, process.pid]);
    localWriters.add(id);
  }
  let position = 0;
  return {
    id,
    async append(bytes: Buffer) {
      const values = [id, position, bytes];
      if (client) {
        await client.query("INSERT INTO blob_pieces(upload_id, position, data) VALUES ($1, $2, $3)", values);
      } else {
        exec(referenceQueries.blobsPutPiece, values);
      }
      position += 1;
    },
    async close() {
      // Also covers a duplicate, a held record and a failed final transaction.
      if (client) {
        try {
          await client.query("DELETE FROM blob_uploads WHERE upload_id = $1 AND blob_id IS NULL", [id]);
        } finally {
          client.release(true);
        }
      } else {
        localWriters.delete(id);
        exec(referenceQueries.blobsDiscardUpload, [id]);
      }
    },
  };
}

/** Only the last call to publish enters the connector write transaction. */
export async function withBlobUpload<T>(
  body: Uint8Array | AsyncIterable<Uint8Array>,
  length: unknown,
  publish: (data: Buffer | StagedBlob) => Promise<T>
): Promise<T> {
  const limit = blobUploadMaxBytes();
  const stated = typeof length === "string" ? Number(length) : undefined;
  if (stated !== undefined && (!Number.isSafeInteger(stated) || stated < 0 || stated > limit)) throw new BlobUploadRefusal(413);
  let remaining = stated ?? INLINE_BYTES;
  reserved += remaining;
  let writer: Awaited<ReturnType<typeof beginUpload>> | undefined;
  try {
    await checkSpace();
    const hash = createHash("sha256");
    const inline: Buffer[] = [];
    let sizeBytes = 0;
    let pending: Buffer | undefined;
    let used = 0;
    const save = async (piece: Buffer) => {
      if (!writer && sizeBytes <= INLINE_BYTES) {
        inline.push(piece);
        return;
      }
      if (!writer) {
        writer = await beginUpload();
        for (const first of inline) {
          await writer.append(first);
          remaining -= first.length;
          reserved -= first.length;
        }
        inline.length = 0;
      }
      await writer.append(piece);
      remaining -= piece.length;
      reserved -= piece.length;
    };
    // Keep the socket open for a refusal even if the request arrived without a length.
    const chunks = body instanceof Readable ? body.iterator({ destroyOnReturn: false }) :
      body instanceof Uint8Array ? [body] : body;
    for await (const chunk of chunks) {
      if (sizeBytes + chunk.length > limit) throw new BlobUploadRefusal(413);
      if (stated !== undefined && sizeBytes + chunk.length > stated) throw new Error("Unexpected file length");
      hash.update(chunk);
      for (let start = 0; start < chunk.length;) {
        if (!pending) {
          if (stated === undefined && sizeBytes >= INLINE_BYTES) {
            remaining += PIECE_BYTES;
            reserved += PIECE_BYTES;
          }
          if (sizeBytes > 0 && sizeBytes % INLINE_BYTES === 0) await checkSpace();
          pending = Buffer.allocUnsafe(Math.min(PIECE_BYTES, (stated ?? limit) - sizeBytes));
        }
        const count = Math.min(pending.length - used, chunk.length - start);
        pending.set(chunk.subarray(start, start + count), used);
        start += count;
        sizeBytes += count;
        used += count;
        if (used === pending.length) {
          await save(pending);
          pending = undefined;
          used = 0;
        }
      }
    }
    if (stated !== undefined && sizeBytes !== stated) throw new Error("Incomplete file upload");
    if (pending) await save(pending.subarray(0, used));
    if (!writer) return await publish(Buffer.concat(inline, sizeBytes));
    return await publish({ sha256: hash.digest("hex"), sizeBytes, uploadId: writer.id });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "SQLITE_FULL" || code === "53100" || code === "ENOSPC") throw new BlobUploadRefusal(507);
    throw error;
  } finally {
    reserved -= remaining;
    await writer?.close();
  }
}

// A sequential scan would otherwise fault up to the entire 256 MiB SQLite mapping
// into the server. Share the normal page cache for the duration of overlapping streams.
type Database = ReturnType<typeof getDb>;
const streaming = new WeakMap<Database, { count: number; previous: number }>();

function pauseMapping(db: Database) {
  const active = streaming.get(db);
  if (active) {
    active.count += 1;
    return;
  }
  const previous = Number(db.pragma("mmap_size", { simple: true }));
  if (previous > 0) {
    db.pragma("mmap_size = 0");
    streaming.set(db, { count: 1, previous });
  }
}

function restoreMapping(db: Database) {
  const active = streaming.get(db);
  if (!active) return;
  active.count -= 1;
  if (!active.count) {
    streaming.delete(db);
    if (db === getDb()) db.pragma(`mmap_size = ${active.previous}`);
  }
}

async function* readPieces(blobId: string, size: number, instance: string, person: PersonScope) {
  const sqlite = isPostgresStorageBackend() ? null : getDb();
  if (sqlite) pauseMapping(sqlite);
  try {
    for (let offset = 0; offset < size; offset += PIECE_BYTES) {
      const length = Math.min(PIECE_BYTES, size - offset);
      // Files written by older servers can be larger than the inline threshold.
      const params = [offset + 1, length, instance, person.personId, offset / PIECE_BYTES, blobId];
      const row = sqlite
        ? getOneOn<{ data: Buffer }>(sqlite, referenceQueries.blobsReadPiece, params)
        : (await postgresQuery<{ data: Buffer }>(
            `SELECT CASE WHEN b.data IS NULL THEN p.data ELSE substr(b.data, $1::bigint::int, $2::int) END AS data
             FROM blobs b
             JOIN connector_instances i ON i.connector_instance_id = $3 AND i.owner_subject_id = $4
             LEFT JOIN blob_uploads u ON u.blob_id = b.blob_id
             LEFT JOIN blob_pieces p ON p.upload_id = u.upload_id AND p.position = $5
             WHERE b.blob_id = $6 AND (b.connector_instance_id = i.connector_instance_id OR EXISTS (
               SELECT 1 FROM blob_bindings r WHERE r.blob_id = b.blob_id AND r.connector_instance_id = i.connector_instance_id
             ))`,
            params
          )).rows[0];
      if (row?.data?.length !== length) throw new Error("Incomplete stored file");
      yield row.data;
    }
  } finally {
    if (sqlite) restoreMapping(sqlite);
  }
}

export function streamBlob(blobId: string, size: number, instance: string, person: PersonScope): Readable {
  return Readable.from(readPieces(blobId, size, instance, person), { highWaterMark: 1, objectMode: false });
}
