// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { formatCount } from "@pdpp/display/plain-words";
import { readServerData } from "../../lib/server-read.ts";
import { StateMark } from "../../components/state-mark.tsx";
import { historyRange, personDate } from "../../history/day-cut.ts";
import { readPersonLanguage, readPersonOffset } from "../../history/server-day.ts";
import { EmptyRows, Row, RowGroup } from "../../components/row.tsx";
import type { AppAccess } from "../../apps/app-access.ts";
import { groupGrantAccessByApp } from "../../apps/app-access.ts";
import { listAppAccess, listAppLastReads } from "../../lib/ref-client.ts";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";
import { loadSourceNames } from "../../apps/load-source-names.ts";
import { appSecondLine } from "../../apps/app-rows.tsx";
import { appIdentityLine, NO_APP_CAN_READ, NO_APP_CAN_READ_YET } from "../../apps/app-access-words.ts";
import { presentAppRegistrations } from "../../apps/app-presentation.ts";
import { type ConnectionRead, sourceAppRecency } from "./source-app-recent.ts";

const SOURCE_APPS_PREVIEW = 3;
const COULD_NOT_CHECK = (
  <RowGroup label="Apps that can read this">
    <p role="alert">
      <StateMark tone="attention">Could not check which apps can read this data source.</StateMark> <TryAgain />
    </p>
  </RowGroup>
);

/**
 * The apps reading one data source, by the same grouping, inputs and rule as the Apps page. The source-name inventory
 * filters the grouping, so an inventory that does not hold this data source (partial, or still loading elsewhere) cannot
 * say which apps read it: that is "could not check", never "no access".
 */
export function appsReadingSource(
  registrations: Parameters<typeof groupGrantAccessByApp>[0],
  inventory: ReadonlyMap<string, string>,
  connectionId: string,
  now = Date.now()
): AppAccess[] | null {
  if (!inventory.has(connectionId)) return null;
  return groupGrantAccessByApp(registrations, now, [], inventory).filter((app) => app.state === "reading");
}

export async function SourceApps({ archived = false, connectionId }: { archived?: boolean; connectionId: string }) {
  const offset = await readPersonOffset();
  const language = await readPersonLanguage();
  const [read, inventory, lastReads] = await Promise.all([
    readServerData(listAppAccess()),
    readServerData(loadSourceNames()),
    readServerData(listAppLastReads(historyRange(offset))),
  ]);
  if (!(read.available && inventory.available)) return COULD_NOT_CHECK;
  const apps = appsReadingSource(read.data.data, inventory.data, connectionId);
  if (!apps) return COULD_NOT_CHECK;
  // Per-connection history ranks the apps; without it they rank by
  // first_issued_at, never by a merged row's last_read_at.
  return (
    <SourceAppsList
      apps={apps}
      archived={archived}
      connectionId={connectionId}
      lastReads={lastReads.available ? lastReads.data : undefined}
      offset={offset}
      language={language}
    />
  );
}
/**
 * `archived`: the page of an archived entry. Apps approved for it before its data source was removed still read it and
 * are listed. With none, it says "No app can read this." and offers to connect an app: the approval chooser offers an
 * archived entry that holds records.
 */
export function SourceAppsList({ apps, archived = false, connectionId, lastReads, offset = 0, language }: { apps: AppAccess[]; archived?: boolean; connectionId: string; lastReads?: readonly ConnectionRead[]; offset?: number; language: string }) {
  const ranked = sourceAppRecency(apps, connectionId, lastReads);
  const byId = new Map(ranked.map((row) => [row.app.hrefId, row]));
  // Presentation preserves the order in which each group first appears, so any
  // registration's read of this connection can move its app up the preview.
  const allowed = presentAppRegistrations(ranked.map(({ app }) => app));
  const renderApp = ({ hrefId, earlier }: (typeof allowed)[number]) => {
    const primary = byId.get(hrefId);
    if (!primary) return null;
    const { app } = primary;
    const since = [hrefId, ...earlier.map((row) => row.hrefId)].flatMap((id) => byId.get(id)?.since ?? []).sort()[0];
    return (
      <Row
        href={`/apps/${encodeURIComponent(hrefId)}`}
        key={hrefId}
        label="app"
        name={app.name}
        second={appSecondLine(app, [appIdentityLine(app), since ? `since ${personDate(since, offset, language)}` : ""].filter(Boolean).join(" · "))}
      />
    );
  };
  return (
    <RowGroup label="Apps that can read this">
      {allowed.length ? (
        <>
          {allowed.slice(0, SOURCE_APPS_PREVIEW).map(renderApp)}
          {allowed.length >= SOURCE_APPS_PREVIEW ? (
            <Row href={`/apps?source=${encodeURIComponent(connectionId)}`} label="apps" name={`All ${formatCount(allowed.length, language)} apps`} />
          ) : null}
        </>
      ) : archived ? (
        <EmptyRows add={{ href: "/connect-an-app", label: "Connect an app" }} note={NO_APP_CAN_READ} />
      ) : (
        <EmptyRows add={{ href: "/connect-an-app", label: "Connect an app" }} note={NO_APP_CAN_READ_YET} />
      )}
    </RowGroup>
  );
}
