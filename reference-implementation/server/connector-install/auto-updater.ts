// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Installs connector updates on their own, behind the same install path as the manual Update press.
 *
 * One connector's state machine (persisted in `AutoUpdateStateStore`):
 *
 *   idle --check--> held                       (the classifier would not install it unattended)
 *   idle --check--> installing --> verifying-first-sync
 *   verifying-first-sync --first sync ok--> idle
 *   verifying-first-sync --first sync failed, the sync before it worked--> rollback (once)
 *        rollback ok  --> verifying-rollback-sync
 *             next sync ok     --> idle, the update's version is skipped for good
 *             next sync failed --> idle, it was not the update: nothing is skipped
 *        rollback failed --> idle, "maybe the cause" is recorded
 *   verifying-first-sync --first sync failed, the sync before it did not work--> idle (not blamed, no rollback)
 *
 * Guards: an update never starts while a sync of that connector runs; it runs behind the install lock (a held
 * lock skips this round); it is skipped when the catalog cannot be reached. Signature and digest checks are the
 * manual path's: `update` is the same call. A failed attempt is remembered by digest and is not tried again, and
 * a held or skipped digest is never installed, so nothing here loops.
 */
import type { ConnectorCatalogEntry, ConnectorCatalogView, ConnectorInstallRecord } from "./index.ts";
import type { AutoUpdateStateStore, ConnectorAutoUpdateState } from "./auto-update-state.ts";
import { classifyUpdate } from "./update-classifier.ts";

/** A sync outcome the updater cares about: the newest settled run of a connector, any of its sources. */
export interface SettledSync {
  readonly startedAtMs: number;
  readonly status: "failed" | "succeeded";
}

export interface AutoUpdaterDeps {
  /** Fresh catalog or null when it cannot be reached (offline). */
  readonly catalog: () => Promise<ConnectorCatalogView | null>;
  /** The signed manifest of the catalog's latest release for the connector. */
  readonly candidateManifest: (connectorId: string) => Promise<Record<string, unknown> | null>;
  readonly installed: () => Promise<readonly ConnectorInstallRecord[]>;
  readonly isSyncRunning: (connectorId: string) => Promise<boolean>;
  readonly now?: () => Date;
  readonly onChanged?: (connectorId: string) => void;
  readonly rollback: (connectorId: string) => Promise<ConnectorInstallRecord>;
  /** Settled (succeeded or failed) syncs of any source of the connector, newest first. */
  readonly settledSyncs: (connectorId: string) => Promise<readonly SettledSync[]>;
  readonly state: AutoUpdateStateStore;
  readonly update: (connectorId: string, expectDigest: string) => Promise<ConnectorInstallRecord>;
}

export type AutoUpdateRound =
  | { readonly connectorId: string; readonly outcome: "installed" | "held" | "rolled-back" | "rollback-failed" }
  | { readonly connectorId: string; readonly outcome: "skipped"; readonly why: string };

/** The message `acquireDirectoryLock` gives for the install lock when another install holds it. */
const INSTALL_BUSY = /installation is in progress/i;

function latestOf(entries: readonly ConnectorCatalogEntry[], connectorId: string): ConnectorCatalogEntry | undefined {
  return entries.find((entry) => entry.connector_id === connectorId && entry.latest === true);
}

function firstSyncSince(syncs: readonly SettledSync[], since: string): SettledSync | undefined {
  const sinceMs = Date.parse(since);
  return syncs.filter((sync) => sync.startedAtMs >= sinceMs).at(-1);
}

export function createAutoUpdater(deps: AutoUpdaterDeps) {
  const now = () => (deps.now ?? (() => new Date()))().toISOString();
  const save = (connectorId: string, next: ConnectorAutoUpdateState) => {
    deps.state.write(connectorId, next);
    deps.onChanged?.(connectorId);
  };

  /** Moves a connector forward when its post-update sync has settled. */
  async function verify(record: ConnectorInstallRecord, state: ConnectorAutoUpdateState): Promise<AutoUpdateRound | null> {
    const connectorId = record.connectorId;
    const phase = state.phase;
    if (!phase) return null;
    if (phase.name === "verifying-first-sync" && record.digest !== phase.digest) {
      // The owner installed something else meanwhile: this check no longer applies.
      save(connectorId, { ...state, phase: undefined });
      return { connectorId, outcome: "skipped", why: "install changed" };
    }
    const first = firstSyncSince(await deps.settledSyncs(connectorId), phase.since);
    if (!first) return { connectorId, outcome: "skipped", why: "no sync since" };
    if (phase.name === "verifying-rollback-sync") {
      if (first.status === "succeeded") {
        save(connectorId, {
          ...state,
          phase: undefined,
          skipped: { at: phase.updatedAt, digest: phase.digest, version: phase.version },
        });
      } else {
        // The older version fails too, so the update is not the cause: no blame, nothing skipped.
        const { skipped: _drop, ...rest } = state;
        save(connectorId, { ...rest, phase: undefined });
      }
      return { connectorId, outcome: "skipped", why: "rollback settled" };
    }
    if (first.status === "succeeded" || !phase.previousSucceeded || !state.previous) {
      save(connectorId, { ...state, phase: undefined });
      return { connectorId, outcome: "skipped", why: "first sync settled" };
    }
    if (await deps.isSyncRunning(connectorId)) return { connectorId, outcome: "skipped", why: "sync running" };
    try {
      await deps.rollback(connectorId);
      // Re-read: the rollback spent the history row in the same store.
      const after = deps.state.connector(connectorId);
      save(connectorId, {
        ...after,
        phase: { digest: phase.digest, name: "verifying-rollback-sync", since: now(), updatedAt: phase.updatedAt, version: phase.version },
      });
      return { connectorId, outcome: "rolled-back" };
    } catch {
      save(connectorId, { ...state, maybeCause: { at: phase.updatedAt, digest: phase.digest }, phase: undefined });
      return { connectorId, outcome: "rollback-failed" };
    }
  }

  async function consider(
    record: ConnectorInstallRecord,
    view: ConnectorCatalogView
  ): Promise<AutoUpdateRound | null> {
    const connectorId = record.connectorId;
    const state = deps.state.connector(connectorId);
    const candidate = latestOf(view.entries, connectorId);
    if (!candidate || candidate.digest === record.digest) {
      if (state.held || state.failedAttempt) save(connectorId, { ...state, failedAttempt: undefined, held: undefined });
      return null;
    }
    if (state.skipped?.digest === candidate.digest) {
      return { connectorId, outcome: "skipped", why: "skipped version" };
    }
    if (state.held?.digest === candidate.digest) return { connectorId, outcome: "held" };
    if (state.failedAttempt?.digest === candidate.digest) return { connectorId, outcome: "skipped", why: "failed before" };
    let manifest: Record<string, unknown> | null;
    try {
      manifest = await deps.candidateManifest(connectorId);
    } catch {
      return { connectorId, outcome: "skipped", why: "manifest unavailable" };
    }
    const verdict = classifyUpdate(record.manifest, manifest);
    if (verdict.action === "hold") {
      save(connectorId, {
        ...state,
        held: { at: now(), digest: candidate.digest, kinds: verdict.kinds, reason: verdict.reason, version: candidate.version ?? null },
      });
      return { connectorId, outcome: "held" };
    }
    if (await deps.isSyncRunning(connectorId)) return { connectorId, outcome: "skipped", why: "sync running" };
    const syncs = await deps.settledSyncs(connectorId);
    const previousSucceeded = syncs[0]?.status === "succeeded";
    try {
      const installed = await deps.update(connectorId, candidate.digest);
      const at = now();
      const after = deps.state.connector(connectorId);
      save(connectorId, {
        ...after,
        maybeCause: undefined,
        phase: {
          digest: installed.digest, name: "verifying-first-sync", previousSucceeded, since: at, updatedAt: at,
          version: installed.version,
        },
        skipped: undefined,
      });
      return { connectorId, outcome: "installed" };
    } catch (error) {
      // A held install lock only postpones this round. Any other failure is remembered by digest: the same release is
      // not retried by a later round, so a release that cannot install does not loop.
      if (error instanceof Error && INSTALL_BUSY.test(error.message)) {
        return { connectorId, outcome: "skipped", why: "install lock held" };
      }
      save(connectorId, { ...deps.state.connector(connectorId), failedAttempt: { at: now(), digest: candidate.digest, version: candidate.version ?? null } });
      return { connectorId, outcome: "skipped", why: "install did not run" };
    }
  }

  /** One round over every installed connector. Idle when the owner turned the switch off. */
  async function runOnce(): Promise<readonly AutoUpdateRound[]> {
    const records = await deps.installed();
    const rounds: AutoUpdateRound[] = [];
    // A connector that was being verified this round is not offered a release in the same round.
    const verified = new Set<string>();
    for (const record of records) {
      const state = deps.state.connector(record.connectorId);
      if (state.phase) {
        verified.add(record.connectorId);
        const round = await verify(record, state);
        if (round) rounds.push(round);
      }
    }
    if (!deps.state.enabled()) return rounds;
    const view = await deps.catalog().catch(() => null);
    if (!view?.fresh) return rounds;
    for (const record of records) {
      const state = deps.state.connector(record.connectorId);
      if (state.phase || verified.has(record.connectorId)) continue;
      const round = await consider(record, view);
      if (round) rounds.push(round);
    }
    return rounds;
  }

  return { runOnce };
}
