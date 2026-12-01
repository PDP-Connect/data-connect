// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readServerData } from "../../lib/server-read.ts";
import { StateMark } from "../../components/state-mark.tsx";
import { PendingButton } from "../../components/pending-button.tsx";
import { IcSelect, IcTimestamp } from "@pdpp/brand-react";
import { grantRowLabel } from "@pdpp/display";
import { PeekEmpty, PeekPane, PeekTimeline, pivotsFromEnvelope } from "@pdpp/operator-ui/components/peek";
import { DataList, StatusBadge } from "@pdpp/operator-ui/components/primitives";
import { TechnicalPage } from "../../components/page-kinds.tsx";
import { GRANT_LIFECYCLE_VOCABULARY } from "@pdpp/operator-ui/components/status-vocabularies";
import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";
import Link from "next/link";
import { ConnectorMark } from "@/app/(console)/components/connector-mark.tsx";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { DeveloperModeRequestLink } from ".././developer-mode-gate.tsx";
import { ServerUnreachable } from "../../components/shell.tsx";
import { ReferenceServerUnreachableError } from "../../lib/owner-token.ts";
import { type GrantSummary, getGrantTimeline, type ListResponse, listGrants } from "../../lib/ref-client.ts";
import { clientCaption } from ".././client-caption.ts";

import { appNamesByClientId, UNKNOWN_APP_NAME, appSourceNamer } from "../app-access.ts";
import { ConnectorDetailsNotice } from "../connector-details-notice.tsx";
import { loadGrantConnectorManifests } from "../load-grant-connector-manifests.ts";


export const dynamic = "force-dynamic";

interface Params {
  approval_error?: string;
  client_id?: string;
  cursor?: string;
  demo?: string;
  peek?: string;
  q?: string;
  source_id?: string;
  source_kind?: "connector" | "provider_native";
  status?: string;
}

function listHref(params: Params, overrides: Partial<Params> = {}): string {
  const merged = { ...params, ...overrides };
  const qs = Object.entries(merged)
    .flatMap(([k, v]) =>
      v === undefined || v === "" ? [] : [`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`]
    )
    .join("&");
  return qs ? `/grants/technical?${qs}` : "/grants/technical";
}

export default async function GrantsPage({ searchParams }: { searchParams: Promise<Params> }) {
  const params = await searchParams;
  const filters = {
    client_id: params.client_id,
    cursor: params.cursor,
    limit: 50,
    q: params.q,
    source_id: params.source_id,
    source_kind: params.source_kind,
    status: params.status,
  };

  const demoMode = process.env.NODE_ENV !== "production" && (params.demo === "atlas" || params.demo === "empty");
  let result: ListResponse<GrantSummary>;
  let manifestRead: Awaited<ReturnType<typeof loadGrantConnectorManifests>> = { manifests: [], unavailable: false };
  let peekUnavailable = false;
  let peekEnvelope: Awaited<ReturnType<typeof getGrantTimeline>> = null;
  if (demoMode) {
    const demo = await import("../grants-demo-data.ts");
    const demoData = params.demo === "empty" ? demo.buildEmptyGrantsDemoData() : demo.buildGrantsDemoData();
    result = demoData.grants;
  } else {
    try {
      [result, manifestRead] = await Promise.all([listGrants(filters), loadGrantConnectorManifests()]);
      if (params.peek) {
        const read = await readServerData(getGrantTimeline(params.peek));
        peekUnavailable = !read.available;
        peekEnvelope = read.available ? read.data : null;
      }
    } catch (err) {
      if (err instanceof ReferenceServerUnreachableError) {
        return (
          <RecordroomShellWithPalette>
            <TechnicalPage title="Technical details for apps" intro="Ids, records and logs for whoever is helping you with a problem.">
                        <ServerUnreachable />
            </TechnicalPage>
          </RecordroomShellWithPalette>
        );
      }
      throw err;
    }
  }

  const { manifests: connectorManifests, unavailable: connectorDetailsUnavailable } = manifestRead;
  const connectorIcons = Object.fromEntries(
    connectorManifests.flatMap((manifest) => [
      [manifest.connector_id, manifest.icon] as const,
      ...(manifest.connector_key ? ([[manifest.connector_key, manifest.icon]] as const) : []),
    ])
  );
  const appSourceName = appSourceNamer(connectorManifests);
  const names = appNamesByClientId(result.data);
  const filterApps = [
    ...new Map(
      result.data.flatMap((grant) =>
        grant.client_id ? [[grant.client_id, names.get(grant.client_id) || UNKNOWN_APP_NAME] as const] : []
      )
    ).entries(),
  ];
  const filterSources = [
    ...new Map(
      result.data.flatMap((grant) =>
        grant.source ? [[grant.source.id, appSourceName(grant.source) || "Data source"] as const] : []
      )
    ).entries(),
  ];
  return (
    <RecordroomShellWithPalette>
      <TechnicalPage title="Technical details for apps" intro="Ids, records and logs for whoever is helping you with a problem.">
        {connectorDetailsUnavailable ? <ConnectorDetailsNotice /> : null}
            <div className="mt-5 border-t border-border pt-3">
        <div className="flex flex-wrap items-center gap-4 border-b border-border py-2">
          <Link className="rr-g-text-body text-primary underline-offset-2 hover:underline" href="/grants/packages">
            Packages
          </Link>
          <DeveloperModeRequestLink />
        </div>
        <form action="/grants/technical" method="get" className="flex flex-wrap items-end gap-3 py-3">
          {params.q ? <input name="q" type="hidden" value={params.q} /> : null}
          {params.status ? <input name="status" type="hidden" value={params.status} /> : null}
          <label htmlFor="technical-app">
            App
            <IcSelect
              id="technical-app"
              name="client_id"
              defaultValue={params.client_id || ""}
              options={filterApps.map(([value, label]) => ({ value, label }))}
              placeholder="All apps"
            />
          </label>
          <label htmlFor="technical-kind">
            Kind
            <IcSelect
              id="technical-kind"
              name="source_kind"
              defaultValue={params.source_kind || ""}
              options={[
                { value: "connector", label: "Data source" },
                { value: "provider_native", label: "Built-in source" },
              ]}
              placeholder="All kinds"
            />
          </label>
          <label htmlFor="technical-source">
            Data source
            <IcSelect
              id="technical-source"
              name="source_id"
              defaultValue={params.source_id || ""}
              options={filterSources.map(([value, label]) => ({ value, label }))}
              placeholder="All data sources"
            />
          </label>
          <PendingButton tone="outlined" type="submit" pendingLabel="Working…">
            Filter
          </PendingButton>
        </form>
        <form
          action="/grants/technical"
          className="flex flex-wrap items-end gap-2 border-b border-border py-3"
          method="get"
        >
          {params.demo ? <input name="demo" type="hidden" value={params.demo} /> : null}
          {params.client_id ? <input name="client_id" type="hidden" value={params.client_id} /> : null}
          {params.source_kind ? <input name="source_kind" type="hidden" value={params.source_kind} /> : null}
          {params.source_id ? <input name="source_id" type="hidden" value={params.source_id} /> : null}
          <label className="pdpp-label grid min-w-36 gap-1 text-muted-foreground">
            Search access
            <input
              className="h-10 rounded-control border border-border bg-background px-3 text-foreground"
              defaultValue={params.q ?? ""}
              name="q"
              placeholder="ID contains…"
              type="search"
            />
          </label>
          <label className="pdpp-label grid min-w-32 gap-1 text-muted-foreground" htmlFor="access-filter-state">
            State
            <IcSelect
              defaultValue={params.status ?? ""}
              id="access-filter-state"
              name="status"
              options={[
                { label: "Active", value: "issued" },
                { label: "Removed", value: "revoked" },
                { label: "Not allowed", value: "denied" },
                { label: "Failed", value: "failed" },
                { label: "Waiting", value: "pending" },
              ]}
              placeholder="Any state"
            />
          </label>
          <PendingButton tone="outlined" type="submit" pendingLabel="Working…">
            Filter
          </PendingButton>
          {params.q || params.status || params.client_id || params.source_kind || params.source_id ? (
            <Link
              className="rr-g-text-small inline-flex min-h-11 items-center rounded-control border border-border px-3 py-2 text-muted-foreground"
              href="/grants/technical"
            >
              Clear filters
            </Link>
          ) : null}
        </form>
        {params.q || params.status || params.client_id || params.source_kind || params.source_id ? (
          <p className="border-b border-border py-2 rr-g-text-small text-muted-foreground">
            Filtered results{params.status ? ` · state ${params.status}` : ""}
            {params.q ? ` · search ${params.q}` : ""}
            {params.client_id ? " · app selected" : ""}
            {params.source_kind ? " · data source kind selected" : ""}
            {params.source_id ? " · data source selected" : ""}
          </p>
        ) : null}
        <p className="rr-g-text-small py-2 text-muted-foreground">
          {result.data.length} {result.has_more ? "on this page" : "shown"}
        </p>
        <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_24rem]">
          <DataList>
            {result.data.length === 0 ? (
              <li className="rr-g-text-small px-3 py-4 text-muted-foreground">{params.q || params.status || params.client_id || params.source_id || params.source_kind || params.cursor ? "No access records match these filters." : "No access records yet."}</li>
            ) : (
              result.data.map((grant) => {
                const id = grant.grant_id;
                return (
                  <li key={id}>
                    <GrantRow
                      connectorIcons={connectorIcons}
                      detailHref={`/grants/${encodeURIComponent(id)}/technical`}
                      grant={grant}
                      sourceName={appSourceName(grant.source)}
                      href={listHref(params, { peek: id })}
                      peeked={params.peek === id}
                    />
                  </li>
                );
              })
            )}
          </DataList>
          {peekUnavailable ? <PeekPane closeHref={listHref(params, { peek: undefined })} openHref={`/grants/${encodeURIComponent(params.peek!)}/technical`} title="Access details"><p role="alert"><StateMark tone="attention">Access details could not be loaded. <Link href={listHref(params)}>Try again</Link>.</StateMark></p></PeekPane> : params.peek && peekEnvelope ? (
            <PeekPane
              closeHref={listHref(params, { peek: undefined })}
              cliCommand={`pdpp ref grant timeline ${params.peek}`}
              openHref={`/grants/${encodeURIComponent(params.peek)}/technical`}
              title={`Access ${params.peek}`}
            >
              <div className="mb-3 flex flex-wrap gap-2">
                {pivotsFromEnvelope(peekEnvelope)
                  .filter((pivot) => pivot.kind !== "grant")
                  .map((pivot) => (
                    <Link
                      className="underline-offset-2 hover:underline"
                      href={pivot.kind === "trace" ? dashboardRoutes.trace(pivot.id) : dashboardRoutes.run(pivot.id)}
                      key={`${pivot.kind}:${pivot.id}`}
                    >
                      {pivot.kind} {pivot.id} →
                    </Link>
                  ))}
              </div>
              <p className="mb-2 text-muted-foreground">{peekEnvelope.events.length} events</p>
              <PeekTimeline events={peekEnvelope.events} />
            </PeekPane>
          ) : params.peek ? (
            <PeekPane
              closeHref={listHref(params, { peek: undefined })}
              openHref={`/grants/${encodeURIComponent(params.peek)}/technical`}
              title={`Access ${params.peek}`}
            >
              <p className="text-muted-foreground">Access not found.</p>
            </PeekPane>
          ) : (
            <PeekEmpty />
          )}
        </div>
        {result.has_more && result.next_cursor ? (
          <div className="py-4 text-right">
            <Link
              className="rr-g-text-body inline-flex min-h-11 items-center rounded-control border border-border px-3 text-primary hover:bg-muted"
              href={listHref(params, { cursor: result.next_cursor, peek: undefined })}
            >
              Next →
            </Link>
          </div>
        ) : null}
      </div>
      </TechnicalPage>
    </RecordroomShellWithPalette>
  );
}

function GrantRow({
  connectorIcons,
  grant,
  href,
  detailHref,
  peeked,
  sourceName,
}: {
  connectorIcons: Readonly<Record<string, import("@pdpp/brand-react").ConnectorIconLike | null | undefined>>;
  grant: GrantSummary;
  href: string;
  detailHref: string;
  peeked: boolean;
  sourceName: string | null;
}) {
  const packageHref = grant.grant_package_id ? `/grants/packages/${encodeURIComponent(grant.grant_package_id)}` : null;
  const clientCaptionText = clientCaption(grant);
  const connectorId = grant.connector_id ?? (grant.source?.kind === "connector" ? grant.source.id : null);

  const label = sourceName ?? grantRowLabel(grant);

  // Shared row content rendered inside both the mobile and desktop links.
  const rowContent = (
    <>
      {/* Lead with the source/client + decision; the raw grant id is demoted
          to a monospace lookup key on the detail line. */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {connectorId ? (
            <ConnectorMark
              {...(grant.connector_id ? { connectorId: grant.connector_id } : { sourceId: grant.source?.id ?? "" })}
              icon={connectorIcons[connectorId]}
              name={label}
            />
          ) : null}
          <span className="truncate font-medium text-foreground">{label}</span>
          <StatusBadge status={grant.status} vocabulary={GRANT_LIFECYCLE_VOCABULARY} />
          {clientCaptionText ? (
            <span
              className="pdpp-caption max-w-[20ch] truncate text-muted-foreground"
              title={grant.client_id ?? undefined}
            >
              {clientCaptionText}
            </span>
          ) : null}
        </div>
        <span className="pdpp-caption shrink-0 text-muted-foreground tabular-nums">
          <IcTimestamp value={grant.last_at} />
        </span>
      </div>
      <div className="pdpp-caption mt-0.5 flex flex-wrap items-center gap-x-2 text-muted-foreground">
        <code className="max-w-[32ch] truncate font-mono" title={grant.grant_id}>
          {grant.grant_id}
        </code>
        <span className="text-muted-foreground/50">·</span>
        <span className="tabular-nums">{grant.event_count} events</span>
        {grant.source ? (
          <>
            <span className="text-muted-foreground/50">·</span>
            <span>data source {sourceName}</span>
          </>
        ) : null}
      </div>
    </>
  );

  return (
    <div
      aria-current={peeked ? "true" : undefined}
      className={`block px-3 py-2.5  ${peeked ? "bg-muted" : "hover:bg-muted/40"}`}
    >
      {/* Mobile (below xl): navigate to full-page detail route. */}
      <Link className="block xl:hidden" href={detailHref}>
        {rowContent}
      </Link>
      {/* Desktop (xl+): open the side-panel peek via ?peek= param. */}
      <Link className="hidden xl:block" href={href} scroll={false}>
        {rowContent}
      </Link>
      {packageHref ? (
        <div className="pdpp-caption mt-1">
          <Link
            className="rounded border border-border px-2 py-0.5 text-muted-foreground hover:bg-muted/60"
            href={packageHref}
          >
            package {grant.grant_package_id} →
          </Link>
        </div>
      ) : null}
    </div>
  );
}
