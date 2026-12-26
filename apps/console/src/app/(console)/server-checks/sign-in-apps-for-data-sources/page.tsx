// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ListPage } from "../../components/page-kinds.tsx";
import { requireAdminConsolePage } from "../../settings/admin-page-guard.ts";
import { EmptyRows, RowGroup } from "../../components/row.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { SupportCopy } from "../../components/support-copy.tsx";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ServerUnreachable } from "../../components/server-unreachable.tsx";
import { ReferenceServerUnreachableError } from "../../lib/owner-token.ts";
import { getProviderAppConfig, type ProviderAppConfigGroup } from "../../lib/ref-client.ts";
import { setProviderAppConfigAction } from "../../deployment/provider-apps/actions.ts";
import { knownRefusal } from "../../deployment/provider-apps/owner-error-copy.ts";
import { GroupForm } from "../../deployment/provider-apps/group-form.tsx";
import { developersTrail } from "../../settings/settings-trail.ts"

export const dynamic = "force-dynamic";
export const metadata = { title: "Sign-in apps for data sources" };

interface PageParams {
  error?: string;
  notice?: string;
}

function InlineError({ message }: { message: string }) {
  return <p role="status"><StateMark tone="attention">{message}</StateMark></p>;
}

function InlineNotice({ message }: { message: string }) {
  return <p role="status">{message}</p>;
}

export default async function ProviderAppConfigPage({ searchParams }: { searchParams: Promise<PageParams> }) {
  await requireAdminConsolePage("/server-checks/sign-in-apps-for-data-sources");
  const params = await searchParams;

  let groups: ProviderAppConfigGroup[];
  try {
    ({ groups } = await getProviderAppConfig());
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      return (
        <RecordroomShellWithPalette>
          <ListPage title="Sign-in apps for data sources" trail={developersTrail({ label: "Sign-in apps for data sources" })}>
            <ServerUnreachable />
          </ListPage>
        </RecordroomShellWithPalette>
      );
    }
    throw err;
  }

  return (
    <RecordroomShellWithPalette>
      <ListPage
        intro="These details let data sources start a sign-in with their provider."
        title="Sign-in apps for data sources"
        trail={developersTrail({ label: "Sign-in apps for data sources" })}
      >
        {params.error ? (
          <div className="rr-g-stack">
            <InlineError message={knownRefusal(params.error) ?? "The sign-in app couldn’t be saved. Try again."} />
            <SupportCopy kind="load_failed" />
          </div>
        ) : null}
        {params.notice === "saved" ? <InlineNotice message="Saved." /> : null}

        {groups.length === 0 ? (
          <RowGroup>
            <EmptyRows note="No data source needs shared sign-in details right now." />
          </RowGroup>
        ) : (
          groups.map((group) => (
            <GroupForm action={setProviderAppConfigAction} group={group} key={group.identity_group} />
          ))
        )}
      </ListPage>
    </RecordroomShellWithPalette>
  );
}
