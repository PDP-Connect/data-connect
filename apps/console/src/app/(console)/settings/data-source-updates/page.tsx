// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { buttonClass } from "../../components/button.tsx";
import { ListPage } from "../../components/page-kinds.tsx";
import { unstable_rethrow } from "next/navigation";
import { StateMark } from "../../components/state-mark.tsx";
import { SupportCopy } from "../../components/support-copy.tsx";
import type { Metadata } from "next";
import Link from "next/link";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { readAddSourceCatalog } from "../../sources/add/add-source-catalog-read.ts";
import { getConnectorUpdateBatch } from "../../lib/connector-install-client.ts";
import { downloadRefusalCopy } from "../../lib/connector-install-transient.ts";
import { PackageTable } from "../packages/package-table.tsx";
import { buildPackageRows, packagesCopy } from "../packages/package-rows-model.ts";
import { requireAdminConsolePage } from "../admin-page-guard.ts";
import { settingsTrail } from "../settings-trail.ts"
import { personDate, personLanguage } from "../../history/day-cut.ts";
import { readPersonLanguage, readPersonZone } from "../../history/server-day.ts";
import { AutoUpdateSwitch } from "./auto-update-switch.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import { getProductIdentity } from "../../lib/product-identity.ts";

export const metadata: Metadata = { title: packagesCopy.heading };
export const dynamic = "force-dynamic";

export default async function DataSourcePackagesPage() {
  // Updates apply to the whole install, so only an admin has this page.
  await requireAdminConsolePage("/settings/data-source-updates");
  const batchRead = getConnectorUpdateBatch().catch((cause: unknown) => { unstable_rethrow(cause); return undefined; });
  let rows: ReturnType<typeof buildPackageRows> = [];
  let error: string | null = null;
  let catalogNotice: string | null = null;
  let autoUpdateEnabled: boolean | null = null;
  try {
    const read = await readAddSourceCatalog({ withAutoUpdate: true });
    const zone = await readPersonZone().catch((cause: unknown) => { unstable_rethrow(cause); return 0; });
    // A date setting that cannot be read falls back to the defaults; it never hides the packages.
    const language = await readPersonLanguage().catch((cause: unknown) => { unstable_rethrow(cause); return personLanguage(undefined); });
    autoUpdateEnabled = read.autoUpdate?.enabled ?? null;
    rows = buildPackageRows({ ...read, formatDate: (iso) => personDate(iso, zone, language) });
    if (read.catalogUnavailableReason === "transient_busy") catalogNotice = packagesCopy.catalogBusy;
    else if (read.catalogUnavailableReason && read.catalogUnavailableReason !== "registry_unreachable") catalogNotice = downloadRefusalCopy[read.catalogUnavailableReason];
    else if (read.catalogNotFresh?.refusal) catalogNotice = downloadRefusalCopy[read.catalogNotFresh.refusal];
    else if (read.catalogNotFresh || read.catalogUnavailableReason === "registry_unreachable") catalogNotice = packagesCopy.catalogUnavailable;
    else if (read.packageInventoryIncomplete) catalogNotice = packagesCopy.readFailed;
  }
  catch (cause) { unstable_rethrow(cause); error = cause instanceof Error ? cause.message : String(cause); }
  const initialBatch = await batchRead;
  return (
    <RecordroomShellWithPalette>
      <ListPage intro="An update applies to every account of that service." title={packagesCopy.heading} trail={settingsTrail(packagesCopy.heading)}>
        {catalogNotice || error ? (
          <div className="rr-g-stack" role="status">
            <p><StateMark tone="attention">{catalogNotice ?? packagesCopy.readFailed}</StateMark></p>
            <Link className={buttonClass()} href="/settings/troubleshooting">{packagesCopy.troubleshooting}</Link>
            {error ? <SupportCopy kind="load_failed" /> : null}
          </div>
        ) : null}
        <RowGroup><Row external href="https://github.com/PDP-Connect/data-connect/releases" name={`DataConnect ${getProductIdentity().version}`} second="See the latest version" /></RowGroup>
        {autoUpdateEnabled === null ? null : <AutoUpdateSwitch enabled={autoUpdateEnabled} />}
        {initialBatch || (!error && (rows.length > 0 || !catalogNotice))
          ? <PackageTable initialBatch={initialBatch} rows={rows} />
          : null}
      </ListPage>
    </RecordroomShellWithPalette>
  );
}
