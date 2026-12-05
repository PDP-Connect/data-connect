// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readServerData } from "../../lib/server-read.ts";
import { StateMark } from "../../components/state-mark.tsx";
import { personDate } from "../../history/day-cut.ts";
import { readPersonOffset } from "../../history/server-day.ts";
import { EmptyRows, Row, RowGroup } from "../../components/row.tsx";
import type { AppAccess } from "../../apps/app-access.ts";
import { groupGrantAccessByApp } from "../../apps/app-access.ts";
import { listAppAccess } from "../../lib/ref-client.ts";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";
export async function SourceApps({ connectionId }: { connectionId: string }) {
  const read = await readServerData(listAppAccess());
  if (!read.available) return <RowGroup label="Apps that can read this"><p role="alert"><StateMark tone="attention">Could not check which apps can read this data source.</StateMark> <TryAgain /></p></RowGroup>;
  const apps = groupGrantAccessByApp(read.data.data);
  return <SourceAppsList apps={apps} connectionId={connectionId} offset={await readPersonOffset()} />;
}
export function SourceAppsList({ apps, connectionId,offset=0 }: { apps: AppAccess[]; connectionId: string;offset?:number }) {
  const allowed = apps.flatMap((app) => {
    const sources = app.sourceAccess.filter(
      (row) => row.in_force && (row.source.connection_id === connectionId || row.connection_ids?.includes(connectionId))
    );
    return sources.length ? [{ app, since: sources.map((row) => row.first_issued_at).sort()[0] }] : [];
  });
  return (
    <RowGroup label="Apps that can read this">
      {allowed.length ? (
        allowed.map(({ app, since }) => (
          <Row
            href={`/apps/${encodeURIComponent(app.hrefId)}`}
            key={app.hrefId}
            label="app"
            name={app.name}
            second={[
              app.place && app.place !== "no address given" && app.place !== app.name ? app.place : "",
              since ? `since ${personDate(since,offset)}` : "",
            ].filter(Boolean).join(" · ") || undefined}
          />
        ))
      ) : (
        <EmptyRows add={{ href: "/connect-an-app", label: "Connect an app" }} note="No app can read this yet." />
      )}
    </RowGroup>
  );
}
