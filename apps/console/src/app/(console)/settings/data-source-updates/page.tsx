// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { buttonClass } from "../../components/button.tsx";
import { ListPage } from "../../components/page-kinds.tsx";
import { notFound, unstable_rethrow } from "next/navigation";
import { StateMark } from "../../components/state-mark.tsx";
import { SupportCopy } from "../../components/support-copy.tsx";
import type { Metadata } from "next";
import Link from "next/link";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { readAddSourceCatalog } from "../../sources/add/add-source-catalog-read.ts";
import { PackageTable } from "../packages/package-table.tsx";
import { buildPackageRows, packagesCopy } from "../packages/package-rows-model.ts";
import { loadOwnerSessionInventory } from "../owner-sessions-data.ts";
import { settingsTrail } from "../settings-trail.ts"

export const metadata: Metadata = { title: packagesCopy.heading };
export const dynamic = "force-dynamic";

export default async function DataSourcePackagesPage() {
  // Updates apply to the whole install, so only an admin has this page.
  if (!(await loadOwnerSessionInventory()).isAdmin) notFound();
  let rows: ReturnType<typeof buildPackageRows> = [];
  let error: string | null = null;
  let catalogNotice: string | null = null;
  try {
    const read = await readAddSourceCatalog();
    rows = buildPackageRows(read);
    if (read.catalogUnavailableReason === "transient_busy") catalogNotice = packagesCopy.catalogBusy;
    else if (read.catalogNotFresh || read.catalogUnavailableReason === "registry_unreachable") catalogNotice = packagesCopy.catalogUnavailable;
    else if (read.packageInventoryIncomplete) catalogNotice = packagesCopy.readFailed;
  }
  catch (cause) { unstable_rethrow(cause); error = cause instanceof Error ? cause.message : String(cause); }
  return (
    <RecordroomShellWithPalette>
      <ListPage intro="An update applies to every account of that service." title={packagesCopy.heading} trail={settingsTrail(packagesCopy.heading)}>
        {catalogNotice || error ? (
          <div className="rr-g-stack" role="status">
            <p><StateMark tone="attention">{catalogNotice ?? packagesCopy.readFailed}</StateMark></p>
            <Link className={buttonClass()} href="/server-checks">{packagesCopy.serverChecks}</Link>
            {error ? <SupportCopy kind="load_failed" /> : null}
          </div>
        ) : null}
        {!error && (rows.length > 0 || !catalogNotice) ? <PackageTable rows={rows} /> : null}
      </ListPage>
    </RecordroomShellWithPalette>
  );
}
