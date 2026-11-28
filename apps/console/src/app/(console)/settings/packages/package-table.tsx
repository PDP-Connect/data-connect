"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcButton } from "@pdpp/brand-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import { EmptyRows, Row, RowGroup } from "../../components/row.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { WentWrong } from "../../sources/add/connect-parts.tsx";
import { uninstallConnectorAction, updateConnectorAction } from "../../sources/add/connector-install-actions.ts";
import { type PackageRow, packagesCopy } from "./package-rows-model.ts";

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
    <IcButton disabled={isPending} onClick={() => run(() => updateConnectorAction(row.connectorId))} type="button" variant="ghost">
      Update
    </IcButton>
  ) : null;
  const uninstall = row.canUninstall ? (
    <IcButton
      disabled={isPending}
      onClick={() => {
        if (window.confirm(packagesCopy.uninstallConfirm(row.displayName))) run(() => uninstallConnectorAction(row.connectorKey));
      }}
      type="button"
      variant="destructive"
    >
      Uninstall
    </IcButton>
  ) : null;
  return (
    <div data-testid={`package-row-${row.connectorKey}`}>
      <Row
        action={update || uninstall ? <span className="rr-g-buttons">{update}{uninstall}</span> : undefined}
        mark={<ConnectorMark connectorId={row.connectorKey} icon={row.icon} name={row.displayName} />}
        name={row.displayName}
        second={row.version ?? undefined}
      >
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
