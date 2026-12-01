// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { redirect } from "next/navigation";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { existingSourcesForConnector } from "../../../components/existing-sources-by-connector.ts";
import { connectorInstallRowModel } from "../../../lib/connector-install-presentation.ts";
import { ReferenceServerUnreachableError } from "../../../lib/owner-token.ts";
import { sourceSetupCardModel } from "../../../lib/source-setup-presentation.ts";
import { isDeterministicSourcesReadError } from "../../read-error-classification.ts";
import { findCatalogEntry, readAddSourceCatalog } from "../add-source-catalog-read.ts";
import { AddSourceTask } from "../add-source-header.tsx";
import { AddSourceLoadFailed } from "../add-source-list.tsx";
import { addSourceHref, existingSourceHref, isConnectableEntry, notFreshCopy, signInBlocked } from "../add-source-list-model.ts";
import { cannotAddWhy } from "../connect-copy.ts";
import { CannotBeAddedHere, ConnectTask, NewServiceNote } from "../connect-parts.tsx";
import { GettingReady } from "../getting-ready.tsx";
import { ProgramConnect } from "../program-connect.tsx";
import { RetrySourceSetup } from "../retry-source-setup.tsx";
import { connectPageHref, isProgramService } from "../service-setup-href.ts";

export const dynamic = "force-dynamic";

/**
 * "Connect <Name>" (design "Page 2"). A row on the list opens this page. If the
 * service is not on this computer yet, the page gets it ready by itself; once
 * it is ready, the form of its kind opens without a click.
 */
export default async function ConnectServicePage({ params }: { params: Promise<{ connector: string }> }) {
  const { connector: rawKey } = await params;
  const connectorKey = decodeURIComponent(rawKey);
  let read: Awaited<ReturnType<typeof readAddSourceCatalog>>;
  try {
    read = await readAddSourceCatalog({ withAccounts: false });
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError || isDeterministicSourcesReadError(err)) {
      return (
        <RecordroomShellWithPalette>
          <AddSourceLoadFailed />
        </RecordroomShellWithPalette>
      );
    }
    throw err;
  }
  const entry = findCatalogEntry(read, connectorKey);
  if (!entry && read.catalogTransientlyUnavailable) {
    // A catalog read that failed for now lists no packages, so a service known
    // only from its package is missing; that is not "can't be added".
    return (
      <RecordroomShellWithPalette>
        <AddSourceTask>
          <AddSourceLoadFailed href={addSourceHref(connectorKey)} message={notFreshCopy(null)} />
        </AddSourceTask>
      </RecordroomShellWithPalette>
    );
  }
  if (!entry) {
    return (
      <RecordroomShellWithPalette>
        <CannotBeAddedHere name={connectorKey} />
      </RecordroomShellWithPalette>
    );
  }
  if (entry.deploymentReadiness.state === "unchecked") {
    return (
      <RecordroomShellWithPalette>
        <ConnectTask connectorKey={entry.connectorKey} icon={entry.icon} name={entry.displayName}>
          <div className="rr-g-stack" role="status">
            <p>Couldn't check this source's setup.</p>
            <RetrySourceSetup />
          </div>
        </ConnectTask>
      </RecordroomShellWithPalette>
    );
  }
  const lifecycle = read.lifecycleFor(entry);
  if (!isConnectableEntry(entry, lifecycle, read.catalogTransientlyUnavailable)) {
    // Design "Page 1": a service the person already has never says "can't be added";
    // when a second account is not possible, its own page opens instead.
    const accounts = await existingSourcesForConnector(entry.connectorKey);
    const first = accounts[0];
    if (first) redirect(existingSourceHref(entry.connectorKey, first.connectionId));
    const hostBlock = lifecycle ? connectorInstallRowModel(entry, lifecycle).hostBlockReason : null;
    return (
      <RecordroomShellWithPalette>
        <CannotBeAddedHere connectorKey={entry.connectorKey} icon={entry.icon} instead={hostBlock ? undefined : cannotAddWhy(entry.displayName, null).instead} name={entry.displayName} reason={hostBlock} />
      </RecordroomShellWithPalette>
    );
  }
  if (signInBlocked(entry, sourceSetupCardModel(entry, lifecycle, read.catalogTransientlyUnavailable).packageNeedsInstall)) {
    const owned = await existingSourcesForConnector(entry.connectorKey);
    if (owned[0]) redirect(existingSourceHref(entry.connectorKey, owned[0].connectionId));
    const why = cannotAddWhy(entry.displayName, entry.readiness?.reason ?? null);
    return (
      <RecordroomShellWithPalette>
        <CannotBeAddedHere connectorKey={entry.connectorKey} icon={entry.icon} instead={why.instead} name={entry.displayName} reason={why.reason} />
      </RecordroomShellWithPalette>
    );
  }
  const card = sourceSetupCardModel(entry, lifecycle, read.catalogTransientlyUnavailable);
  if (card.packageAvailabilityUnknown) {
    return (
      <RecordroomShellWithPalette>
        <ConnectTask connectorKey={entry.connectorKey} icon={entry.icon} name={entry.displayName}>
          <AddSourceLoadFailed href={addSourceHref(entry.connectorKey)} message={notFreshCopy(null)} />
        </ConnectTask>
      </RecordroomShellWithPalette>
    );
  }
  if (card.setupAction && !isProgramService(entry)) {
    redirect(connectPageHref(entry, card.setupAction.href));
  }
  if (card.setupAction) {
    return (
      <RecordroomShellWithPalette>
        <ConnectTask connectorKey={entry.connectorKey} icon={entry.icon} name={entry.displayName}>
          <NewServiceNote name={entry.displayName} tier={entry.publicTier} />
          <ProgramConnect connectorKey={entry.connectorKey} name={entry.displayName} />
        </ConnectTask>
      </RecordroomShellWithPalette>
    );
  }
  const rowModel = lifecycle ? connectorInstallRowModel(entry, lifecycle) : null;
  const install =
    rowModel?.action?.kind === "install" ? { connectorId: rowModel.connectorId, digest: rowModel.action.digest } : null;
  return (
    <RecordroomShellWithPalette>
      <ConnectTask connectorKey={entry.connectorKey} icon={entry.icon} name={entry.displayName}>
        <GettingReady connectorKey={entry.connectorKey} install={install} name={entry.displayName} />
      </ConnectTask>
    </RecordroomShellWithPalette>
  );
}
