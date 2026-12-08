"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type TransitionStartFunction, useState, useTransition } from "react";
import { Button } from "../../components/button.tsx";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import { EmptyRows, Row, RowGroup } from "../../components/row.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { heldUpdateSentence } from "../../lib/connector-auto-update-words.ts";
import type { ConnectorUpdateResult } from "../../lib/connector-install-contract.ts";
import { uninstallConnectorAction, updateConnectorAction } from "../../sources/add/connector-install-actions.ts";
import { approveOfferedConnectorUpdate } from "../../sources/add/approve-offered-connector-update.ts";
import { runUpdatesSequentially } from "../../sources/updates-ready-action.ts";
import { canUpdateInBulk, type PackageRow, packageVersionLine, packagesCopy, updateFailureDetails } from "./package-rows-model.ts";

function PackageRowView({
  row,
  result,
  pending,
  onUpdate,
  startAction,
}: {
  row: PackageRow;
  result: ConnectorUpdateResult | undefined;
  pending: boolean;
  onUpdate: (row: PackageRow) => void;
  startAction: TransitionStartFunction;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [uninstallFailed, setUninstallFailed] = useState(false);
  const failure = result && !result.ok ? updateFailureDetails[result.reason] : null;
  const version = result?.ok ? result.version : packageVersionLine(row);
  const versionAndState = [version, row.upToDate ? packagesCopy.upToDate : null, row.updatedLine].filter(Boolean).join(" · ") || version;
  const updateLabel = failure ? packagesCopy.retryUpdate : "Update";
  const update = row.canUpdate && !result?.ok && (!failure || failure.retry) ? (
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
        {result?.ok ? <p role="status">{packagesCopy.updated(row.displayName)}</p> : null}
        {failure ? (
          <p role="alert">
            <StateMark tone="attention">{packagesCopy.updateFailed(row.displayName)}</StateMark>{" "}
            {failure.note} {failure.checks ? <Link className="rr-g-inline" href="/server-checks">{packagesCopy.serverChecks}</Link> : null}
          </p>
        ) : null}
        {row.updateBlock ? <p>{row.updateBlock}</p> : null}
        {row.held && row.canUpdate && !result?.ok ? <p data-testid="held-update">{heldUpdateSentence(row.displayName, row.held)}</p> : null}
        {row.failedLine && !result?.ok ? <p data-testid="install-failed">{row.failedLine}</p> : null}
        {row.skippedLine ? <p data-testid="skipped-update">{row.skippedLine}</p> : null}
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
              <p role="alert">{packagesCopy.uninstallFailed(row.displayName)} <Link className="rr-g-inline" href="/server-checks">{packagesCopy.serverChecks}</Link></p>
            ) : null}
          </>
        ) : null}
      </Row>
    </div>
  );
}

const updateResultKey = (row: PackageRow) => `${row.connectorKey}:${row.targetDigest ?? ""}`;

export function PackageTable({ rows }: { rows: readonly PackageRow[] }) {
  const router = useRouter();
  const [results, setResults] = useState(() => new Map<string, ConnectorUpdateResult>());
  const [pending, startAction] = useTransition();
  const targets = rows.filter((row) => {
    const result = results.get(updateResultKey(row));
    return canUpdateInBulk(row) && (!result || (!result.ok && updateFailureDetails[result.reason].retry));
  });

  function update(selected: readonly PackageRow[]) {
    startAction(async () => {
      const outcomes = await runUpdatesSequentially(selected, (connectorId, digest) =>
        digest ? approveOfferedConnectorUpdate(connectorId, digest) : updateConnectorAction(connectorId)
      );
      setResults((previous) => {
        const next = new Map(previous);
        for (const row of selected) {
          const outcome = outcomes.get(row.connectorKey);
          if (outcome) next.set(updateResultKey(row), outcome);
        }
        return next;
      });
      if ([...outcomes.values()].some((result) => !result.ok && result.reason === "release_changed")) router.refresh();
    });
  }

  return (
    <RowGroup action={targets.length > 1 ? (
      <Button tone="outlined" disabled={pending} onClick={() => update(targets)} type="button">Update all</Button>
    ) : undefined}>
      {pending ? <p role="status">Working…</p> : null}
      {rows.length === 0 ? (
        <div data-testid="package-table-empty">
          <EmptyRows note={packagesCopy.empty} />
        </div>
      ) : (
        <div className="rr-g-group__body" data-testid="package-table">
          {rows.map((row) => (
            <PackageRowView
              key={row.connectorKey}
              onUpdate={(selected) => update([selected])}
              pending={pending}
              result={results.get(updateResultKey(row))}
              row={row}
              startAction={startAction}
            />
          ))}
        </div>
      )}
    </RowGroup>
  );
}
