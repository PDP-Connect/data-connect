// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { buttonClass } from "../components/button.tsx";
import { ListPage } from "../components/page-kinds.tsx";
import { RowGroup, type ListGroupData } from "../components/row.tsx";
import Link from "next/link";
import { DayCut } from "../history/day-cut-client.tsx";
import { unstable_rethrow } from "next/navigation";
import { StateMark } from "../components/state-mark.tsx";
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx";
import { readPersonLanguage, readPersonZone } from "../history/server-day.ts";
import { madeDate } from "../deployment/tokens/token-model.ts";
import { appsReadingConnection, pendingApprovalAppName, UNKNOWN_APP_NAME } from "./app-access.ts";
import { NO_APP_CAN_READ_YET } from "./app-access-words.ts";
import { AppsForSource, AppsGroups } from "./apps-groups.tsx";
import { ConnectorDetailsNotice } from "./connector-details-notice.tsx";
import { denyPendingGroupAction } from "./deny-pending-group-action.ts";
import { listOwnerIssuedClients } from "../lib/ref-client.ts";
import { loadApps, loadRefusedApp } from "./load-apps.ts";
import { RefusalStatus } from "./refusal-status.tsx";
import { PendingApprovalRow } from "./pending-approval-row.tsx";
import { personMayChangeInstall } from "../settings/owner-sessions-data.ts";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";
export const dynamic = "force-dynamic";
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
  const [{ apps, approvals, clock, connectorDetailsUnavailable, sourceNames }, refusedApp] = await Promise.all([
    loadApps(demo),
    !query.approval_error && query.refused_request ? loadRefusedApp(query.refused_request) : null,
  ]);
  const waiting = new Map<string, typeof approvals>();
  for (const approval of approvals) {
    const app = apps.find((item) => item.state !== "waiting" && item.clientIds.includes(approval.client_id || ""));
    const key = app ? JSON.stringify(app.clientIds) : approval.client_id || approval.approval_id;
    waiting.set(key, [...(waiting.get(key) || []), approval]);
  }
  const keyPage = demo ? { data: [], has_more: false } : await listOwnerIssuedClients().catch((error) => { unstable_rethrow(error); return null; });
  const keys = keyPage?.data.filter(client => client.active_token_count > 0) ?? [];
  const keysIncomplete = keyPage === null || keyPage.has_more === true;
  const now = currentTime();
  const zone = await readPersonZone();
  const language = await readPersonLanguage();
  // The full-access rows link into the server checks, which only an admin can
  // act on; a member keeps the rows (their own full-access apps) without the link.
  const canSeeServerChecks = demo ? true : await personMayChangeInstall();
  const empty = !keysIncomplete && apps.length === 0 && approvals.length === 0 && keys.length === 0;
  // ?source=<connection id> narrows the page to that source's apps, from data already loaded; an unknown
  // source id or repeated source parameter leaves the normal page unfiltered.
  const forSource = typeof query.source === "string" && query.source ? appsReadingConnection(apps, sourceNames, query.source) : null;
  const emptyAppBox = !keysIncomplete && keys.length === 0 &&
    (forSource ? forSource.apps.length === 0 : !apps.some(app => app.state === "reading"));
  const fullAccess: ListGroupData = {
    id: "full-access",
    heading: "Full access",
    rows: keys.map((client) => {
      const name = pendingApprovalAppName(client.client_name, "Unnamed app");
      // A key that shares an app's name is a script or tool, not that app: name it for what it is.
      const sharesAppName = apps.some((app) => app.name === name);
      return {
        id: client.client_id,
        title: sharesAppName ? `${name} (script or tool)` : name,
        second: `${sharesAppName ? "Separate access · " : ""}Can read everything · ${madeDate(client.created_at, zone, language, now)}`,
        href: canSeeServerChecks ? "/server-checks/access-for-scripts-and-tools" : undefined,
      };
    }),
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
        {keysIncomplete ? <p role="alert"><StateMark tone="attention">Couldn’t check all full-access apps.</StateMark> <TryAgain /></p> : null}
        {forSource ? (
          <AppsForSource apps={forSource.apps} clock={clock} demo={demo} fullAccess={fullAccess} fullAccessKnown={!keysIncomplete} language={language} now={now} sourceName={forSource.name} />
        ) : null}
        {!forSource && empty ? (
          <RowGroup>
            <div className="rr-g-stack">
              <p className="rr-g-second">{NO_APP_CAN_READ_YET}</p>
              <Link className={buttonClass({ tone: "filled" })} href="/connect-an-app">Connect an app</Link>
            </div>
          </RowGroup>
        ) : null}
        {!forSource && !empty && (apps.length > 0 || approvals.length > 0 || keys.length > 0) ? (
          <AppsGroups
            apps={apps}
            clock={clock}
            language={language}
            fullAccess={fullAccess}
            fullAccessKnown={!keysIncomplete}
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
      </ListPage>
    </RecordroomShellWithPalette>
  );
}
