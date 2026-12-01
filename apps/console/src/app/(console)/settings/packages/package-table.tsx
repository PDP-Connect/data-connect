"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import { EmptyRows, Row, RowGroup } from "../../components/row.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { WentWrong } from "../../sources/add/connect-parts.tsx";
import { uninstallConnectorAction, updateConnectorAction } from "../../sources/add/connector-install-actions.ts";
import { type PackageRow, packagesCopy } from "./package-rows-model.ts";
import { Button } from "../../components/button.tsx";

function PackageRowView({ row }: { row: PackageRow }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const run = (act: () => Promise<{ ok: true } | { message: string; ok: false }>) => {
    setError(null);
    startTransition(async () => {
      const result = await act();
      if (result.ok) router.refresh();
      else setError(result.message);
    });
  };
  const update = row.updateTo ? (
    <Button tone="outlined" disabled={isPending} onClick={() => run(() => updateConnectorAction(row.connectorId))} type="button">
      Update
    </Button>
  ) : null;
  const uninstall = row.canUninstall ? (
    <Button tone="danger"
      disabled={isPending}
      onClick={() => {
        if (window.confirm(packagesCopy.uninstallConfirm(row.displayName))) run(() => uninstallConnectorAction(row.connectorKey));
      }}
      type="button"
    >
      Uninstall
    </Button>
  ) : null;
  // GRAMMAR.md 3: one trailing button. A package that can be both updated and uninstalled opens
  // its two actions as rows.
  const [open, setOpen] = useState(false);
  const both = Boolean(update && uninstall);
  const version = row.upToDate && !row.canUninstall
    ? [row.version, packagesCopy.upToDate].filter(Boolean).join(" · ")
    : row.version;
  return (
    <div data-testid={`package-row-${row.connectorKey}`}>
      <Row
        action={both ? undefined : (update ?? uninstall ?? undefined)}
        expanded={both ? open : undefined}
        mark={<ConnectorMark connectorId={row.connectorKey} icon={row.icon} name={row.displayName} />}
        label="package"
        name={row.displayName}
        onClick={both ? () => setOpen(!open) : undefined}
        second={row.canUninstall ? (
          <>
            {version}
            <span className="block">{packagesCopy.uninstallConsequence}</span>
          </>
        ) : version ?? undefined}
      >
        {both && open ? <div className="rr-g-buttons">{update}{uninstall}</div> : null}
        {error ? (
          <div className="rr-g-stack" role="alert">
            <StateMark tone="attention">{packagesCopy.couldNot}</StateMark>
            <WentWrong message={error} />
          </div>
        ) : null}
      </Row>
    </div>
  );
}

export function PackageTable({ rows }: { rows: readonly PackageRow[] }) {
  return (
    <RowGroup>
      {rows.length === 0 ? (
        <div data-testid="package-table-empty">
          <EmptyRows note={packagesCopy.empty} />
        </div>
      ) : (
        <div className="rr-g-group__body" data-testid="package-table">
          {rows.map((row) => (
            <PackageRowView key={row.connectorKey} row={row} />
          ))}
        </div>
      )}
    </RowGroup>
  );
}
