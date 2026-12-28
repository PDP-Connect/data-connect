// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { redirect } from "next/navigation";
import { formatConnectorKeyForDisplay } from "@pdpp/display";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { buildOwnerConnectorCatalog } from "../../../lib/connection-catalog.ts";
import { findManifestForConnectorId } from "../../../sources/lib/relationships.ts";
import { rethrowControlFlow } from "../../../lib/control-flow.ts";
import { claimProviderAuthorization } from "../../../lib/ref-client.ts";
import { listConnectorManifests, listOwnerConnectorTemplates } from "../../../lib/rs-client.ts";
import { copiedStreams, loadServiceContext } from "../../../sources/add/service-context.ts";
import { CannotBeAddedHere } from "../../../sources/add/connect-parts.tsx";
import { addSourceBlockCopy } from "../../../sources/add/connect-copy.ts";
import { finishHeldSignIn } from "./finish-held-sign-in.ts";
import { providerAuthBlockKind, supportsProviderAuth } from "./provider-auth-support.ts";
import { ClaimFromApp } from "./claim/claim-from-app.tsx";
import { providerAuthPath } from "./claim/claim-link.ts";
import { RefreshOnReturn } from "./return-refresh.tsx";

import { flowPreview, flowPreviewState } from "../../flow-preview.ts";
import { ProviderAuthBody } from "./provider-auth-body.tsx";

export const dynamic = "force-dynamic";

interface PageParams {
  connectorId: string;
}

interface PageSearchParams {
  error?: string;
  /** A removed source comes back with its own settings: what a new one would copy says nothing about it. */
  returning?: string;
  _preview?: string;
  _state?: string;
}

export default async function ProviderAuthPage({
  params,
  searchParams,
}: {
  params: Promise<PageParams>;
  searchParams: Promise<PageSearchParams>;
}) {
  const previewQuery = await searchParams;
  const preview = flowPreviewState("provider", previewQuery);
  if (preview) return <RecordroomShellWithPalette><ProviderAuthBody connectorId={flowPreview.connector.connectorId} displayName={flowPreview.connector.displayName} error={preview === "could-not-start" ? flowPreview.startError : undefined} accounts={preview === "already-have-one" ? flowPreview.accounts : []} /></RecordroomShellWithPalette>;
  const [{ connectorId }, query, manifests, templates] = await Promise.all([
    params,
    searchParams,
    listConnectorManifests(),
    listOwnerConnectorTemplates(),
  ]);
  const catalog = buildOwnerConnectorCatalog(manifests, templates);
  // "Sync again" sends every provider sign-in here, so this page says why one cannot be used.
  if (!supportsProviderAuth(catalog, connectorId)) {
    const entry = catalog.find((candidate) => candidate.connectorKey === connectorId);
    const name = entry?.displayName ?? formatConnectorKeyForDisplay(connectorId);
    return (
      <RecordroomShellWithPalette>
        <CannotBeAddedHere block={addSourceBlockCopy(name, providerAuthBlockKind(entry))} connectorKey={connectorId} name={name} />
      </RecordroomShellWithPalette>
    );
  }
  // The provider's return may have reached the server through the system browser: claim it for this session.
  const held = await finishHeldSignIn(connectorId, { claim: claimProviderAuthorization, rethrowControlFlow });
  if (held.kind === "connected") {
    redirect("/sources");
  }
  if (held.kind === "failed") {
    // The sign-in is used up: keep the reason in the address, so coming back to this window still shows it.
    redirect(providerAuthPath(connectorId, { error: held.message, returning: Boolean(query.returning) }));
  }
  const context = await loadServiceContext(connectorId);
  const displayName = context.displayName;
  const connectorIcon = findManifestForConnectorId(manifests, connectorId)?.icon;
  return (
    <RecordroomShellWithPalette>
      <RefreshOnReturn />
      <ClaimFromApp connectorId={connectorId} />
      <ProviderAuthBody connectorId={connectorId} connectorIcon={connectorIcon} displayName={displayName} error={held.kind === "waiting" ? held.message : query.error} accounts={context.accounts} definition={context.definition} {...(query.returning ? { returning: true } : { kinds: copiedStreams(findManifestForConnectorId(manifests, connectorId)), offAtFirst: context.offAtFirst })} tier={context.tier} />
    </RecordroomShellWithPalette>
  );
}
