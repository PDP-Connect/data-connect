// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Row, RowGroup } from "../../components/row.tsx";
import { personDate, type PersonZone } from "../../history/day-cut.ts";
import { autoUpdateFor, type ConnectorAutoUpdateView } from "../../lib/connector-auto-update-contract.ts";
import { mayBeCauseDetails, rolledBackDetails, skippedUpdateRow, updatedOn } from "../../lib/connector-auto-update-words.ts";
import { getConnectorAutoUpdate, listConnectorInstallStatus } from "../../lib/connector-install-client.ts";
import type { ConnectorInstallStatus } from "../../lib/connector-install-contract.ts";
import { connectorLookupKey } from "../../lib/connector-install-presentation.ts";

export interface PackageDetails {
  /** One sentence at most: the update stopped the sync and was rolled back, or may be the cause of a failed sync. */
  readonly sentence: string | null;
  /** "Updated <date>"; absent when this computer never replaced the installed version. */
  readonly updatedLine: string | null;
  readonly version: string | null;
}

/** What "Technical details" says about the connector's installed version. Nothing about an update that went well beyond its date. */
export function buildPackageDetails(input: {
  readonly autoUpdate: ConnectorAutoUpdateView | null;
  readonly connectorId: string;
  readonly formatDate: (iso: string) => string;
  readonly installed: readonly ConnectorInstallStatus[];
  readonly sourceName: string;
}): PackageDetails {
  const identity = connectorLookupKey(input.connectorId);
  const installed = input.installed.find((entry) => connectorLookupKey(entry.connector_id) === identity) ?? null;
  const auto = autoUpdateFor(input.autoUpdate, input.connectorId, installed?.connector_id);
  // The skipped release is the one that was rolled back; the sentence stays while the marker does.
  // On a shared server only the person whose own sync stopped is told so: the sentence would otherwise tell everyone
  // else that someone's sync failed.
  const warningDate = (at: string | null) => at === null ? null : input.formatDate(at);
  const skipped = auto?.skipped;
  const sentence = skipped?.affectsYou
    ? skipped.cause === "two_tries"
      ? skippedUpdateRow(warningDate(skipped.at), skipped.cause)
      : rolledBackDetails(input.sourceName, warningDate(skipped.at))
    : auto?.mayBeCause?.affectsYou
      ? mayBeCauseDetails(input.sourceName, warningDate(auto.mayBeCause.at))
      : null;
  return {
    sentence,
    updatedLine: auto?.updatedAt ? updatedOn(input.formatDate(auto.updatedAt)) : null,
    version: installed?.version ?? null,
  };
}

export function PackageDetailsRows({ details }: { details: PackageDetails }) {
  if (!details.version && !details.sentence) return null;
  return (
    <RowGroup label="Version">
      {details.version ? <Row name="Installed version" second={[details.version, details.updatedLine].filter(Boolean).join(" · ")} /> : null}
      {details.sentence ? <p data-testid="package-update-details">{details.sentence}</p> : null}
    </RowGroup>
  );
}

/** Reads the installed version and update facts. A server that cannot answer leaves this section out. */
export async function SourcePackageDetails({ connectorId, language, sourceName, zone }: { connectorId: string; language: string; sourceName: string; zone: PersonZone }) {
  const [installed, autoUpdate] = await Promise.all([
    listConnectorInstallStatus().catch(() => []),
    getConnectorAutoUpdate().catch(() => null),
  ]);
  return (
    <PackageDetailsRows
      details={buildPackageDetails({
        autoUpdate,
        connectorId,
        formatDate: (iso) => personDate(iso, zone, language),
        installed,
        sourceName,
      })}
    />
  );
}
