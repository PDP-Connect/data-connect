// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readServerData } from "../../lib/server-read.ts";
import { Row } from "../../components/row.tsx";
import { findCatalogEntry, readAddSourceCatalog } from "../add/add-source-catalog-read.ts";
import { addSourceHref, isConnectableEntry } from "../add/add-source-list-model.ts";
import { UPDATES_READ_DEADLINE_MS, withinDeadline } from "../connector-updates-read.ts";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";

/** Use the same availability decision as an Added row, without delaying the source's own actions. */
export async function AddAnotherAccount({
  connectorKey,
  deadlineMs = UPDATES_READ_DEADLINE_MS,
}: {
  connectorKey: string;
  deadlineMs?: number;
}) {
  const read = await readServerData(withinDeadline(readAddSourceCatalog({ withAccounts: false, preferKept: true }), deadlineMs));
  if (!read.available) return <Row name="Add another account" second={<span role="alert">Could not check whether another account can be added.</span>} action={<TryAgain />} />;
  const catalog = read.data;
  if (!catalog) {
    return null;
  }
  const entry = findCatalogEntry(catalog, connectorKey);
  const lifecycle = entry ? catalog.lifecycleFor(entry) : null;
  // A kept list may be out of date, so it cannot say that a source that is not installed can be added. An installed
  // source adds an account with the package it already has: nothing is downloaded, so the kept list is enough.
  if (catalog.catalogNotFresh && !lifecycle?.installed) {
    return <Row name="Add another account" second={<span role="status">Could not confirm whether another account can be added.</span>} action={<TryAgain />} />;
  }
  if (!(entry && isConnectableEntry(entry, lifecycle, catalog.catalogTransientlyUnavailable))) {
    return null;
  }
  return (
    <Row href={addSourceHref(entry.connectorKey)} label="add-account" name={`Add another ${entry.displayName} account`} second="This one stays as it is." />
  );
}
