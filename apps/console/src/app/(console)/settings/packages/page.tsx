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
import { PackageTable } from "./package-table.tsx";
import { buildPackageRows, packagesCopy } from "./package-rows-model.ts";
import { settingsTrail } from "../settings-trail.ts"

export const metadata: Metadata = { title: packagesCopy.heading };
export const dynamic = "force-dynamic";

export default async function DataSourcePackagesPage() {
  let rows: ReturnType<typeof buildPackageRows> = [];
  let error: string | null = null;
  let existingAccountsUnavailable = false;
  try {
    const read = await readAddSourceCatalog();
    existingAccountsUnavailable = read.existingAccountsUnavailable;
    if (!existingAccountsUnavailable) rows = buildPackageRows(read);
  }
  catch (cause) { unstable_rethrow(cause); error = cause instanceof Error ? cause.message : String(cause); }
  return (
    <RecordroomShellWithPalette>
      <ListPage intro="Each service has its own small piece of DataConnect. An update here applies to every account of that service." title={packagesCopy.heading} trail={settingsTrail(packagesCopy.heading)}>
        {existingAccountsUnavailable ? <p role="alert"><StateMark tone="attention">Could not check which accounts use these services. Reload this page to try again.</StateMark></p> : null}
        {error ? <div className="rr-g-stack" role="status"><p>Data source updates could not be loaded.</p><Link className={buttonClass()} href="/settings/packages">Try again</Link><SupportCopy details={error} /></div> : existingAccountsUnavailable ? null : <PackageTable rows={rows} />}
      </ListPage>
    </RecordroomShellWithPalette>
  );
}
