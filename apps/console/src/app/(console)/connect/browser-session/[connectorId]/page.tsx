// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Browser-session connect/repair page.
 *
 * Entry point for browser-bound connector setup and re-authentication.
 *
 * SETUP (no ?connection_id): supported browser-collector connectors show a new
 * account form with an optional source label and a clear link back to Sources
 * for owners who need to reconnect an existing source. Unsupported
 * browser-bound connectors still fail closed on this route.
 *
 * REPAIR (?connection_id=<existing>): skips shell creation and starts a new run
 * against the existing connection (Plaid update-mode equivalent). The
 * connection_id, history, schedule, and records are unchanged.
 *
 * The page is deliberately minimal — setup mode presents a clear new-account
 * vs reconnect choice, and repair mode keeps the single primary CTA. The
 * browser interaction itself happens in the run stream page
 * (apps/console/src/app/(console)/syncs/[runId]/stream/).
 *
 * Design reference: docs/research/slvp-ideal-browser-device-connector-setup-2026-06-14.md §3B/3C
 */

import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { formatConnectorKeyForDisplay } from "@pdpp/display";
import { BROWSER_SESSION_CONNECTION_PARAM } from "../browser-session-query.ts";
import { notFound } from "next/navigation";
import { SignInConnectBody } from "../../../sources/add/connect-bodies.tsx";
import { browserSetupBlock } from "../../../sources/add/connect-copy.ts";
import { CannotBeAddedHere } from "../../../sources/add/connect-parts.tsx";
import { loadServiceContext } from "../../../sources/add/service-context.ts";
import { loadBrowserConnectSupport } from "../../../lib/load-browser-connect-support.ts";
import { readServerData, optionalServerData } from "../../../lib/server-read.ts";
import { getStaticSecretSetupIfAny } from "../../../lib/ref-client.ts";
import { browserSignInCapture } from "../../../lib/source-setup-form-contract.ts";

export const dynamic = "force-dynamic";

interface PageParams {
  connectorId: string;
}

interface PageSearchParams {
  /** Repair mode: existing connection_id to re-authenticate (Plaid update-mode). */
  connectionId?: string;
  /** Error from a prior start attempt. */
  error?: string;
}

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function BrowserSessionConnectPage({
  params,
  searchParams,
}: {
  params: Promise<PageParams>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { connectorId: rawConnectorId } = await params;
  const connectorId = decodeURIComponent(rawConnectorId);

  const browserConnect = await loadBrowserConnectSupport(connectorId);
  if (browserConnect.blockedReason === "catalog_loading") {
    const name = formatConnectorKeyForDisplay(connectorId);
    return (
      <RecordroomShellWithPalette>
        <CannotBeAddedHere block={browserSetupBlock(name, browserConnect.blockedReason)} connectorKey={connectorId} name={name} />
      </RecordroomShellWithPalette>
    );
  }
  // Only browser-bound connectors belong here once their setup type is known.
  if (!browserConnect.browserBound) {
    notFound();
  }

  const resolvedSearchParams = await searchParams;
  const pageParams: PageSearchParams = {
    connectionId: firstValue(resolvedSearchParams[BROWSER_SESSION_CONNECTION_PARAM]) ?? firstValue(resolvedSearchParams.connectionId),
    error: firstValue(resolvedSearchParams.error),
  };
  const context = await loadServiceContext(connectorId);

  const captureRead = await readServerData(optionalServerData(getStaticSecretSetupIfAny(connectorId)));
  const captureUnavailable = !captureRead.available;
  const storedCredentialSetup = captureRead.available ? captureRead.data : null;
  const capture = browserSignInCapture(storedCredentialSetup);
  const fields = (capture?.fields ?? []).map((field) => ({
    autocomplete: field.autocomplete,
    defaultValue: field.secret ? undefined : firstValue(resolvedSearchParams[`field_${field.name}`]),
    label: field.label,
    name: field.name,
    placeholder: field.placeholder,
    required: field.required,
    secret: field.secret,
    type: field.type,
  }));
  return (
    <RecordroomShellWithPalette>
      <SignInConnectBody
        blockedReason={browserConnect.blockedReason}
        canConnect={browserConnect.canAddAccount}
        captureUnavailable={captureUnavailable}
        capture={capture ? {
          checkboxName: capture.checkboxName,
          extra: storedCredentialSetup?.credential_capture?.sign_in === false ? {
            description: storedCredentialSetup.file_upload?.description ?? storedCredentialSetup.credential_capture.description,
            importHref: storedCredentialSetup.file_upload ? `/connect/static-secret/${encodeURIComponent(connectorId)}${pageParams.connectionId ? `?connection_id=${encodeURIComponent(pageParams.connectionId)}` : ""}` : undefined,
            label: storedCredentialSetup.credential_capture.label,
          } : undefined,
          fields,
          required: capture.required,
        } : null}
        error={pageParams.error}
        repairConnectionId={pageParams.connectionId}
        service={{ accounts: context.accounts, connectorKey: connectorId, definition: context.definition, icon: context.icon, offAtFirst: context.offAtFirst, name: context.displayName, tier: context.tier }}
      />
    </RecordroomShellWithPalette>
  );
}
