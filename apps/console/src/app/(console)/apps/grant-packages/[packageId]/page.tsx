// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Operator detail surface for a single hosted-MCP grant package.
 *
 * Renders the package metadata, the full child-grant table (active and
 * revoked rows both shown so the operator can see the cascade after
 * revocation), and a server-action revoke form. Revocation is a
 * confirmed POST through `revokePackageAction`; the page itself never
 * calls `_ref/grant-packages/:id/revoke` directly. No secret material
 * is rendered.
 *
 * Spec: openspec/changes/add-grant-package-operator-visibility/
 *       specs/reference-implementation-architecture/spec.md
 */

import { navTrail } from "../../../components/navigation-trail.ts";
import { IcTimestamp } from "@pdpp/brand-react";
import { approvalAppName, formatRelative } from "@pdpp/display";
import { DataList, Section, StatusBadge } from "@pdpp/operator-ui/components/primitives";
import { ThingPage } from "../../../components/page-kinds.tsx";
import { GRANT_LIFECYCLE_VOCABULARY } from "@pdpp/operator-ui/components/status-vocabularies";
import type { Metadata } from "next";
import Link from "next/link";
import { readServerData, optionalServerData } from "../../../lib/server-read.ts";
import { notFound } from "next/navigation";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ConnectorMark } from "@/app/(console)/components/connector-mark.tsx";
import { ServerUnreachable } from "../../../components/server-unreachable.tsx";
import { ReferenceServerUnreachableError } from "../../../lib/owner-token.ts";
import {
  type CumulativeClientAccess,
  type GrantPackageChild,
  listGrants,
  getCumulativeClientAccess,
  getGrantPackage,
} from "../../../lib/ref-client.ts";
import { loadGrantConnectorManifests } from "../../load-grant-connector-manifests.ts";
import { ConnectorDetailsNotice } from "../../connector-details-notice.tsx";
import { StateMark } from "../../../components/state-mark.tsx";
import { lastReadSnapshot } from "../last-read.ts";
import { technicalClientCaption } from "../../client-caption.ts";
import { activePackageAccesses, appSourceNamer, UNKNOWN_APP_NAME } from "../../app-access.ts";
import { loadSourceNames } from "../../load-source-names.ts";
import { RemovePackageAccess, TechnicalRemovePackage } from "../../remove-access-confirmation.tsx";
import { revokePackageAction } from "../../packages/[packageId]/revoke-action.ts";


export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "App access",
};

interface DetailParams {
  revoke_error?: string;
  revoked?: string;
}

/** The summaries of exactly these grants: one lookup by grant id each, so no other grant of the client can stand in. */
async function listPackageGrantSummaries(clientId: string, grantIds: ReadonlySet<string>) {
  const pages = await Promise.all([...grantIds].map((grantId) => listGrants({ client_id: clientId, grant_id: grantId, limit: 1 })));
  return { data: pages.flatMap((page) => page.data).filter((grant) => grantIds.has(grant.grant_id)) };
}

export default async function GrantPackageDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ packageId: string }>;
  searchParams: Promise<DetailParams>;
}) {
  const { packageId } = await params;
  const sp = await searchParams;

  let pkg: Awaited<ReturnType<typeof getGrantPackage>>;
  const { manifests: connectorManifests, unavailable: connectorDetailsUnavailable } = await loadGrantConnectorManifests();
  const connectorIcons = Object.fromEntries(
    connectorManifests.flatMap((manifest) => [
      [manifest.connector_id, manifest.icon] as const,
      ...(manifest.connector_key ? ([[manifest.connector_key, manifest.icon]] as const) : []),
    ])
  );
  try {
    pkg = await getGrantPackage(packageId);
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      return (
        <RecordroomShellWithPalette>
          <ThingPage title="Apps">
          <ServerUnreachable />
          </ThingPage>
        </RecordroomShellWithPalette>
      );
    }
    throw err;
  }

  if (!pkg) {
    notFound();
  }

  // The app name and the last read come from a second lookup. A package that loaded can be removed whether or not that
  // lookup answers, so any failure of it leaves those two values marked unavailable and the page still renders.
  // It asks for the package's own grants by id, so the answer does not depend on where they sit in the client's list.
  const childIds = new Set(pkg.children.map((child) => child.grant_id));
  const [summariesRead, namesRead] = await Promise.all([
    readServerData(listPackageGrantSummaries(pkg.client_id, childIds), () => true),
    readServerData(optionalServerData(loadSourceNames())),
  ]);
  const summaries = summariesRead.available ? summariesRead.data : null;
  const sourceNames = namesRead.available ? namesRead.data ?? undefined : undefined;
  const appName = approvalAppName(
    summaries?.data.find((grant) => grant.client?.client_name?.trim())?.client?.client_name,
    UNKNOWN_APP_NAME
  );
  const appSourceName = appSourceNamer(connectorManifests);
  const activeChildren = activePackageAccesses(pkg.children);
  const sources = [...new Set(activeChildren.flatMap((child) => appSourceName(child.source, sourceNames) ?? []))];
  const { lastRead, now } = lastReadSnapshot(summaries?.data ?? [], childIds);
  const summariesUnavailable = !summariesRead.available;

  // Reference-experimental cumulative per-client view across the lineage this
  // package belongs to (linked by parent_package_id). Best-effort: a failure
  // here must not break the package detail page.
  const lineageRead = await readServerData(optionalServerData(getCumulativeClientAccess(packageId)));
  const cumulative: CumulativeClientAccess | null = lineageRead.available ? lineageRead.data : null;
  // Only render the lineage section when the package actually participates in a
  // multi-package lineage; a lone package needs no cumulative pivot.
  const hasLineage = cumulative !== null && (cumulative.package_count > 1 || pkg.parent_package_id !== null);

  // Revocability is decided by the PERSISTED status, not the displayed one.
  // `pkg.status` is a derived lifecycle that reads "expired" once the deadline
  // passes, but an expired package has not been revoked: revoking it is still
  // a meaningful, durable act that cascades to child grants, tokens and
  // members, and the revoke route accepts it (it guards on the same persisted
  // field). Gating this form on `status` silently removed the owner's control
  // the moment a grant lapsed. Falls back to `status` when an older reference
  // server does not send `persisted_status`.
  const isRevocable = (pkg.persisted_status ?? pkg.status) === "active";
  const childCount = pkg.children.length;
  const activeChildCount = activeChildren.length;
  const subscriptionsHref = "/webhooks";
  const relative = (value: string | null) => {
    if (!value) return "Not available";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "Not available" : formatRelative(date, now);
  };

  return (
    <RecordroomShellWithPalette>
      <ThingPage title={appName} trail={navTrail("/apps", { label: appName })}>

      {connectorDetailsUnavailable ? <ConnectorDetailsNotice /> : null}

      {summariesUnavailable ? (
        <p role="status">
          <StateMark tone="attention">The app name and last read could not be loaded. You can still remove access.</StateMark>
        </p>
      ) : null}

      {sp.revoke_error ? (
        <p className="rr-g-text-small mb-4 text-destructive">Access could not be removed. Try again.</p>
      ) : null}

      {pkg.status === "revoked" ? (
        <p className="rr-g-text-small mb-4 text-muted-foreground">Access removed.</p>
      ) : null}

      <Section title="What it can read">
        <dl className="rr-g-text-body grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-2">
          <dt className="text-muted-foreground">Data</dt><dd>{sources.length ? sources.join(", ") : "Not available"}</dd>
          <dt className="text-muted-foreground">Since</dt><dd>{relative(pkg.approved_at ?? pkg.created_at)}</dd>
          <dt className="text-muted-foreground">Last read</dt><dd>{summariesUnavailable ? "Could not be loaded" : relative(lastRead)}</dd>
          <dt className="text-muted-foreground">How often</dt><dd>Not shown</dd>
        </dl>
      </Section>

      {isRevocable ? (
        <Section title="Remove access">
          <RemovePackageAccess
            action={revokePackageAction}
            packageId={pkg.package_id}
            sentence={`${appName} will no longer read your data. It keeps what it already read.`}
          />
        </Section>
      ) : null}

      <details className="mt-5 border-t border-border pt-2">
        <summary className="rr-g-text-small min-h-11 cursor-pointer text-muted-foreground">Details</summary>

      <Section title="Identity">
        <dl className="pdpp-caption grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-1 text-muted-foreground">
          <dt>Package id</dt>
          <dd className="break-all font-mono text-foreground">{pkg.package_id}</dd>
          <dt>Status</dt>
          <dd>
            <StatusBadge status={pkg.status} vocabulary={GRANT_LIFECYCLE_VOCABULARY} />
          </dd>
          <dt>Client</dt>
          <dd className="break-all font-mono text-foreground" title={pkg.client_id}>
            {technicalClientCaption(pkg.client_id) ?? pkg.client_id}
          </dd>
          {pkg.parent_package_id ? (
            <>
              <dt>Extends</dt>
              <dd className="break-all font-mono text-foreground">
                <Link
                  className="underline-offset-2 hover:underline"
                  href={`/apps/grant-packages/${encodeURIComponent(pkg.parent_package_id)}`}
                >
                  {pkg.parent_package_id}
                </Link>
              </dd>
            </>
          ) : null}
          <dt title="The owner identity this package's access is granted on behalf of">Subject</dt>
          <dd className="break-all font-mono text-foreground">{pkg.subject_id}</dd>
          <dt>Created</dt>
          <dd>
            <IcTimestamp value={pkg.created_at} />
          </dd>
          {pkg.approved_at ? (
            <>
              <dt>Approved</dt>
              <dd>
                <IcTimestamp value={pkg.approved_at} />
              </dd>
            </>
          ) : null}
          {pkg.revoked_at ? (
            <>
              <dt>Revoked</dt>
              <dd>
                <IcTimestamp value={pkg.revoked_at} />
              </dd>
            </>
          ) : null}
        </dl>
      </Section>

      <Section
        description={activeChildCount === 1 ? "1 active access." : `${activeChildCount} active accesses.`}
        title="Children"
      >
        {childCount === 0 ? (
          <p className="pdpp-caption text-muted-foreground">No child grants on file.</p>
        ) : (
          <DataList>
            {pkg.children.map((child) => (
              <li key={child.grant_id}>
                <ChildRow child={child} connectorIcons={connectorIcons} sourceLabel={appSourceName(child.source, sourceNames) ?? "Data source not available"} />
              </li>
            ))}
          </DataList>
        )}
      </Section>

      {!lineageRead.available ? <p role="alert">Could not load linked package access. Reload this page to try again.</p> : null}
      {hasLineage && cumulative ? (
        <Section
          description={`Reference-experimental. This client holds ${cumulative.active_child_count} active child grant(s) across ${cumulative.package_count} linked package(s). Each child grant remains independently revocable; the link carries no source authority.`}
          title="Cumulative client access"
        >
          <DataList>
            {cumulative.packages.map((member) => (
              <li key={member.package_id}>
                <Link
                  className="block px-3 py-2.5 hover:bg-muted/40"
                  href={`/apps/grant-packages/${encodeURIComponent(member.package_id)}`}
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <code className="pdpp-caption break-all font-medium font-mono text-foreground">
                      {member.package_id}
                      {member.package_id === pkg.package_id ? " (this package)" : ""}
                      {member.package_id === cumulative.root_package_id ? " · root" : ""}
                    </code>
                    <div className="flex items-center gap-2">
                      <StatusBadge status={member.status} vocabulary={GRANT_LIFECYCLE_VOCABULARY} />
                      <span className="pdpp-caption text-muted-foreground">
                        {member.member_count === 1 ? "1 child" : `${member.member_count} children`}
                      </span>
                    </div>
                  </div>
                  {member.parent_package_id ? (
                    <div className="pdpp-caption mt-1 break-all text-muted-foreground">
                      extends {member.parent_package_id}
                    </div>
                  ) : null}
                </Link>
              </li>
            ))}
          </DataList>
        </Section>
      ) : null}

      <Section title="Related">
        <p className="pdpp-caption text-muted-foreground">
          <Link className="underline-offset-2 hover:underline" href={subscriptionsHref}>
            Event subscriptions across this deployment →
          </Link>
        </p>
      </Section>

      {isRevocable ? (
        <Section
          description="Revoking the package dispatches one revoke per active child grant and invalidates the package's MCP refresh token only after every child succeeds. If one child fails, the page reports which child did not revoke and leaves the package active."
          title="Revoke"
        >
          <TechnicalRemovePackage action={revokePackageAction} childCount={childCount} packageId={pkg.package_id} />
        </Section>
      ) : null}
      </details>
      </ThingPage>
    </RecordroomShellWithPalette>
  );
}

function ChildRow({
  child,
  connectorIcons,
  sourceLabel,
}: {
  sourceLabel: string;
  child: GrantPackageChild;
  connectorIcons: Readonly<Record<string, import("@pdpp/brand-react").ConnectorIconLike | null | undefined>>;
}) {
  const grantHref = `/apps/${encodeURIComponent(child.grant_id)}`;
  const memberStatus = child.member_status === child.grant_status ? null : child.member_status;
  const connectorId = child.source?.kind === "connector" ? child.source.connector_id ?? child.source.id : null;
  return (
    <Link className="block px-3 py-2.5 hover:bg-muted/40" href={grantHref}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <code className="pdpp-caption break-all font-medium font-mono text-foreground">{child.grant_id}</code>
        <div className="flex items-center gap-2">
          <StatusBadge status={child.grant_status} vocabulary={GRANT_LIFECYCLE_VOCABULARY} />
          {memberStatus ? (
            <StatusBadge status={`member · ${memberStatus}`} vocabulary={GRANT_LIFECYCLE_VOCABULARY} />
          ) : null}
          <span className="pdpp-caption text-muted-foreground">
            <IcTimestamp value={child.added_at} />
          </span>
        </div>
      </div>
      <div className="pdpp-caption mt-1 text-muted-foreground">
        {connectorId ? (
          <ConnectorMark
            spacing="after"
            {...(child.source?.connector_id ? { connectorId: child.source.connector_id } : { sourceId: connectorId })}
            icon={connectorIcons[connectorId]}
            name={sourceLabel}
          />
        ) : null}
        {sourceLabel}
        {child.revoked_at ? (
          <>
            {" · revoked "}
            <IcTimestamp value={child.revoked_at} />
          </>
        ) : null}
      </div>
    </Link>
  );
}
