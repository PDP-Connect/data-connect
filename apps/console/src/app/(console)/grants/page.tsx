// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { buttonClass } from "../components/button.tsx";
import { ListPage } from "../components/page-kinds.tsx";
import { Row, RowGroup } from "../components/row.tsx";
import Link from "next/link";
import { RecordroomShellWithPalette } from "../components/recordroom-shell-with-palette.tsx";
import { UNKNOWN_APP_NAME } from "./app-access.ts";
import { AppsGroups } from "./apps-groups.tsx";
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
  const { apps, approvals } = await loadApps(demo);
  const waiting = new Map<string, typeof approvals>();
  for (const approval of approvals) {
    const app = apps.find((item) => item.state !== "waiting" && item.clientIds.includes(approval.client_id || ""));
    const key = app ? JSON.stringify(app.clientIds) : approval.client_id || approval.approval_id;
    waiting.set(key, [...(waiting.get(key) || []), approval]);
  }
  const keys = demo ? [] : (await listOwnerIssuedClients().catch(() => ({ data: [] }))).data.filter(client => client.active_token_count > 0);
  const empty = apps.length === 0 && approvals.length === 0 && keys.length === 0;
  return (
    <RecordroomShellWithPalette>
      <ListPage
        action={(
          <Link className={buttonClass({ tone: empty ? "filled" : "outlined" })} href="/connect">
            Connect an app
          </Link>
        )}
        intro={empty ? "Assistants and other apps you have allowed to read your data." : undefined}
        technical="/grants/technical"
        title="Apps"
      >
        {query.approval_error ? (
          <p role="alert">The request could not be updated. Review the request and try again.</p>
        ) : null}
        {keys.length ? <RowGroup label="Can read everything">{keys.map(client => <Row href="/deployment/tokens" key={client.client_id} name="Sign-in key" second="Can read everything" />)}</RowGroup> : null}
        {empty ? (
          <RowGroup label="No app can read your data yet.">
            <p>Connect an assistant such as ChatGPT or Claude, and it can answer questions from your own data. Use the button above.</p>
          </RowGroup>
        ) : apps.length || approvals.length ? (
          <AppsGroups
            apps={apps}
            demo={demo}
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
