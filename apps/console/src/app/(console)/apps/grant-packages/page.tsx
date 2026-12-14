// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Operator visibility surface for hosted-MCP grant packages.
 *
 * Lists every grant package the deployment has issued (`_ref/grant-packages`).
 * Each row is a Link into `/apps/packages/[packageId]` where
 * the operator can see the child cascade and revoke the package.
 *
 * Spec: openspec/changes/add-grant-package-operator-visibility/
 *       specs/reference-implementation-architecture/spec.md
 */

import { countWords, formatCount } from "@pdpp/display/plain-words";
import { readPersonLanguage } from "../../history/server-day.ts";
import { Caption, IcTimestamp } from "@pdpp/brand-react";
import { EmptyState } from "@pdpp/operator-ui/components/empty-state";
import { DataList, Section, StatusBadge } from "@pdpp/operator-ui/components/primitives";
import { ListPage } from "../../components/page-kinds.tsx";
import { DeveloperModeGate } from "../developer-mode-gate.tsx";
import { readIsInvitedPerson } from "../../settings/admin-page-guard.ts";
import { GRANT_LIFECYCLE_VOCABULARY } from "@pdpp/operator-ui/components/status-vocabularies";
import type { Metadata } from "next";
import Link from "next/link";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ServerUnreachable } from "../../components/server-unreachable.tsx";
import { ReferenceServerUnreachableError } from "../../lib/owner-token.ts";
import { type GrantPackageSummary, type ListResponse, listGrantPackages } from "../../lib/ref-client.ts";
import { technicalClientCaption } from "../client-caption.ts";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Grant packages",
};

export default async function GrantPackagesIndex() {
  const isAdmin = !(await readIsInvitedPerson("/apps/grant-packages"));
  let result: ListResponse<GrantPackageSummary>;
  try {
    result = await listGrantPackages();
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      return (
        <RecordroomShellWithPalette>
          <DeveloperModeGate isAdmin={isAdmin} title="Grant packages">
            <ListPage title="Grant packages">
              <ServerUnreachable />
            </ListPage>
          </DeveloperModeGate>
        </RecordroomShellWithPalette>
      );
    }
    throw err;
  }

  const items = result.data;
  const language = await readPersonLanguage();
  return (
    <RecordroomShellWithPalette>
      <DeveloperModeGate isAdmin={isAdmin} title="Grant packages">
        <ListPage title="Grant packages">
          <Section title={`Packages (${formatCount(items.length, language)})`}>
            {items.length === 0 ? (
              <EmptyState
                hint="Grant packages appear here after a hosted-MCP OAuth flow approves more than one source in a single ceremony, or after a single-source MCP package ceremony."
                title="No grant packages yet"
              />
            ) : (
              <DataList>
                {items.map((pkg) => (
                  <li key={pkg.package_id}>
                    <PackageRow language={language} pkg={pkg} />
                  </li>
                ))}
              </DataList>
            )}
          </Section>
        </ListPage>
      </DeveloperModeGate>
    </RecordroomShellWithPalette>
  );
}

function PackageRow({ language, pkg }: { language: string; pkg: GrantPackageSummary }) {
  const href = `/apps/grant-packages/${encodeURIComponent(pkg.package_id)}`;
  const memberLabel = countWords(pkg.member_count, { one: "source", other: "sources" }, language);
  return (
    <Link className="block px-3 py-2.5 hover:bg-muted/40" href={href}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <Caption as="code" className="break-all font-medium font-mono text-foreground">{pkg.package_id}</Caption>
        <div className="flex items-center gap-2">
          <StatusBadge status={pkg.status} vocabulary={GRANT_LIFECYCLE_VOCABULARY} />
          <Caption className="text-muted-foreground">
            <IcTimestamp value={pkg.created_at} />
          </Caption>
        </div>
      </div>
      <Caption as="div" className="mt-1 text-muted-foreground">
        {memberLabel}
        {" · "}
        {technicalClientCaption(pkg.client_id) ?? "client —"}
        {" · subject "}
        {pkg.subject_id}
      </Caption>
    </Link>
  );
}
