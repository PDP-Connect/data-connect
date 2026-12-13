// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { deviceSourcesAvailable } from "../../lib/load-local-collector-support.ts";
import { notFound } from "next/navigation";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ReferenceServerUnreachableError } from "../../lib/owner-token.ts";
import { sourceSetupCardModel } from "../../lib/source-setup-presentation.ts";
import { startAddSourceCatalogReads, type AddSourceCatalogRead } from "../../sources/add/add-source-catalog-read.ts";
import { AddSourceTask } from "../../sources/add/add-source-header.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { isDeterministicSourcesReadError } from "../../sources/read-error-classification.ts";
import { isInvitedPerson } from "../../settings/invited-person.ts";
import { loadOwnerSessionInventory } from "../../settings/owner-sessions-data.ts";
import { type AddSourceListModel, buildAddSourceList, setupGroup } from "../../sources/add/add-source-list-model.ts";
import { AddSourceLoadFailed } from "../../sources/add/add-source-list.tsx";
import { AddSourceStatusBoundary, type AddSourceStatusModel } from "../../sources/add/add-source-status-boundary.tsx";
import { setupErrorCopy } from "../../sources/add/setup-error-copy.ts";

export const dynamic = "force-dynamic";

interface PageParams {
  error?: string;
  catalog_retry?: string;
  source_q?: string;
}

export default async function AddSourcePage({ searchParams }: { searchParams: Promise<PageParams> }) {
  const params = await searchParams;
  const retryToken = typeof params.catalog_retry === "string" ? params.catalog_retry : undefined;
  let model: AddSourceListModel;
  let pendingModel: AddSourceListModel | null;
  let completeModel: Promise<AddSourceStatusModel> | undefined;
  let notFresh: AddSourceCatalogRead["catalogNotFresh"];
  try {
    const inventory = await loadOwnerSessionInventory("/data-sources/add");
    const invited = isInvitedPerson(inventory);
    if (!inventory.enabled && invited) notFound();
    const hideDevicePrograms = invited || !(await deviceSourcesAvailable());
    const reads = startAddSourceCatalogReads({ boundedCatalog: true, checkKeyStorage: true, retryToken });
    // Apply the same switch and member rules to both catalog deliveries.
    const listModel = (read: AddSourceCatalogRead) => buildAddSourceList(hideDevicePrograms
      ? { ...read, catalog: read.catalog.filter((entry) => setupGroup(entry) !== "computer") }
      : read);
    const { read, statusPending } = await reads.initial;
    notFresh = read.catalogNotFresh;
    model = listModel(read);
    pendingModel = statusPending ? awaitingInstallStatus(read, model) : null;
    if (statusPending) {
      completeModel = reads.complete.then((settled): AddSourceStatusModel =>
        settled.kind === "ready" ? { kind: "ready", model: listModel(settled.read) } : settled
      );
      completeModel.catch(() => {});
    }
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError || isDeterministicSourcesReadError(err)) {
      return (
        <RecordroomShellWithPalette>
          <AddSourceTask>
            <AddSourceLoadFailed retryToken={retryToken} />
          </AddSourceTask>
        </RecordroomShellWithPalette>
      );
    }
    throw err;
  }
  const sourceQuery = typeof params.source_q === "string" ? params.source_q.trim() : "";
  const setupError = setupErrorCopy(typeof params.error === "string" ? params.error : undefined);
  return (
    <RecordroomShellWithPalette>
      <AddSourceTask>
        {setupError ? <p role="alert"><StateMark tone="attention">{setupError}</StateMark></p> : null}
        <AddSourceStatusBoundary completeModel={completeModel} model={model} notFresh={notFresh} pendingModel={pendingModel} query={sourceQuery} retryToken={retryToken} />
      </AddSourceTask>
    </RecordroomShellWithPalette>
  );
}

/** Keep catalog rows visible without claiming status failed or adding a retry while it is still in flight. */
function awaitingInstallStatus(read: AddSourceCatalogRead, model: AddSourceListModel): AddSourceListModel {
  const dependent = new Set(read.catalog
    .filter((entry) => entry.deploymentReadiness.state !== "unchecked" && entry.readiness?.reason !== "catalog_loading" &&
      sourceSetupCardModel(entry, read.lifecycleFor(entry), read.catalogTransientlyUnavailable).state === "status_unknown")
    .map((entry) => entry.connectorKey));
  return {
    ...model,
    // Under the existing unknown-state rule these rows already have no package action; known account links are safe.
    rows: model.rows.map((row) => dependent.has(row.connectorKey) ? { ...row, block: null } : row),
  };
}
