// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from "node:crypto";
import { statfs } from "node:fs/promises";
import { Readable } from "node:stream";
import { exec, getOne, getOneOn, referenceQueries, writeTransaction } from "../../lib/db.ts";
import { currentStorageGeneration, isCurrentStorageGeneration } from "../storage-generation.ts";
import { getDb } from "../db.ts";
import { blobUploadMaxBytes } from "../hosted-ingest-limits.ts";
import type { PersonScope } from "../person-scope.ts";
import { isPostgresStorageBackend, postgresBulkQuery, postgresFreeDiskBytes, postgresQuery, withPostgresBulkTransaction } from "../postgres-storage.ts";

// Stored positions are in units of PIECE_BYTES. The PostgreSQL row query also uses the inline threshold.
const PIECE_BYTES = 1024 * 1024;
const INLINE_BYTES = 8 * PIECE_BYTES;
const HEADROOM = 1024n ** 3n;
let reserved = 0;

export interface StagedBlob {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly uploadId: string;
}

export class BlobUploadRefusal extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: 413 | 503 | 507) {
    const errors = {
      413: ["payload_too_large", "File exceeds the upload limit."],
      503: ["temporarily_unavailable", "The server is busy receiving other files. Try again."],
      507: ["upload_disk_full", "The server has no space left for this upload."],
    } as const;
    const [code, message] = errors[status];
    super(message);
    this.status = status;
    this.code = code;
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

// A published upload has no writer. Removing its blob sets blob_id to NULL,
// making it eligible without touching a single piece in the owner's transaction.
// An interrupted writer loses its lease even when the server cannot mark it.
// Twice the socket idle timeout. Every server sharing PostgreSQL uses the same clock.
const LEASE_MS = 10 * 60_000;
const PG_NOW_MS = "(extract(epoch FROM statement_timestamp()) * 1000)::bigint";
const PG_RENEW = `UPDATE blob_uploads SET writer_until = ${PG_NOW_MS} + $1
  WHERE upload_id = $2 AND blob_id IS NULL AND writer_until > 0`;
const localWriters = new Set<string>();
const CLEAR_PIECES = 16;

export async function clearBlobPieceBatch(): Promise<boolean> {
  if (isPostgresStorageBackend()) {
    return withPostgresBulkTransaction(async (client) => {
      const { rows: [pending] } = await client.query<{ upload_id: string; writer_until: string }>(
        `SELECT upload_id, writer_until FROM blob_uploads WHERE blob_id IS NULL AND writer_until <= ${PG_NOW_MS}
           AND upload_id <> ALL($1::text[])
         ORDER BY writer_until, upload_id LIMIT 1 FOR UPDATE SKIP LOCKED`, [[...localWriters]]
      );
      if (!pending) return false;
      const id = pending.upload_id;
      if (Number(pending.writer_until) > 0) {
        await client.query("UPDATE blob_uploads SET writer_until = 0 WHERE upload_id = $1", [id]);
      }
      await client.query(
        `DELETE FROM blob_pieces WHERE upload_id = $1 AND position IN
           (SELECT position FROM blob_pieces WHERE upload_id = $1 ORDER BY position LIMIT $2)`, [id, CLEAR_PIECES]
      );
      await client.query(
        `DELETE FROM blob_uploads WHERE upload_id = $1
         AND NOT EXISTS (SELECT 1 FROM blob_pieces WHERE upload_id = $1)`, [id]
      );
      return true;
    });
  }
  const now = Date.now();
  const pending = getOne<{ upload_id: string }>(referenceQueries.blobsPendingUpload, [now, JSON.stringify([...localWriters])]);
  if (!pending) return false;
  const id = pending.upload_id;
  const db = getDb();
  pauseMapping(db);
  try {
    writeTransaction(() => {
      // A writer may have renewed the lease since the read above.
      if (!exec(referenceQueries.blobsRetireUpload, [id, now]).changes) return;
      exec(referenceQueries.blobsClearPieces, [id, id, CLEAR_PIECES]);
      exec(referenceQueries.blobsDiscardUpload, [id]);
    });
    // PASSIVE never waits for another reader to release a page.
    db.pragma("wal_checkpoint(PASSIVE)");
  } finally {
    restoreMapping(db);
  }
  return true;
}

/** One short turn at a time, including after restart. Never make the listener wait for space to be reclaimed. */
export function startBlobCleanup(warn: (error: unknown) => void, beginRound?: () => () => void) {
  const generation = currentStorageGeneration();
  let stopped = false;
  let timer: NodeJS.Timeout;
  const tick = async () => {
    if (stopped || !isCurrentStorageGeneration(generation)) return;
    let delay = 5000;
    const done = beginRound?.();
    try {
      delay = await clearBlobPieceBatch() ? 10 : 1000;
    } catch (error) {
      warn(error);
    } finally {
      done?.();
    }
    if (!stopped) timer = setTimeout(tick, delay).unref();
  };
  timer = setTimeout(tick, 0).unref();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

async function beginUpload() {
  const id = randomUUID();
  const pg = isPostgresStorageBackend();
  const generation = currentStorageGeneration();
  const until = () => Date.now() + LEASE_MS;
  if (pg) {
    await postgresBulkQuery(`INSERT INTO blob_uploads(upload_id, writer_until) VALUES ($1, ${PG_NOW_MS} + $2)`, [id, LEASE_MS]);
  } else {
    exec(referenceQueries.blobsBeginUpload, [id, until()]);
  }
  localWriters.add(id);
  // A slow sender can pause between groups. No connection is held while we wait.
  let closed = false;
  const renew = async () => {
    if (closed || !isCurrentStorageGeneration(generation)) return;
    try {
      if (pg) {
        await postgresBulkQuery(PG_RENEW, [LEASE_MS, id]);
      } else {
        exec(referenceQueries.blobsRenewUpload, [until(), id]);
      }
    } catch (error) {
      console.warn("Could not renew the file upload", error);
    }
    if (!closed) heartbeat = setTimeout(renew, LEASE_MS / 3).unref();
  };
  let heartbeat = setTimeout(renew, LEASE_MS / 3).unref();
  let position = 0;
  return {
    id,
    async append(pieces: Buffer[]) {
      if (pg) {
        await withPostgresBulkTransaction(async (client) => {
          const active = await client.query(PG_RENEW, [LEASE_MS, id]);
          if (!active.rowCount) throw new Error("File upload expired");
          const values = pieces.map((_, index) => `($1, ${position + index}, $${index + 2})`);
          await client.query(`INSERT INTO blob_pieces(upload_id, position, data) VALUES ${values.join(",")}`, [id, ...pieces]);
        });
      } else {
        writeTransaction(() => {
          if (!exec(referenceQueries.blobsRenewUpload, [until(), id]).changes) throw new Error("File upload expired");
          for (const [index, piece] of pieces.entries()) {
            exec(referenceQueries.blobsPutPiece, [id, position + index, piece]);
          }
        });
      }
      position += pieces.length;
    },
    async close() {
      localWriters.delete(id);
      closed = true;
      clearTimeout(heartbeat);
      if (!isCurrentStorageGeneration(generation)) return;
      try {
        if (pg) {
          await postgresBulkQuery("UPDATE blob_uploads SET writer_until = 0 WHERE upload_id = $1 AND blob_id IS NULL", [id]);
        } else {
          exec(referenceQueries.blobsRetireUpload, [id, Number.MAX_SAFE_INTEGER]);
        }
      } catch (error) {
        // A duplicate or broken upload is still invisible. The lease will expire.
        console.warn("File cleanup will retry after the upload lease expires", error);
      }
    },
  };
}

// Two senders can write at once, leaving a place in the three-connection bulk pool.
// A waiter holds only its place in the queue, without starting a read or a writer.
let reading = 0;
const waiting = new Set<() => void>();
function acquireReader(body: Uint8Array | AsyncIterable<Uint8Array>): Promise<boolean> {
  const request = body instanceof Readable ? body : null;
  if (request?.destroyed) return Promise.reject(new Error("Upload ended"));
  if (reading < 2) {
    reading += 1;
    return Promise.resolve(false);
  }
  return new Promise((resolve, reject) => {
    function finish(error?: Error) {
      if (!waiting.delete(admit)) return;
      clearTimeout(timer);
      request?.off("close", cancel);
      if (error) reject(error);
      else resolve(true);
    }
    const admit = () => finish();
    const cancel = () => finish(new Error("Upload ended"));
    const timer = setTimeout(() => finish(new BlobUploadRefusal(503)), 60_000).unref();
    waiting.add(admit);
    request?.once("close", cancel);
  });
}

function releaseReader() {
  const first = waiting.values().next().value;
  if (first) first();
  else reading -= 1;
}

/** Only the last call to publish enters the connector write transaction. */
export async function withBlobUpload<T>(
  body: Uint8Array | AsyncIterable<Uint8Array>,
  length: unknown,
  beforeRead: (waited: boolean) => Promise<void>,
  publish: (data: Buffer | StagedBlob) => Promise<T>
): Promise<T> {
  const limit = blobUploadMaxBytes();
  const stated = typeof length === "string" ? Number(length) : undefined;
  if (stated !== undefined && (!Number.isSafeInteger(stated) || stated < 0 || stated > limit)) throw new BlobUploadRefusal(413);
  const waited = await acquireReader(body);
  let remaining = stated ?? INLINE_BYTES;
  reserved += remaining;
  let writer: Awaited<ReturnType<typeof beginUpload>> | undefined;
  try {
    await checkSpace();
    await beforeRead(waited);
    const hash = createHash("sha256");
    const group: Buffer[] = [];
    let sizeBytes = 0;
    let pending: Buffer | undefined;
    let used = 0;
    const flush = async () => {
      if (!writer || group.length === 0) return;
      await writer.append(group);
      for (const piece of group) {
        remaining -= piece.length;
        reserved -= piece.length;
      }
      group.length = 0;
    };
    const save = async (piece: Buffer) => {
      if (!writer && sizeBytes > INLINE_BYTES) {
        writer = await beginUpload();
        await flush();
      }
      group.push(piece);
      if (writer && group.length === INLINE_BYTES / PIECE_BYTES) await flush();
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
    if (!writer) return await publish(Buffer.concat(group, sizeBytes));
    await flush();
    return await publish({ sha256: hash.digest("hex"), sizeBytes, uploadId: writer.id });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "SQLITE_FULL" || code === "53100" || code === "ENOSPC") throw new BlobUploadRefusal(507);
    throw error;
  } finally {
    reserved -= remaining;
    try {
      await writer?.close();
    } finally {
      releaseReader();
    }
  }
}

// A sequential scan would otherwise fault up to the entire 256 MiB SQLite mapping
// into the server. Share the normal page cache for overlapping reads and cleanup.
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

async function* readPieces(blobId: string, uploadId: string | null, size: number, instance: string, person: PersonScope) {
  const sqlite = isPostgresStorageBackend() ? null : getDb();
  if (sqlite) pauseMapping(sqlite);
  try {
    for (let offset = 0; offset < size; offset += PIECE_BYTES) {
      const length = Math.min(PIECE_BYTES, size - offset);
      // Files written by older servers can be larger than the inline threshold.
      const params = [instance, person.personId, uploadId, offset / PIECE_BYTES, blobId];
      const row = sqlite
        ? getOneOn<{ data: Buffer }>(sqlite, referenceQueries.blobsReadPiece, params)
        : (await postgresQuery<{ data: Buffer }>(
            `SELECT CASE WHEN b.data IS NULL THEN p.data ELSE substr(b.data, $1::bigint::int, $2::int) END AS data
             FROM blobs b
             JOIN connector_instances i ON i.connector_instance_id = $3 AND i.owner_subject_id = $4
             LEFT JOIN blob_uploads u ON u.blob_id = b.blob_id AND u.upload_id = $5
             LEFT JOIN blob_pieces p ON p.upload_id = u.upload_id AND p.position = $6
             WHERE b.blob_id = $7 AND (b.connector_instance_id = i.connector_instance_id OR EXISTS (
               SELECT 1 FROM blob_bindings r WHERE r.blob_id = b.blob_id AND r.connector_instance_id = i.connector_instance_id
             ))`,
            [offset + 1, length, ...params]
          )).rows[0];
      if (row?.data?.length !== length) throw new Error("Incomplete stored file");
      yield row.data;
    }
  } finally {
    if (sqlite) restoreMapping(sqlite);
  }
}

export function streamBlob(blobId: string, uploadId: string | null, size: number, instance: string, person: PersonScope): Readable {
  return Readable.from(readPieces(blobId, uploadId, size, instance, person), { highWaterMark: 1, objectMode: false });
}
