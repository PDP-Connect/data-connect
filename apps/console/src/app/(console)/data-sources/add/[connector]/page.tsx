// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import { redirect } from "next/navigation";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ReferenceServerUnreachableError } from "../../../lib/owner-token.ts";
import { isDeterministicSourcesReadError } from "../../../sources/read-error-classification.ts";
import { findCatalogEntry, readAddSourceCatalog } from "../../../sources/add/add-source-catalog-read.ts";
import { AddSourceTask } from "../../../sources/add/add-source-header.tsx";
import { AddSourceLoadFailed } from "../../../sources/add/add-source-list.tsx";
import { addSourceOffer, setupGroup } from "../../../sources/add/add-source-list-model.ts";
import { DEVICE_SOURCES_SWITCH } from "../../../lib/early-feature-flags.ts";
import { readEarlyFeatures } from "../../../lib/ref-client.ts";
import { addSourceBlockCopy } from "../../../sources/add/connect-copy.ts";
import { CannotBeAddedHere, ConnectTask, NewServiceNote } from "../../../sources/add/connect-parts.tsx";
import { GettingReady } from "../../../sources/add/getting-ready.tsx";
import { ProgramConnect } from "../../../sources/add/program-connect.tsx";
import { FolderExportHelp } from "../../../sources/add/folder-export-help.tsx";
import { DevelopmentSetup, OpenDevelopmentSetup } from "../../../sources/add/development-setup.tsx";
import { connectPageHref, isProgramService } from "../../../sources/add/service-setup-href.ts";

export const dynamic = "force-dynamic";

/**
 * "Connect <Name>" (design "Page 2"). A row on the list opens this page. If the
 * service is not on this computer yet, the Add button starts installation.
 * Once the service is ready, its setup form opens.
 */
export default async function ConnectServicePage({ params }: { params: Promise<{ connector: string }> }) {
  const { connector: rawKey } = await params;
  let connectorKey: string;
  let read: Awaited<ReturnType<typeof readAddSourceCatalog>>;
  try {
    connectorKey = decodeURIComponent(rawKey);
    read = await readAddSourceCatalog({ checkKeyStorage: true, connectorKey, withAccounts: false });
  } catch (err) {
    if (err instanceof URIError) {
      return <RecordroomShellWithPalette><CannotBeAddedHere block={addSourceBlockCopy("this data source", "unsupported")} name="this data source" /></RecordroomShellWithPalette>;
    }
    if (err instanceof ReferenceServerUnreachableError || isDeterministicSourcesReadError(err)) {
      return (
        <RecordroomShellWithPalette>
          <AddSourceTask><AddSourceLoadFailed /></AddSourceTask>
        </RecordroomShellWithPalette>
      );
    }
    throw err;
  }
  const entry = findCatalogEntry(read, connectorKey);
  if (!entry) {
    const block = addSourceBlockCopy(connectorKey, read.catalogTransientlyUnavailable ? "unchecked" : "unsupported");
    return <RecordroomShellWithPalette><CannotBeAddedHere block={block} name={connectorKey} /></RecordroomShellWithPalette>;
  }
  const service = { connectorKey: entry.connectorKey, definition: entry.definition, icon: entry.icon, name: entry.displayName };
  if (setupGroup(entry) === "computer") {
    const flags = await readEarlyFeatures();
    if (!flags?.deviceSources) {
      return (
        <RecordroomShellWithPalette>
          <ConnectTask {...service}>
            {flags ? (
              <p>To add this data source, turn on “{DEVICE_SOURCES_SWITCH.label}” in <Link className="text-primary underline" href={`/settings#${DEVICE_SOURCES_SWITCH.id}`}>Early features</Link>.</p>
            ) : <AddSourceLoadFailed />}
          </ConnectTask>
        </RecordroomShellWithPalette>
      );
    }
  }
  const { card, block } = addSourceOffer(entry, read.lifecycleFor(entry), read.catalogTransientlyUnavailable, read.keyStorage);
  const development = entry.publicTier === "development";
  let body;
  if (block) {
    body = <CannotBeAddedHere {...service} block={block} />;
  } else if (card.state === "ready" && !isProgramService(entry)) {
    const href = connectPageHref(entry, card.setupAction.href);
    if (!development) redirect(href);
    body = <ConnectTask {...service}><OpenDevelopmentSetup href={href} /></ConnectTask>;
  } else if (card.state === "ready") {
    body = (
      <ConnectTask {...service}>
        <NewServiceNote name={entry.displayName} tier={entry.publicTier} />
        <FolderExportHelp help={entry.folderExportHelp} />
        <ProgramConnect connectorKey={entry.connectorKey} name={entry.displayName} />
      </ConnectTask>
    );
  } else {
    const install = card.state === "needs_install" ? card.install : null;
    body = <ConnectTask {...service}><GettingReady key={entry.connectorKey} connectorKey={entry.connectorKey} install={install} name={entry.displayName} /></ConnectTask>;
  }
  const refusal = development ? <CannotBeAddedHere {...service} block={addSourceBlockCopy(entry.displayName, "testing")} /> : null;
  return (
    <RecordroomShellWithPalette>
      {development ? <DevelopmentSetup refusal={refusal}>{body}</DevelopmentSetup> : body}
    </RecordroomShellWithPalette>
  );
}
