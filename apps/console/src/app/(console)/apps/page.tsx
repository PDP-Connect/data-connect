// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { productPageNames } from "@pdpp/display/product-words";
import { buttonClass } from "../components/button.tsx";
import { ListPage } from "../components/page-kinds.tsx";
import { Row, RowGroup, type ListGroupData } from "../components/row.tsx";
import Link from "next/link";
import { DayCut } from "../history/day-cut-client.tsx";
import { StateMark } from "../components/state-mark.tsx";
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx";
import { readPersonLanguage, readPersonZone } from "../history/server-day.ts";
import { madeDate } from "../deployment/tokens/token-model.ts";
import { appsReadingConnection, UNKNOWN_APP_NAME } from "./app-access.ts";
import { AppsForSource, AppsGroups } from "./apps-groups.tsx";
import { ConnectorDetailsNotice } from "./connector-details-notice.tsx";
import { denyPendingGroupAction } from "./deny-pending-group-action.ts";
import { loadApps, loadRefusedApp } from "./load-apps.ts";
import { RefusalStatus } from "./refusal-status.tsx";
import { PendingApprovalRow } from "./pending-approval-row.tsx";
import { fullAccessDetailId, groupFullAccess, loadFullAccess } from "./full-access.ts";
import { CAN_READ_EVERYTHING, FULL_ACCESS, FULL_ACCESS_UNKNOWN, NO_APP_CAN_READ_YET, OWN_PAGES, OWN_PAGES_EXPLAINED, SCRIPT_OR_TOOL } from "./app-access-words.ts";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";
export const dynamic = "force-dynamic";
export const metadata = { title: productPageNames.apps };
/** The time a page is drawn at; named so the clock is read in one place, outside the component. */
const currentTime = () => Date.now();
export default async function AppsPage({
  searchParams,
}: {
  searchParams: Promise<{ demo?: string; approval_error?: string; refused_request?: string; source?: string | string[] }>;
}) {
  const query = await searchParams;
  const demo = process.env.NODE_ENV === "production" ? undefined : query.demo;
  async function denyPracticeAction() {
    "use server";
  }
  const [{ apps, approvals, clock, connectorDetailsUnavailable, sourceNames }, refusedApp, full, zone, language] = await Promise.all([
    loadApps(demo),
    !query.approval_error && query.refused_request ? loadRefusedApp(query.refused_request) : null,
    loadFullAccess(demo),
    readPersonZone(),
    readPersonLanguage(),
  ]);
  const waiting = new Map<string, typeof approvals>();
  for (const approval of full.isMember ? [] : approvals) {
    const app = apps.find((item) => item.state !== "waiting" && item.clientIds.includes(approval.client_id || ""));
    const key = app ? JSON.stringify(app.clientIds) : approval.client_id || approval.approval_id;
    waiting.set(key, [...(waiting.get(key) || []), approval]);
  }
  const now = currentTime();
  const { rows, promoted } = groupFullAccess(full.apps, apps);
  const shownApps = apps.filter((app) => !promoted.has(app.hrefId) && (!full.isMember || app.state === "reading"));
  const empty = !full.incomplete && shownApps.length === 0 && waiting.size === 0 && rows.length === 0;
  // ?source=<connection id> narrows the page to that source's apps, from data already loaded; an unknown
  // source id or repeated source parameter leaves the normal page unfiltered.
  const forSource = typeof query.source === "string" && query.source ? appsReadingConnection(apps, sourceNames, query.source) : null;
  const emptyAppBox = !full.incomplete && rows.length === 0 &&
    (forSource ? forSource.apps.length === 0 : !apps.some(app => app.state === "reading"));
  const fullAccess: ListGroupData = {
    id: "full-access",
    heading: FULL_ACCESS,
    rows: rows.map((app) => ({
      id: app.id,
      title: app.name,
      second: [SCRIPT_OR_TOOL, CAN_READ_EVERYTHING, madeDate(app.tokens[0]?.createdAt ?? "", zone, language, now)].filter(Boolean).join(" · "),
      href: `/apps/${encodeURIComponent(app.approvalId ?? fullAccessDetailId(app.id))}`,
    })),
  };
  return (
    <RecordroomShellWithPalette>
      <ListPage
        id="apps-page"
        action={emptyAppBox ? null : (
          <Link className={buttonClass({ tone: "outlined", className: "[#apps-page:has([data-empty-apps-action])_&]:hidden!" })} href="/connect-an-app">
            Connect an app
          </Link>
        )}
        intro={!forSource && empty ? "Apps you’ve allowed to read your data." : undefined}
        state={refusedApp ? <RefusalStatus {...refusedApp} /> : undefined}
        technical="/apps/technical"
        title="Apps"
      >
        {apps.some(app => app.state === "reading" && app.sourceAccess.some(source => source.in_force && source.expires_at)) ? <DayCut /> : null}
        {query.approval_error ? (
          <p role="alert">The request could not be updated. Review the request and try again.</p>
        ) : null}
        {connectorDetailsUnavailable ? <ConnectorDetailsNotice /> : null}
        {full.incomplete ? <p role="alert"><StateMark tone="attention">{FULL_ACCESS_UNKNOWN}</StateMark> <TryAgain /></p> : null}
        {forSource ? (
          <AppsForSource apps={forSource.apps.filter((app) => !promoted.has(app.hrefId))} registrations={forSource.apps} clock={clock} demo={demo} fullAccess={fullAccess} fullAccessKnown={!full.incomplete} language={language} now={now} sourceName={forSource.name} />
        ) : null}
        {!forSource && empty ? (
          <RowGroup>
            <div className="rr-g-stack">
              <p className="rr-g-second">{NO_APP_CAN_READ_YET}</p>
              <Link className={buttonClass({ tone: "filled" })} href="/connect-an-app">Connect an app</Link>
            </div>
          </RowGroup>
        ) : null}
        {!forSource && !empty && (shownApps.length > 0 || waiting.size > 0 || rows.length > 0) ? (
          <AppsGroups
            apps={shownApps}
            registrations={apps}
            clock={clock}
            language={language}
            fullAccess={fullAccess}
            fullAccessKnown={!full.incomplete}
            showUnused={!full.isMember && !full.incomplete}
            demo={demo}
            now={now}
            waiting={[...waiting.entries()].map(([key, requests]) => {
              const approval = requests[0]!;
              const app = apps.find((item) => item.pendingId === approval.approval_id);
              return {
                name: app?.name || UNKNOWN_APP_NAME,
                place: app?.place || "",
                node: (
                  <PendingApprovalRow
                    appName={app?.name || UNKNOWN_APP_NAME}
                    approval={approval}
                    denyAction={demo ? denyPracticeAction : denyPendingGroupAction}
                    key={key}
                    requests={requests}
                    sourceName={app?.sources[0]}
                    reviewHref={demo ? "/consent?demo=one" : undefined}
                  />
                ),
              };
            })}
          />
        ) : null}
        {!forSource && full.ownPages ? (
          <RowGroup>
            <Row name={OWN_PAGES} second={`${CAN_READ_EVERYTHING} · ${OWN_PAGES_EXPLAINED}`} />
          </RowGroup>
        ) : null}
      </ListPage>
    </RecordroomShellWithPalette>
  );
}
