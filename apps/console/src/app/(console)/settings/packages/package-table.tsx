"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords, formatCount as formatCountIn } from "@pdpp/display/plain-words";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type TransitionStartFunction, useEffect, useRef, useState, useTransition } from "react";
import { Button } from "../../components/button.tsx";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import { EmptyRows, Row, RowGroup } from "../../components/row.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { connectorUpdateFailure } from "../../lib/connector-install-transient.ts";
import { heldUpdateSentence, UPDATE_NEEDS_REVIEW } from "../../lib/connector-auto-update-words.ts";
import type { ConnectorUpdateBatch, ConnectorUpdateBatchRow, ConnectorUpdateResult } from "../../lib/connector-install-contract.ts";
import {
  readConnectorUpdateBatchAction,
  startConnectorUpdateBatchAction,
  uninstallConnectorAction,
  updateConnectorAction,
} from "../../sources/add/connector-install-actions.ts";
import { canUpdateInBulk, type PackageRow, packageVersionLine, packagesCopy, updateFailureDetails } from "./package-rows-model.ts";

function PackageRowView({
  row,
  result,
  batchState,
  pending,
  onUpdate,
  startAction,
}: {
  row: PackageRow;
  result: ConnectorUpdateResult | undefined;
  batchState: ConnectorUpdateBatchRow | undefined;
  pending: boolean;
  onUpdate: (row: PackageRow) => void;
  startAction: TransitionStartFunction;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [uninstallFailed, setUninstallFailed] = useState(false);
  const done = row.upToDate || result?.ok || batchState?.status === "done";
  const failureReason = result && !result.ok ? result.reason : batchState?.status === "failed" ? batchState.reason : null;
  const failure = !done && failureReason ? batchFailureDetails(failureReason, row.displayName) : null;
  const version = result?.ok ? result.version : done ? row.updateTo ?? row.version : packageVersionLine(row);
  const progressLabel = batchState?.status === "waiting" ? "Waiting"
    : batchState?.status === "updating" ? "Updating…" : null;
  const versionAndState = [version, row.upToDate ? packagesCopy.upToDate : null, row.updatedLine].filter(Boolean).join(" · ") || version;
  const updateLabel = failure ? "Try again" : "Update";
  const update = row.canUpdate && !done && (!failure || failure.retry) ? (
    <Button
      aria-label={`${updateLabel} ${row.displayName}`}
      disabled={pending}
      tone="outlined"
      onClick={() => onUpdate(row)}
      type="button"
    >
      {updateLabel}
    </Button>
  ) : null;
  const uninstall = row.canUninstall ? (
    <Button
      aria-label={`Uninstall ${row.displayName}`}
      disabled={pending}
      tone="danger"
      onClick={() => {
        if (!window.confirm(packagesCopy.uninstallConfirm(row.displayName))) return;
        setUninstallFailed(false);
        startAction(async () => {
          try {
            const removed = await uninstallConnectorAction(row.connectorKey);
            if (removed.ok) {
              router.refresh();
              return;
            }
          } catch {
            // The server may have become unreachable while the request ran.
          }
          setUninstallFailed(true);
        });
      }}
      type="button"
    >
      Uninstall
    </Button>
  ) : null;
  return (
    <div data-testid={`package-row-${row.connectorKey}`}>
      <Row
        action={update ?? undefined}
        expanded={open}
        mark={<ConnectorMark connectorId={row.connectorKey} icon={row.icon} name={row.displayName} />}
        label="package"
        name={row.displayName}
        onClick={() => setOpen(!open)}
        second={versionAndState}
      >
        {progressLabel ? <p role="status">{progressLabel}</p> : null}
        {done && !row.upToDate ? <p role="status">{packagesCopy.upToDate}</p> : null}
        {failure ? (
          <p role="alert">
            <StateMark tone="attention">{packagesCopy.updateFailed(row.displayName)}</StateMark>{" "}
            {failure.note} {failure.checks ? <Link className="rr-g-inline" href="/settings/troubleshooting">{packagesCopy.troubleshooting}</Link> : null}
          </p>
        ) : null}
        {row.updateBlock && !done ? <p>{row.updateBlock}</p> : null}
        {row.held && row.canUpdate && !done ? <p data-testid="held-update">{heldUpdateSentence(row.displayName, row.held)}</p> : null}
        {row.failedLine && !done ? <p data-testid="install-failed">{row.failedLine}</p> : null}
        {row.skippedLine && !done ? <p data-testid="skipped-update">{row.skippedLine}</p> : null}
        {open ? (
          <>
            {uninstall ? (
              <div className="rr-g-stack">
                <p>{packagesCopy.uninstallConsequence}</p>
                <div className="rr-g-buttons">{uninstall}</div>
              </div>
            ) : (
              <p>{row.uninstallBlock ?? packagesCopy.uninstallUnknown}</p>
            )}
            {uninstall && uninstallFailed ? (
              <p role="alert">{packagesCopy.uninstallFailed(row.displayName)} <Link className="rr-g-inline" href="/settings/troubleshooting">{packagesCopy.troubleshooting}</Link></p>
            ) : null}
          </>
        ) : null}
      </Row>
    </div>
  );
}

const updateResultKey = (row: PackageRow) => `${row.connectorKey}:${row.updateDigest ?? ""}`;

const batchFailureDetails = (reason: Extract<ConnectorUpdateBatchRow, { status: "failed" }>["reason"], name: string) => {
  switch (reason) {
    case "interrupted": return { note: `DataConnect restarted while it was updating ${name}.`, retry: true, checks: false };
    case "not_started": return { note: "DataConnect restarted before this update began.", retry: true, checks: false };
    case "not_allowed": return { note: "Sign in again, then try this update.", retry: true, checks: false };
    case "server": return { note: `The connection dropped while updating ${name}.`, retry: true, checks: false };
    case "timeout": return { note: "The update took too long. Check the installed version before trying again.", retry: true, checks: true };
    case "sync_running": return { note: `A sync of ${name} was running, so nothing was updated. Try again when it ends.`, retry: true, checks: false };
    case "busy": return { note: "This update waited for another operation to finish. Try again when that operation ends.", retry: true, checks: false };
    case "unknown": return { note: "Check the installed version before trying again. The server couldn’t confirm that the update finished.", retry: true, checks: true };
    default: return updateFailureDetails[reason];
  }
};

const batchRunning = (batch: ConnectorUpdateBatch | null | undefined) =>
  batch?.rows.some((row) => row.status === "waiting" || row.status === "updating") ?? false;
const batchPollMs = 2_000;

export function PackageTable({
  initialBatch,
  rows,
}: { initialBatch?: ConnectorUpdateBatch | null | undefined; rows: readonly PackageRow[] }) {
  const router = useRouter();
  const [results, setResults] = useState(() => new Map<string, ConnectorUpdateResult>());
  const [batch, setBatch] = useState(initialBatch);
  const [needsRead, setNeedsRead] = useState(initialBatch === undefined);
  const [readUnavailable, setReadUnavailable] = useState(false);
  const [startMessage, setStartMessage] = useState<string | null>(null);
  const [pending, startAction] = useTransition();
  const starting = useRef(false);
  const running = batchRunning(batch);

  useEffect(() => {
    if (pending || (!running && !needsRead)) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const response = await readConnectorUpdateBatchAction();
        if (stopped) return;
        if (response.ok) {
          setBatch(response.batch);
          setNeedsRead(false);
          setReadUnavailable(false);
          if (!batchRunning(response.batch)) {
            if (running || (needsRead && response.batch)) router.refresh();
            return;
          }
        } else {
          setReadUnavailable(true);
        }
      } catch {
        if (stopped) return;
        setReadUnavailable(true);
      }
      timer = setTimeout(read, batchPollMs);
    }
    timer = setTimeout(read, needsRead ? 0 : batchPollMs);
    return () => { stopped = true; clearTimeout(timer); };
  }, [needsRead, pending, router, running]);

  const batchRows = new Map(batch?.rows.map((row) => [row.connector_id, row] as const));
  function stateFor(row: PackageRow) {
    const state = batchRows.get(row.connectorId);
    if (!state) return undefined;
    if (state.status === "waiting" || state.status === "updating") return state;
    return row.updateDigest && state.digest !== row.updateDigest ? undefined : state;
  }

  const targets = rows.filter((row) => {
    const result = results.get(updateResultKey(row));
    const state = stateFor(row);
    if (!canUpdateInBulk(row)) return false;
    if (result) return !result.ok && updateFailureDetails[result.reason].retry;
    return !state || (state.status === "failed" && batchFailureDetails(state.reason, row.displayName).retry);
  });

  function updateOne(row: PackageRow) {
    startAction(async () => {
      let outcome: ConnectorUpdateResult;
      try {
        outcome = await updateConnectorAction(row.connectorId, row.updateDigest ?? "");
      } catch (error) {
        outcome = { ok: false, message: "", reason: connectorUpdateFailure(error) };
      }
      setResults((previous) => new Map(previous).set(updateResultKey(row), outcome));
      if (!outcome.ok && outcome.reason === "release_changed") router.refresh();
    });
  }

  function updateAll() {
    if (starting.current || running || needsRead || pending) return;
    starting.current = true;
    setStartMessage(null);
    startAction(async () => {
      try {
        const response = await startConnectorUpdateBatchAction(targets.map(({ connectorId, updateDigest }) => ({
          connector_id: connectorId,
          ...(updateDigest ? { digest: updateDigest } : {}),
        })));
        if (response.ok) {
          setBatch(response.batch);
          setNeedsRead(false);
          setReadUnavailable(false);
          setResults((previous) => {
            const next = new Map(previous);
            for (const target of targets) next.delete(updateResultKey(target));
            return next;
          });
          if (!batchRunning(response.batch)) router.refresh();
          return;
        }
        if (response.busy) {
          setStartMessage("Another update is running. Try again when it finishes.");
        } else {
          setStartMessage("Couldn’t confirm that updates started.");
        }
      } catch {
        setStartMessage("Couldn’t confirm that updates started.");
      } finally {
        starting.current = false;
      }
      // A lost start response doesn't tell us whether the server accepted it. Read, don't submit again.
      setNeedsRead(true);
    });
  }

  const updated = batch?.rows.filter((row) => row.status === "done").length ?? 0;
  const failed = batch?.rows.filter((row) => row.status === "failed").length ?? 0;
  const remaining = (batch?.rows.length ?? 0) - updated - failed;
  const formatCount = (count: number) => formatCountIn(count, "en-US");
  const stillWaiting = rows.filter((row) =>
    (row.canUpdate || row.needsYou) && !row.upToDate
    && !results.get(updateResultKey(row))?.ok && !["done", "failed"].includes(stateFor(row)?.status ?? ""));
  const individual = stillWaiting.filter((row) => row.canUpdate && !canUpdateInBulk(row));
  const summary = batch && !running && updated + failed > 0
    ? `${countWords(updated, { one: "service", other: "services" }, "en-US")} updated.${failed ? ` ${formatCount(failed)} couldn’t update.` : ""}${stillWaiting.length > individual.length ? " Updates still wait." : ""}`
    : null;
  return (
    <RowGroup action={running || targets.length > 1 ? (
      <Button tone="outlined" disabled={pending || running || needsRead} onClick={updateAll} type="button">{running ? "Updating…" : "Update all"}</Button>
    ) : undefined}>
      {running ? <p role="status">Updates are running on the server. You can leave this page. {formatCount(remaining)} left.</p>
        : pending ? <p role="status">Working…</p> : null}
      {summary ? <div role="status">
        <p>{summary}</p>
        {individual.map((row) => <p key={row.connectorKey}>
          {row.held ? heldUpdateSentence(row.displayName, row.held)
            : row.blocked ? `${row.displayName} — ${UPDATE_NEEDS_REVIEW}`
            : `Update ${row.displayName} separately. DataConnect couldn’t check its automatic update settings.`}
        </p>)}
      </div> : null}
      {startMessage && !running ? <p role="status">{startMessage}</p> : null}
      {readUnavailable ? <p role="status">Couldn’t check update progress. Trying again…</p> : null}
      {rows.length === 0 ? (
        <div data-testid="package-table-empty">
          {running || needsRead ? null : <EmptyRows note={packagesCopy.empty} />}
        </div>
      ) : (
        <div className="rr-g-group__body" data-testid="package-table">
          {rows.map((row) => {
            const state = stateFor(row);
            const result = results.get(updateResultKey(row));
            const active = state?.status === "waiting" || state?.status === "updating";
            return (
              <PackageRowView
                key={row.connectorKey}
                batchState={active || state?.status === "done" || !result ? state : undefined}
                onUpdate={updateOne}
                pending={pending || running}
                result={active ? undefined : result}
                row={row}
                startAction={startAction}
              />
            );
          })}
        </div>
      )}
    </RowGroup>
  );
}
