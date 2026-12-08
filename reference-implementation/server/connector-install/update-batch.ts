// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { ConnectorUpdateReleaseChangedError, isRegistryUnreachable, type ConnectorInstallService } from "./index.ts";
import { SOURCE_IDENTITY_COLLISION, SOURCE_IDENTITY_REFUSED } from "./source-identity-refusal.ts";

export const MAX_MANUAL_UPDATE_ROWS = 100;

export type ManualUpdateFailure =
  | "busy" | "interrupted" | "no_target" | "registry" | "release_changed"
  | "source_collision" | "source_identity" | "unknown" | "verification";

export interface ManualUpdateTarget {
  readonly connector_id: string;
  readonly digest?: string;
}

export type ManualUpdateRow = ManualUpdateTarget & (
  { readonly status: "waiting" | "updating" | "done" } |
  { readonly status: "failed"; readonly reason: ManualUpdateFailure }
);

export interface ManualUpdateBatch {
  readonly id: string;
  readonly person: string;
  readonly rows: readonly ManualUpdateRow[];
}

export interface ManualUpdateBatchStore {
  read: () => Promise<{ batch: ManualUpdateBatch | null; version: number }>;
  compareAndWrite: (expectedVersion: number, batch: ManualUpdateBatch) => Promise<boolean>;
}

function pending(row: ManualUpdateRow): boolean {
  return row.status === "waiting" || row.status === "updating";
}

function failureReason(error: unknown): ManualUpdateFailure {
  if (error instanceof ConnectorUpdateReleaseChangedError) return "release_changed";
  if (isRegistryUnreachable(error)) return "registry";
  if (!(error instanceof Error)) return "unknown";
  const { message } = error;
  if (message === "Connector has no verified update target.") return "no_target";
  if (message.includes("Another connector installation is in progress") || message.includes("Another connector catalog refresh is in progress")) return "busy";
  const { code } = error as Error & { code?: string };
  if (code === SOURCE_IDENTITY_REFUSED) return "source_identity";
  if (code === SOURCE_IDENTITY_COLLISION) return "source_collision";
  if (
    message.startsWith("The cosign signature") ||
    /^Blob .* hashes to /u.test(message) ||
    message === "Catalog layer has an invalid digest or size" ||
    message === "Verified source declaration does not match installer-core verification." ||
    message === "Signed connector manifest identity does not match the catalog entry."
  ) return "verification";
  return "unknown";
}

type View = Omit<ManualUpdateBatch, "person">;
const project = ({ id, rows }: ManualUpdateBatch): View => ({ id, rows });

/** One processor per installer service. Durable writes precede effects; a restarted service never replays them. */
export function createManualUpdateBatchRunner(
  store: ManualUpdateBatchStore,
  update: ConnectorInstallService["update"],
  changed: () => void,
  canContinue: (person: string) => Promise<boolean>,
) {
  let active: string | null = null;

  async function current(): Promise<{ batch: ManualUpdateBatch | null; version: number }> {
    for (;;) {
      // biome-ignore lint/performance/noAwaitInLoops: Read a fresh CAS version after a competing write.
      const row = await store.read();
      if (!row.batch || row.batch.id === active || !row.batch.rows.some(pending)) return row;
      const interrupted: ManualUpdateBatch = {
        ...row.batch,
        rows: row.batch.rows.map((item) => pending(item) ? { ...item, status: "failed", reason: "interrupted" } : item),
      };
      // biome-ignore lint/performance/noAwaitInLoops: Never publish or replay potentially committed work on restart.
      if (await store.compareAndWrite(row.version, interrupted)) return { batch: interrupted, version: row.version + 1 };
    }
  }

  async function run(batch: ManualUpdateBatch, version: number): Promise<void> {
    let rows = [...batch.rows];
    let expected = version;
    const save = async (index: number, row: ManualUpdateRow) => {
      const next = rows.with(index, row);
      if (!(await store.compareAndWrite(expected, { ...batch, rows: next }))) return false;
      rows = next;
      expected++;
      return true;
    };
    try {
      for (const [index, row] of batch.rows.entries()) {
        // biome-ignore lint/performance/noAwaitInLoops: Persist and complete each row before starting another.
        if (!(await save(index, { ...row, status: "updating" }))) return;
        let result: ManualUpdateRow;
        try {
          // Batch authority cannot outlive an admin session as an older-version privilege.
          // biome-ignore lint/performance/noAwaitInLoops: Revalidate the requesting person before every effect.
          if (!(await canContinue(batch.person))) {
            result = { ...row, status: "failed", reason: "interrupted" };
            // biome-ignore lint/performance/noAwaitInLoops: Store the refusal before any later row.
            if (!(await save(index, result))) return;
            continue;
          }
          // biome-ignore lint/performance/noAwaitInLoops: Connector swaps run strictly one at a time.
          await update(row.connector_id, {
            bulk: true,
            currentVersionOnly: true,
            ...(row.digest ? { expectDigest: row.digest } : {}),
          });
          result = { ...row, status: "done" };
        } catch (error) {
          result = { ...row, status: "failed", reason: failureReason(error) };
        }
        if (result.status === "done") changed();
        // biome-ignore lint/performance/noAwaitInLoops: Next row cannot proceed until this result is durable.
        if (!(await save(index, result))) return;
      }
    } finally {
      if (active === batch.id) active = null;
    }
  }

  return {
    async read(person: string): Promise<View | null> {
      const { batch } = await current();
      return batch?.person === person ? project(batch) : null;
    },
    async start(person: string, targets: readonly ManualUpdateTarget[]): Promise<View | "busy"> {
      for (;;) {
        // biome-ignore lint/performance/noAwaitInLoops: Read the durable winner of a racing start.
        const { batch, version } = await current();
        if (batch?.rows.some(pending)) return batch.person === person ? project(batch) : "busy";
        // Another request in this process is still committing a start; it must win or fail before we reread.
        if (active !== null) {
          // biome-ignore lint/performance/noAwaitInLoops: Yield to the durable writer instead of racing its CAS.
          await new Promise<void>((resolve) => setImmediate(resolve));
          continue;
        }
        const next: ManualUpdateBatch = {
          id: randomUUID(), person, rows: targets.map((target) => ({ ...target, status: "waiting" })),
        };
        active = next.id;
        let saved = false;
        try {
          // biome-ignore lint/performance/noAwaitInLoops: Only the durable CAS winner may schedule effects.
          saved = await store.compareAndWrite(version, next);
          if (saved) {
            setImmediate(() => {
              void run(next, version + 1).catch(() => {
                console.warn("[connector-update-batch] Could not record update progress.");
              });
            });
            return project(next);
          }
        } finally {
          if (!saved && active === next.id) active = null;
        }
      }
    },
  };
}
