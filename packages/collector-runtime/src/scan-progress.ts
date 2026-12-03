// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import type { LocalDeviceOutbox } from "./local-device-outbox.ts";

/**
 * What a sync that stopped at its batch budget leaves for the next one, kept per source and per collection scope
 * in one durable row. This row is the only thing that decides whether the next sync of that source and scope may
 * scan, and from where. The budget-gap row the server sees is a report of the stop and decides nothing.
 *
 * - `basis`: a digest of every input that makes a cursor mean what it means (connector release, command, the
 *   environment the child receives, resources, backfill streams, execution root, scope, the published state).
 * - `cursors`: the position a resumable run reached, or `{}` when none can be used: the run was not a verified
 *   release, it sent no STATE before the stop, or its records were not all delivered.
 * - `batchLimit`: the per-run batch limit it stopped at.
 */
export interface ScanProgress {
  readonly basis: string;
  readonly batchLimit: number;
  readonly cursors: Readonly<Record<string, unknown>>;
}

export interface ScanProgressKey {
  readonly scope: string;
  readonly sourceInstanceId: string;
}

export interface ScanRun {
  readonly basis: string;
  readonly batchLimit: number;
  /** A verified release launched exactly as verified: its cursors may be saved and read. */
  readonly resumable: boolean;
}

export type ScanGate =
  /** No stop on record for this source and scope, or the limit has been raised: scan from the published state. */
  | { readonly action: "fresh" }
  /** The recorded stop was for other inputs. Its row is deleted: this run is the one explicit restart. */
  | { readonly action: "restart" }
  /** Same inputs and a saved position: carry on from it. */
  | { readonly action: "resume"; readonly cursors: Readonly<Record<string, unknown>> }
  /** Same inputs, nothing to resume from, same limit: a scan would repeat the same prefix. */
  | { readonly action: "blocked" };

/** A scope key for the row and the gap: the scope fingerprint, hashed so no path leaves the device in the gap. */
export function scanScopeBoundary(scopeFingerprint: string): string {
  return `scan-budget:${createHash("sha256").update(scopeFingerprint).digest("hex").slice(0, 16)}`;
}

/** Decide whether a sync may scan. Only this source and scope's own row is read, or deleted. */
export function gateScan(outbox: LocalDeviceOutbox, key: ScanProgressKey, run: ScanRun): ScanGate {
  const row = outbox.readScanProgress(key);
  if (!row) {
    return { action: "fresh" };
  }
  if (row.basis !== run.basis) {
    outbox.clearScanProgress(key);
    return { action: "restart" };
  }
  if (run.resumable && Object.keys(row.cursors).length > 0) {
    return { action: "resume", cursors: row.cursors };
  }
  if (run.batchLimit > row.batchLimit) {
    outbox.clearScanProgress(key);
    return { action: "fresh" };
  }
  return { action: "blocked" };
}

export type ScanOutcome =
  /** The run stopped at its budget. `partialCursors` are the STATE it received, `{}` if none can be trusted. */
  | {
      readonly kind: "budget";
      readonly partialCursors: Readonly<Record<string, unknown>>;
      readonly history?: readonly string[];
    }
  /** The run finished its scan within budget. */
  | { readonly kind: "success" };

/** Record what a run left. A success clears this scope's row, and only this scope's. */
export function recordScanOutcome(
  outbox: LocalDeviceOutbox,
  key: ScanProgressKey,
  run: ScanRun,
  outcome: ScanOutcome
): void {
  if (outcome.kind === "success") {
    outbox.clearScanProgress(key);
    return;
  }
  outbox.saveScanProgress(
    key,
    {
      basis: run.basis,
      batchLimit: run.batchLimit,
      cursors: run.resumable ? outcome.partialCursors : {},
    },
    outcome.history
  );
}
