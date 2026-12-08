// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readServerData } from "../../lib/server-read.ts";
import { Row } from "../../components/row.tsx";
import { findCatalogEntry, readAddSourceCatalog } from "../add/add-source-catalog-read.ts";
import { addSourceHref, isConnectableEntry } from "../add/add-source-list-model.ts";
import { UPDATES_READ_DEADLINE_MS, withinDeadline } from "../connector-updates-read.ts";

/** Use the same availability decision as an Added row, without delaying the source's own actions. */
export async function AddAnotherAccount({
  connectorKey,
  deadlineMs = UPDATES_READ_DEADLINE_MS,
}: {
  connectorKey: string;
  deadlineMs?: number;
}) {
  const read = await readServerData(withinDeadline(readAddSourceCatalog({ withAccounts: false, preferKept: true }), deadlineMs));
  if (!read.available) return <p role="alert">Could not check whether another account can be added. Reload this page to try again.</p>;
  const catalog = read.data;
  if (!catalog) {
    return null;
  }
  // A kept list may be out of date, so it cannot say whether another account can be added.
  if (catalog.catalogNotFresh) {
    return <p role="status">Could not confirm whether another account can be added. Reload this page to try again.</p>;
  }
  const entry = findCatalogEntry(catalog, connectorKey);
  if (!(entry && isConnectableEntry(entry, catalog.lifecycleFor(entry), catalog.catalogTransientlyUnavailable))) {
    return null;
  }
  return (
    <Row href={addSourceHref(entry.connectorKey)} label="add-account" name={`Add another ${entry.displayName} account`} second="This one stays as it is." />
  );
}
