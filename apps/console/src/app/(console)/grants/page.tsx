// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { buttonClass } from "../components/button.tsx";
import { ListPage } from "../components/page-kinds.tsx";
import { Row, RowGroup } from "../components/row.tsx";
import Link from "next/link";
import { unstable_rethrow } from "next/navigation";
import { StateMark } from "../components/state-mark.tsx";
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx";
import { madeDate } from "../deployment/tokens/token-model.ts";
import { UNKNOWN_APP_NAME } from "./app-access.ts";
import { AppsGroups } from "./apps-groups.tsx";
import { ConnectorDetailsNotice } from "./connector-details-notice.tsx";
import { denyPendingGroupAction } from "./deny-pending-group-action.ts";
import { listOwnerIssuedClients } from "../lib/ref-client.ts";
import { loadApps } from "./load-apps.ts";
import { PendingApprovalRow } from "./pending-approval-row.tsx";
export const dynamic = "force-dynamic";
export default async function AppsPage({
  searchParams,
}: {
  searchParams: Promise<{ demo?: string; approval_error?: string }>;
}) {
  const query = await searchParams;
  const demo = process.env.NODE_ENV === "production" ? undefined : query.demo;
  async function denyPracticeAction(_formData: FormData) {
    "use server";
  }
  const { apps, approvals, connectorDetailsUnavailable } = await loadApps(demo);
  const waiting = new Map<string, typeof approvals>();
  for (const approval of approvals) {
    const app = apps.find((item) => item.state !== "waiting" && item.clientIds.includes(approval.client_id || ""));
    const key = app ? JSON.stringify(app.clientIds) : approval.client_id || approval.approval_id;
    waiting.set(key, [...(waiting.get(key) || []), approval]);
  }
  const keyPage = demo ? { data: [], has_more: false } : await listOwnerIssuedClients().catch((error) => { unstable_rethrow(error); return null; });
  const keys = keyPage?.data.filter(client => client.active_token_count > 0) ?? [];
  const keysIncomplete = keyPage === null || keyPage.has_more === true;
  const now = Date.now();
  const empty = !keysIncomplete && apps.length === 0 && approvals.length === 0 && keys.length === 0;
  return (
    <RecordroomShellWithPalette>
      <ListPage
        action={(
          <Link className={buttonClass({ tone: empty ? "filled" : "outlined" })} href="/connect">
            Connect an app
          </Link>
        )}
        intro={empty ? "Apps you’ve allowed to read your data." : undefined}
        technical="/grants/technical"
        title="Apps"
      >
        {query.approval_error ? (
          <p role="alert">The request could not be updated. Review the request and try again.</p>
        ) : null}
        {connectorDetailsUnavailable ? <ConnectorDetailsNotice /> : null}
        {keysIncomplete ? <p role="alert"><StateMark tone="attention">Couldn’t check all full-access apps. Reload this page to try again.</StateMark></p> : null}
        {keys.length ? (
          <RowGroup label="Full access">
            {keys.map((client) => (
              <Row
                href="/deployment/tokens"
                key={client.client_id}
                name={client.client_name?.trim() || "Unnamed app"}
                second={`Can read everything · ${madeDate(client.created_at)}`}
              />
            ))}
          </RowGroup>
        ) : null}
        {empty ? (
          <RowGroup label="No app can read your data yet.">
            <p>Ask an app about your data.</p>
          </RowGroup>
        ) : null}
        {!empty && (apps.length > 0 || approvals.length > 0) ? (
          <AppsGroups
            apps={apps}
            demo={demo}
            now={now}
            waiting={[...waiting.entries()].map(([key, requests]) => {
              const approval = requests[0]!;
              const app = apps.find((item) => item.clientIds.includes(approval.client_id || ""));
              return {
                name: app?.name || UNKNOWN_APP_NAME,
                place: app?.place || "",
                node: (
                  <PendingApprovalRow
                    appName={app?.name || UNKNOWN_APP_NAME}
                    approval={approval}
                    denyAction={demo ? denyPracticeAction : denyPendingGroupAction}
                    key={key}
                    place={app?.place}
                    requests={requests}
                    sourceName={apps.find((item) => item.pendingId === approval.approval_id)?.sources[0]}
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
