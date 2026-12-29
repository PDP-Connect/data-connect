// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Installs connector updates on their own, behind the same install path as the manual Update press.
 *
 * One connector's state machine (persisted in `AutoUpdateStateStore`, formally modelled: see the PR):
 *
 *   idle --check--> held                       (the classifier would not install it unattended)
 *   idle --check--> [intent] --> verifying-first-sync
 *   verifying-first-sync --a source's first run failed, that source synced before--> rollback
 *        rollback ok  --> verifying-rollback-sync
 *             a source's first run ok --> idle, the update's digest is skipped for good
 *             every source settled, none ok --> idle, not blamed; a retry waits for the old version to sync ok again
 *        rollback failed --> idle, "maybe the cause" is recorded
 *   verifying-first-sync --every source settled, no blamable failure--> idle
 *
 * What counts as a first run (the evidence): per source, the first settled run that started at or after the swap
 * began, kept in the phase once seen. The swap runs under the connector's lifecycle lock with no sync in flight and
 * sync launch re-checks the install under the same lock, so a run that started after the swap began ran on the new
 * digest. A run that `succeeded` counts as success even with known gaps; a `failed` run counts as a failure unless it
 * was a refusal before launch (the install changed, the connector was not installed, the run was cancelled before it
 * started or by the owner); `cancelled`, `skipped` and `abandoned` runs say nothing about a version.
 *
 * Retries: a digest is installed unattended at most twice. The second try waits until a sync of the older version
 * succeeded again after the rollback; a second rollback of one digest skips it. A failed install is not retried.
 * Every swap re-checks the digest it planned on, the owner's switch, the attempt count and the absence of a running
 * sync under the lifecycle lock (`ConnectorInstallService.update` / `rollbackToPrevious`), and fails closed on state it
 * cannot read.
 */
import type { ConnectorCatalogEntry, ConnectorCatalogView, ConnectorInstallRecord, UnattendedSwap } from "./index.ts";
import { ConnectorInstallTimeoutError, ConnectorUpdateReleaseChangedError, isRegistryUnreachable, UnattendedSwapRefusedError } from "./index.ts";
import { DirectoryLockBusyError } from "./directory-lock.ts";
import { ConnectorInstanceAdmissionError } from "../connector-instance-write-coordinator.ts";
import { ConfigStaleWriteError } from "../stores/connector-instance-config-store.ts";
import { ConnectorDownloadRefused } from "./registry-fetch.ts";
import {
  heldUpdate,
  AutoUpdateStateUnreadableError,
  isSkippedDigest,
  readAutoUpdateInstantMs,
  type AutoUpdateStateStore,
  type ConnectorAutoUpdateState,
  type FirstRunEvidence,
} from "./auto-update-state.ts";
import { isDeepStrictEqual } from "node:util";
import { classifyUpdate, UPDATE_RULE } from "./update-classifier.ts";

/** A settled run that says something about the version it ran on. */
export interface SettledRun {
  readonly runId: string | null;
  readonly sourceId: string;
  readonly startedAt: string;
  readonly status: "failed" | "succeeded";
}

export interface AutoUpdaterDeps {
  /** Fresh catalog or null when it cannot be reached (offline). */
  readonly catalog: () => Promise<ConnectorCatalogView | null>;
  /** The signed manifest of exactly this release of the connector. */
  readonly candidateManifest: (connectorId: string, digest: string) => Promise<Record<string, unknown> | null>;
  readonly installed: () => Promise<readonly ConnectorInstallRecord[]>;
  readonly now?: () => Date;
  readonly onChanged?: (connectorId: string) => void;
  /** Told why an update was not installed, once for each release that is not tried again. */
  readonly onInstallFailed?: (reason: string) => void;
  /** Settles interrupted work. Returned connector failures are isolated from other installed sources. */
  readonly reconcile: () => Promise<void | ReadonlySet<string>>;
  readonly rollback: (connectorId: string, fromDigest: string) => Promise<ConnectorInstallRecord>;
  /** Settled runs of the connector that started at or after `sinceIso` (all of them when null), oldest first. */
  readonly settledRuns: (connectorId: string, sinceIso: string | null, selection?: {
    readonly before?: string;
    readonly latestSuccess?: boolean;
  }) => Promise<readonly SettledRun[]>;
  /** Whose sources these are. Without it a stopped sync is recorded with no owner, and nobody is told it was theirs. */
  readonly ownersOfSources?: (sourceIds: readonly string[]) => Promise<readonly string[]>;
  readonly state: AutoUpdateStateStore;
  readonly update: (connectorId: string, expectDigest: string, plan: UnattendedSwap) => Promise<ConnectorInstallRecord>;
}

export type AutoUpdateRound =
  | { readonly connectorId: string; readonly outcome: "installed" | "held" | "rolled-back" | "rollback-failed" }
  | { readonly connectorId: string; readonly outcome: "skipped"; readonly why: string };

/** The message `acquireDirectoryLock` gives for the install lock when another install holds it. */
const INSTALL_BUSY = /installation is in progress/i;

/**
 * A condition of the moment, not a fact about the release: another install or catalog refresh holds its lock, or the
 * registry could not be asked, or a download check stopped it on this network. The round ends quietly and the next one tries again; nothing is remembered.
 */
function isPassingCondition(error: unknown): boolean {
  return error instanceof DirectoryLockBusyError || error instanceof ConnectorDownloadRefused ||
    error instanceof ConnectorInstallTimeoutError ||
    error instanceof ConnectorInstanceAdmissionError || error instanceof ConfigStaleWriteError ||
    (error instanceof Error && INSTALL_BUSY.test(error.message)) || isRegistryUnreachable(error);
}

const LOCAL_PATH = /(?:[A-Za-z]:\\|\/)[^\s'"]+/g;

/** One short line for the server log, without the places of files on this computer. */
function failureReason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(LOCAL_PATH, "<path>").slice(0, 300);
}

function latestOf(entries: readonly ConnectorCatalogEntry[], connectorId: string): ConnectorCatalogEntry | undefined {
  return entries.find((entry) => entry.connector_id === connectorId && entry.latest === true);
}

/** The first settled run of each source. */
function firstPerSource(runs: readonly SettledRun[]): Map<string, FirstRunEvidence> {
  const first = new Map<string, FirstRunEvidence>();
  for (const run of runs) {
    if (!first.has(run.sourceId)) first.set(run.sourceId, { runId: run.runId, startedAt: run.startedAt, status: run.status });
  }
  return first;
}

/** Did the sync before the swap succeed, per source: the newest settled run of each. */
export function previousSucceededPerSource(runs: readonly SettledRun[]): Record<string, boolean> {
  const latest = new Map<string, SettledRun>();
  for (const run of runs) latest.set(run.sourceId, run);
  return Object.fromEntries([...latest].map(([sourceId, run]) => [sourceId, run.status === "succeeded"]));
}

export const FIRST_SYNC_WINDOW_MS = 24 * 60 * 60 * 1000;

export function createAutoUpdater(deps: AutoUpdaterDeps) {
  const now = () => (deps.now ?? (() => new Date()))().toISOString();
  const changed = (connectorId: string) => deps.onChanged?.(connectorId);
  const owned = (ownerSubjectIds: readonly string[]) => (ownerSubjectIds.length > 0 ? { ownerSubjectIds } : {});
  /** Who owns these sources. A lookup that fails records no owner: nobody is told it was their sync. */
  const ownersOf = async (sourceIds: readonly string[]): Promise<string[]> => {
    if (!deps.ownersOfSources) return [];
    try {
      return [...new Set(await deps.ownersOfSources(sourceIds))].sort();
    } catch {
      return [];
    }
  };

  /** Moves a connector forward when its post-swap first runs have settled. */
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: One verdict per phase, in the order the model checks.
  async function verify(record: ConnectorInstallRecord): Promise<AutoUpdateRound | null> {
    const connectorId = record.connectorId;
    const { state, version } = await deps.state.read(connectorId);
    const phase = state.phase;
    if (!phase || state.intent) return null;
    if (record.digest !== phase.digest) {
      // Another swap happened since: the evidence belongs to a digest that is no longer active.
      await deps.state.mutate(connectorId, (fresh) => (fresh.phase?.digest === phase.digest ? { ...fresh, phase: undefined } : fresh));
      return { connectorId, outcome: "skipped", why: "install changed" };
    }
    // An unused connector source must not keep a phase open indefinitely. Use a fixed window
    // from the durable swap timestamp, not from when this process started or first polled.
    const phaseStart = readAutoUpdateInstantMs(phase.since);
    if (phaseStart === null) throw new AutoUpdateStateUnreadableError(`connector:${connectorId}`);
    const deadline = phaseStart + FIRST_SYNC_WINDOW_MS;
    const windowEnded = Date.parse(now()) >= deadline;
    const seen = firstPerSource(await deps.settledRuns(connectorId, new Date(phaseStart).toISOString(), { before: new Date(deadline).toISOString() }));
    const evidence: Record<string, FirstRunEvidence> = { ...phase.evidence };
    let learned = false;
    for (const [sourceId, run] of seen) {
      // Evidence is written once per source and never replaced.
      if (!Object.hasOwn(evidence, sourceId)) {
        evidence[sourceId] = run;
        learned = true;
      }
    }
    const previouslyWorking = Object.keys(phase.previousSucceeded).filter((id) => phase.previousSucceeded[id] === true);
    const checkingRollback = phase.name === "verifying-rollback-sync";
    const affected = checkingRollback
      ? phase.affectedSourceIds ?? []
      : previouslyWorking.filter((id) => evidence[id]?.status === "failed").sort();
    const sources = checkingRollback ? affected : previouslyWorking;
    const hasEvidence = checkingRollback ? sources.some((id) => Object.hasOwn(evidence, id)) : Object.keys(evidence).length > 0;
    const allSettled = hasEvidence && (windowEnded || sources.every((id) => Object.hasOwn(evidence, id)));
    const settleWith = async (next: (fresh: ConnectorAutoUpdateState) => ConnectorAutoUpdateState) => {
      await deps.state.mutate(connectorId, (fresh) =>
        fresh.phase?.digest === phase.digest && fresh.phase.name === phase.name && fresh.phase.since === phase.since && !fresh.intent
          ? next(fresh)
          : fresh
      );
      changed(connectorId);
    };
    const keepEvidence = (fresh: ConnectorAutoUpdateState): ConnectorAutoUpdateState =>
      fresh.phase ? { ...fresh, phase: { ...fresh.phase, evidence } } : fresh;

    if (windowEnded && !hasEvidence) {
      // No sync supplies no blame, and does not prove the rollback version also fails.
      await settleWith((fresh) => ({ ...fresh, phase: undefined }));
      return { connectorId, outcome: "skipped", why: "first sync window expired" };
    }
    if (checkingRollback) {
      if (affected.some((id) => evidence[id]?.status === "succeeded")) {
        const ownerSubjectIds = await ownersOf(affected);
        await settleWith((fresh) => ({
          ...fresh,
          phase: undefined,
          skipped: isSkippedDigest(fresh, phase.fromDigest)
            ? fresh.skipped
            : [...(fresh.skipped ?? []), { at: phase.updatedAt, cause: "stopped_sync" as const, digest: phase.fromDigest, ...owned(ownerSubjectIds), version: phase.version }],
        }));
        return { connectorId, outcome: "skipped", why: "rollback settled" };
      }
      if (allSettled) {
        // The older version fails too, so the update is not the cause: no blame. A retry waits for the old version to sync again.
        await settleWith((fresh) => ({
          ...fresh,
          attempts: {
            ...fresh.attempts,
            [phase.fromDigest]: {
              affectedSourceIds: affected,
              awaitingOldSuccess: true,
              count: fresh.attempts?.[phase.fromDigest]?.count ?? 1,
              olderFailed: true,
              restoredDigest: phase.digest,
              since: now(),
            },
          },
          phase: undefined,
        }));
        return { connectorId, outcome: "skipped", why: "rollback settled" };
      }
    } else {
      // A previously working source's failure decides before any unrelated success.
      if (affected.length > 0) {
        if (!state.previous) {
          await settleWith((fresh) => ({ ...fresh, phase: undefined }));
          return { connectorId, outcome: "skipped", why: "first sync settled" };
        }
        // Persist the failure set before the lifecycle swap. A restart or a
        // temporarily unavailable install lock must not lose attribution.
        if (learned || !isDeepStrictEqual(phase.affectedSourceIds, affected)) {
          const recorded = await deps.state.compareAndWrite(connectorId, version, {
            ...state,
            phase: { ...phase, evidence, affectedSourceIds: affected },
          });
          if (!recorded) return { connectorId, outcome: "skipped", why: "rollback waits: pending" };
        }
        try {
          await deps.rollback(connectorId, phase.digest);
          changed(connectorId);
          return { connectorId, outcome: "rolled-back" };
        } catch (error) {
          if (error instanceof UnattendedSwapRefusedError) {
            return { connectorId, outcome: "skipped", why: `rollback waits: ${error.why}` };
          }
          // Another install holds the lock: the phase and the recorded failure stay, and the next round goes back.
          if (isPassingCondition(error)) return { connectorId, outcome: "skipped", why: "rollback waits: busy" };
          const ownerSubjectIds = await ownersOf(affected);
          await settleWith((fresh) => ({ ...fresh, maybeCause: { at: phase.updatedAt, digest: phase.digest, ...owned(ownerSubjectIds) }, phase: undefined }));
          return { connectorId, outcome: "rollback-failed" };
        }
      }
      if (allSettled) {
        await settleWith((fresh) => ({ ...fresh, phase: undefined }));
        return { connectorId, outcome: "skipped", why: "first sync settled" };
      }
    }
    if (learned) {
      // Written under the version this round read, so a concurrent writer is not overwritten.
      await deps.state.compareAndWrite(connectorId, version, keepEvidence(state));
    }
    return { connectorId, outcome: "skipped", why: "no sync since" };
  }

  /** An unattended retry waits for the affected sources to recover on the restored version. */
  async function releaseRetryGates(record: ConnectorInstallRecord, state: ConnectorAutoUpdateState): Promise<void> {
    const restoredAt = readAutoUpdateInstantMs(record.activatedAt);
    if (restoredAt === null) return;
    const waitingSince = Object.values(state.attempts ?? {}).flatMap((attempt) => {
      if (!attempt.awaitingOldSuccess || !attempt.affectedSourceIds?.length) return [];
      const since = readAutoUpdateInstantMs(attempt.since);
      return since === null ? [] : [since];
    });
    const earliest = waitingSince.sort((a, b) => a - b)[0];
    if (earliest === undefined) return;
    const runs = await deps.settledRuns(record.connectorId, new Date(earliest).toISOString(), { latestSuccess: true });
    await deps.state.mutate(record.connectorId, (fresh) => {
      const attempts = { ...fresh.attempts };
      let touched = false;
      for (const [digest, attempt] of Object.entries(attempts)) {
        // Legacy gates have no trustworthy source attribution; only explicit manual updates bypass them.
        if (!attempt.awaitingOldSuccess || !attempt.since || !attempt.affectedSourceIds?.length) continue;
        // The wait is for the restored version to sync again. With another digest active (the owner installed one by
        // hand), a success says nothing about it, and a run before this digest was activated ran on something else.
        if (attempt.restoredDigest !== record.digest) continue;
        const waitingAt = readAutoUpdateInstantMs(attempt.since);
        if (waitingAt === null) continue;
        const since = Math.max(waitingAt, restoredAt);
        if (attempt.affectedSourceIds.every((id) =>
          runs.some((run) => {
            if (run.sourceId !== id || run.status !== "succeeded") return false;
            const started = readAutoUpdateInstantMs(run.startedAt);
            return started !== null && started >= since;
          })
        )) {
          attempts[digest] = { ...attempt, awaitingOldSuccess: false };
          touched = true;
        }
      }
      return touched ? { ...fresh, attempts } : fresh;
    });
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: The gates before an unattended install, in order.
  async function consider(record: ConnectorInstallRecord, view: ConnectorCatalogView): Promise<AutoUpdateRound | null> {
    const connectorId = record.connectorId;
    const state = await deps.state.connector(connectorId);
    const candidate = latestOf(view.entries, connectorId);
    if (!candidate || candidate.digest === record.digest) {
      if (state.held || state.failedAttempt) {
        await deps.state.mutate(connectorId, (fresh) => ({ ...fresh, failedAttempt: undefined, held: undefined }));
        changed(connectorId);
      }
      return null;
    }
    if (state.blocked) return { connectorId, outcome: "skipped", why: "blocked" };
    if (isSkippedDigest(state, candidate.digest)) return { connectorId, outcome: "skipped", why: "skipped version" };
    const judged = (noted: { readonly digest: string; readonly fromDigest?: string } | undefined) =>
      noted?.digest === candidate.digest && noted.fromDigest === record.digest;
    if (judged(state.held)) return { connectorId, outcome: "held" };
    if (judged(state.failedAttempt)) {
      return { connectorId, outcome: "skipped", why: "failed before" };
    }
    const attempt = state.attempts?.[candidate.digest];
    if (attempt && (attempt.count >= 2 || (attempt.count >= 1 && attempt.awaitingOldSuccess))) {
      return { connectorId, outcome: "skipped", why: "attempt limit" };
    }
    let manifest: Record<string, unknown> | null;
    try {
      // The exact release about to be installed, by digest, never "whatever is latest now".
      manifest = await deps.candidateManifest(connectorId, candidate.digest);
    } catch {
      return { connectorId, outcome: "skipped", why: "manifest unavailable" };
    }
    const verdict = classifyUpdate(record.manifest, manifest);
    if (verdict.action === "hold") {
      await deps.state.mutate(connectorId, (fresh) => ({
        ...fresh,
        failedAttempt: undefined,
        held: heldUpdate(now(), { fromDigest: record.digest, toDigest: candidate.digest }, candidate.version ?? null, verdict),
      }));
      changed(connectorId);
      return { connectorId, outcome: "held" };
    }
    // A hold that the rule no longer asks for is not shown while the install waits.
    if (state.held) {
      await deps.state.mutate(connectorId, (fresh) => ({ ...fresh, held: undefined }));
      changed(connectorId);
    }
    const previousSucceeded = previousSucceededPerSource(await deps.settledRuns(connectorId, null, { before: now() }));
    try {
      // The installer checks the staged bytes against this manifest before it activates anything.
      await deps.update(connectorId, candidate.digest, { approvedManifest: manifest as Record<string, unknown>, fromDigest: record.digest, previousSucceeded });
      changed(connectorId);
      return { connectorId, outcome: "installed" };
    } catch (error) {
      const report = () => {
        try {
          deps.onInstallFailed?.(`${connectorId} ${record.version ?? record.digest} to ${candidate.version ?? candidate.digest}: ${failureReason(error)}`);
        } catch {
          // The record below must be written even when nobody can be told.
        }
      };
      if (error instanceof UnattendedSwapRefusedError && error.why === "manifest_changed") {
        report();
        // What the registry served is not what was classified. Nothing was activated; the release is not tried again.
        await deps.state.mutate(connectorId, (fresh) => ({
          ...fresh,
          failedAttempt: { at: now(), digest: candidate.digest, fromDigest: record.digest, rule: UPDATE_RULE, version: candidate.version ?? null },
        }));
        changed(connectorId);
        return { connectorId, outcome: "skipped", why: "installed bytes differ from the classified manifest" };
      }
      if (error instanceof UnattendedSwapRefusedError) return { connectorId, outcome: "skipped", why: error.why };
      if (error instanceof ConnectorUpdateReleaseChangedError) return { connectorId, outcome: "skipped", why: "release changed" };
      // A busy lock or an unreachable registry only postpones this round. Any other failure is remembered by digest:
      // the same release is not retried by a later round, so a release that cannot install does not loop.
      if (isPassingCondition(error)) {
        return { connectorId, outcome: "skipped", why: error instanceof Error && INSTALL_BUSY.test(error.message) ? "install lock held" : "busy or registry unreachable" };
      }
      report();
      await deps.state.mutate(connectorId, (fresh) => ({
        ...fresh,
        failedAttempt: { at: now(), digest: candidate.digest, fromDigest: record.digest, rule: UPDATE_RULE, version: candidate.version ?? null },
      }));
      changed(connectorId);
      return { connectorId, outcome: "skipped", why: "install did not run" };
    }
  }

  /** One round over every installed connector. Idle when the owner turned the switch off. */
  async function runOnce(): Promise<readonly AutoUpdateRound[]> {
    const reconciliation = await deps.reconcile().then(
      (failed) => ({ failed: failed ?? new Set<string>() }),
      () => null
    );
    if (!reconciliation) return [];
    const records = await deps.installed();
    const rounds: AutoUpdateRound[] = [];
    // A connector that was being verified this round is not offered a release in the same round.
    const verified = new Set<string>();
    const safely = async (record: ConnectorInstallRecord, work: () => Promise<AutoUpdateRound | null>) => {
      try {
        return await work();
      } catch (error) {
        // State that cannot be read or written: nothing is changed for this connector (fail closed).
        if (error instanceof AutoUpdateStateUnreadableError) {
          console.warn(`[connector-auto-update] Skipping ${record.connectorId}: update state unreadable.`);
          return { connectorId: record.connectorId, outcome: "skipped", why: "state unreadable" } as const;
        }
        throw error;
      }
    };
    for (const record of records) {
      // biome-ignore lint/performance/noAwaitInLoops: One connector at a time.
      const state = await safely(record, async () => {
        const read = await deps.state.connector(record.connectorId);
        if (reconciliation.failed.has(record.connectorId) || read.blocked) {
          verified.add(record.connectorId);
          return { connectorId: record.connectorId, outcome: "skipped", why: "blocked" } as const;
        }
        if (read.phase) {
          verified.add(record.connectorId);
          return await verify(record);
        }
        await releaseRetryGates(record, read);
        return null;
      });
      if (state) rounds.push(state);
    }
    if (!(await deps.state.enabled())) return rounds;
    const view = await deps.catalog().catch(() => null);
    if (!view?.fresh) return rounds;
    for (const record of records) {
      if (verified.has(record.connectorId)) continue;
      // biome-ignore lint/performance/noAwaitInLoops: One connector at a time.
      const round = await safely(record, async () => {
        const state = await deps.state.connector(record.connectorId);
        if (state.phase || state.intent) return null;
        return await consider(record, view);
      });
      if (round) rounds.push(round);
    }
    return rounds;
  }

  return { runOnce };
}
