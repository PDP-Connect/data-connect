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

import { APP_ACCESS_REMOVAL_FAILED } from "../../app-action-words.ts";
import { navTrail } from "../../../components/navigation-trail.ts";
import { Caption, IcTimestamp } from "@pdpp/brand-react";
import { approvalAppName } from "@pdpp/display";
import { countWords } from "@pdpp/display/plain-words";
import { relativeTime } from "@pdpp/display/relative-time";
import { readPersonDateSettings } from "../../../history/server-day.ts";
import { DataList, Section, StatusBadge } from "@pdpp/operator-ui/components/primitives";
import { ThingPage } from "../../../components/page-kinds.tsx";
import { DeveloperModeGate } from "../../developer-mode-gate.tsx";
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
  listAppAccess,
} from "../../../lib/ref-client.ts";
import { loadGrantConnectorManifests } from "../../load-grant-connector-manifests.ts";
import { ConnectorDetailsNotice } from "../../connector-details-notice.tsx";
import { lastReadSnapshot, readChildGrants } from "../last-read.ts";
import { technicalClientCaption } from "../../client-caption.ts";
import { activePackageAccesses, appSourceNamer, UNKNOWN_APP_NAME } from "../../app-access.ts";
import { loadSourceNames } from "../../load-source-names.ts";
import { endingRetention } from "../../ending-disposition.ts";
import { RemovePackageAccess, TechnicalRemovePackage } from "../../remove-access-confirmation.tsx";
import { revokePackageAction } from "../../packages/[packageId]/revoke-action.ts";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";


export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "App access",
};

interface DetailParams {
  revoke_error?: string;
  revoked?: string;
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
          <DeveloperModeGate title="Apps">
            <ThingPage title="Apps">
              <ServerUnreachable />
            </ThingPage>
          </DeveloperModeGate>
        </RecordroomShellWithPalette>
      );
    }
    throw err;
  }

  if (!pkg) {
    notFound();
  }

  // Read this package's own grants by id. A client's grant list is paged, so
  // looking for them in its first page misses them once the client holds many.
  const childIds = new Set(pkg.children.map((child) => child.grant_id));
  // The reads are capped, and one that fails leaves the page standing: only the name and Last read depend on them.
  const [childGrantRead, namesRead, { language, zone }, accessRead] = await Promise.all([
    readChildGrants([...childIds], (grantId) => listGrants({ grant_id: grantId, limit: 1 })),
    readServerData(optionalServerData(loadSourceNames())),
    readPersonDateSettings(),
    readServerData(optionalServerData(listAppAccess())),
  ]);
  const childGrants = childGrantRead.grants;
  const sourceNames = namesRead.available ? namesRead.data ?? undefined : undefined;
  const appName = approvalAppName(
    childGrants.find((grant) => grant.client?.client_name?.trim())?.client?.client_name,
    UNKNOWN_APP_NAME
  );
  const retention = accessRead.available && accessRead.data
    ? endingRetention(
        appName,
        accessRead.data.data.flatMap((app) => app.sources).filter((source) => source.package_ids.includes(packageId)),
      )
    : ["How long the app may keep data could not be read right now."];
  const appSourceName = appSourceNamer(connectorManifests);
  const activeChildren = activePackageAccesses(pkg.children);
  const sources = [...new Set(activeChildren.flatMap((child) => appSourceName(child.source, sourceNames) ?? []))];
  // A newest time found among only some of the grants is not the newest read, so it is not shown.
  const snapshot = lastReadSnapshot(childGrants, childIds);
  const now = snapshot.now;
  const lastRead = childGrantRead.complete ? snapshot.lastRead : null;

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
  const relative = (value: string | null) => relativeTime(value, { language, zone, now });

  return (
    <RecordroomShellWithPalette>
      <DeveloperModeGate title={appName}>
        <ThingPage title={appName} trail={navTrail("/apps", { label: appName })}>

      {connectorDetailsUnavailable ? <ConnectorDetailsNotice /> : null}

      {sp.revoke_error ? (
        <p className="rr-g-text-small mb-4 text-destructive">{APP_ACCESS_REMOVAL_FAILED}</p>
      ) : null}

      {pkg.status === "revoked" ? (
        <p className="rr-g-text-small mb-4 text-muted-foreground">Access removed.</p>
      ) : null}

      <Section title="What it can read">
        <dl className="rr-g-text-body grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-2">
          <dt className="text-muted-foreground">Data</dt><dd>{sources.length ? sources.join(", ") : "Not available"}</dd>
          <dt className="text-muted-foreground">Since</dt><dd>{relative(pkg.approved_at ?? pkg.created_at)}</dd>
          <dt className="text-muted-foreground">Last read</dt><dd>{childGrantRead.complete ? relative(lastRead) : "Couldn’t be read right now"}</dd>
          <dt className="text-muted-foreground">How often</dt><dd>Not shown</dd>
        </dl>
      </Section>

      {isRevocable ? (
        <Section title="Remove access">
          <RemovePackageAccess
            action={revokePackageAction}
            app={appName}
            packageId={pkg.package_id}
            retention={retention}
            sentence={`${appName} will no longer read your data. It keeps what it already read.`}
          />
        </Section>
      ) : null}

      <details className="mt-5 border-t border-border pt-2">
        <summary className="rr-g-text-small min-h-11 cursor-pointer text-muted-foreground">Details</summary>

      <Section title="Identity">
        <Caption as="dl" className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-1 text-muted-foreground">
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
          <dt title="The owner identity this package’s access is granted on behalf of">Subject</dt>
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
        </Caption>
      </Section>

      <Section
        description={`${countWords(activeChildCount, { one: "active access", other: "active accesses" }, language)}.`}
        title="Children"
      >
        {childCount === 0 ? (
          <Caption as="p" className="text-muted-foreground">No child grants on file.</Caption>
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

      {!lineageRead.available ? <p role="alert">Could not load linked package access. <TryAgain /></p> : null}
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
                    <Caption as="code" className="break-all font-medium font-mono text-foreground">
                      {member.package_id}
                      {member.package_id === pkg.package_id ? " (this package)" : ""}
                      {member.package_id === cumulative.root_package_id ? " · root" : ""}
                    </Caption>
                    <div className="flex items-center gap-2">
                      <StatusBadge status={member.status} vocabulary={GRANT_LIFECYCLE_VOCABULARY} />
                      <Caption className="text-muted-foreground">
                        {countWords(member.member_count, { one: "child", other: "children" }, language)}
                      </Caption>
                    </div>
                  </div>
                  {member.parent_package_id ? (
                    <Caption as="div" className="mt-1 break-all text-muted-foreground">
                      extends {member.parent_package_id}
                    </Caption>
                  ) : null}
                </Link>
              </li>
            ))}
          </DataList>
        </Section>
      ) : null}

      <Section title="Related">
        <Caption as="p" className="text-muted-foreground">
          <Link className="underline-offset-2 hover:underline" href={subscriptionsHref}>
            Event subscriptions across this deployment →
          </Link>
        </Caption>
      </Section>

      {isRevocable ? (
        <Section
          description="Revoking the package dispatches one revoke per active child grant and invalidates the package’s MCP refresh token only after every child succeeds. If one child fails, the page reports which child did not revoke and leaves the package active."
          title="Revoke"
        >
          <TechnicalRemovePackage action={revokePackageAction} app={appName} childCount={childCount} packageId={pkg.package_id} retention={retention} />
        </Section>
      ) : null}
      </details>
        </ThingPage>
      </DeveloperModeGate>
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
        <Caption as="code" className="break-all font-medium font-mono text-foreground">{child.grant_id}</Caption>
        <div className="flex items-center gap-2">
          <StatusBadge status={child.grant_status} vocabulary={GRANT_LIFECYCLE_VOCABULARY} />
          {memberStatus ? (
            <StatusBadge status={`member · ${memberStatus}`} vocabulary={GRANT_LIFECYCLE_VOCABULARY} />
          ) : null}
          <Caption className="text-muted-foreground">
            <IcTimestamp value={child.added_at} />
          </Caption>
        </div>
      </div>
      <Caption as="div" className="mt-1 text-muted-foreground">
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
      </Caption>
    </Link>
  );
}
