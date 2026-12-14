// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { formatCount } from "@pdpp/display/plain-words";
import { readServerData } from "../../lib/server-read.ts";
import { StateMark } from "../../components/state-mark.tsx";
import { historyRange, personDate } from "../../history/day-cut.ts";
import Link from "next/link";
import { buttonClass } from "../../components/button.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import type { AppAccess } from "../../apps/app-access.ts";
import { groupGrantAccessByApp } from "../../apps/app-access.ts";
import { listAppAccess, listAppLastReads, listOwnerIssuedClients } from "../../lib/ref-client.ts";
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

type SourceAppRow = { app: AppAccess; hrefId: string; since: string | undefined };

/** Read once for the Apps preview and the keep-records choice; null is not a known empty list. */
export async function readSourceApps(connectionId: string, offset: number): Promise<SourceAppRow[] | null> {
  const [read, inventory, lastReads] = await Promise.all([
    readServerData(listAppAccess(), () => true),
    readServerData(loadSourceNames(), () => true),
    readServerData(listAppLastReads(historyRange(offset)), () => true),
  ]);
  if (!(read.available && inventory.available) || read.data.has_more) return null;
  const apps = appsReadingSource(read.data.data, inventory.data, connectionId);
  if (!apps) return null;
  // Per-connection history ranks the apps; without it they rank by
  // first_issued_at, never by a merged row's last_read_at.
  return presentSourceApps(apps, connectionId, lastReads.available ? lastReads.data : undefined);
}

export function presentSourceApps(apps: readonly AppAccess[], connectionId: string, lastReads?: readonly ConnectionRead[]): SourceAppRow[] {
  const ranked = sourceAppRecency(apps, connectionId, lastReads);
  const byId = new Map(ranked.map((row) => [row.app.hrefId, row]));
  // Presentation preserves the order in which each group first appears, so any
  // registration's read of this connection can move its app up the preview.
  return presentAppRegistrations(ranked.map(({ app }) => app)).flatMap(({ hrefId, earlier }) => {
    const primary = byId.get(hrefId);
    if (!primary) return [];
    const since = [hrefId, ...earlier.map((row) => row.hrefId)].flatMap((id) => byId.get(id)?.since ?? []).sort()[0];
    return [{ app: primary.app, hrefId, since }];
  });
}

export function sourceRemovalAppNames(rows: readonly SourceAppRow[] | null): string[] | null {
  return rows?.map(({ app }) => app.name) ?? null;
}

export async function SourceApps({ archived = false, connectionId, rows, offset, language }: { archived?: boolean; connectionId: string; rows: Promise<SourceAppRow[] | null>; offset: number; language: string }) {
  const allowed = await rows;
  if (allowed === null) return COULD_NOT_CHECK;
  if (allowed.length === 0) {
    const readers = await readServerData(listOwnerIssuedClients(), () => true);
    if (readers.available && readers.data.data.some(client => client.active_token_count > 0)) {
      return (
        <RowGroup label="Apps that can read this">
          <Row href="/apps" name="Apps with full access" />
        </RowGroup>
      );
    }
    if (!readers.available || readers.data.has_more) return COULD_NOT_CHECK;
  }
  return <SourceAppRows allowed={allowed} archived={archived} connectionId={connectionId} offset={offset} language={language} />;
}

export function SourceAppsList({ apps, archived = false, connectionId, lastReads, offset = 0, language }: { apps: AppAccess[]; archived?: boolean; connectionId: string; lastReads?: readonly ConnectionRead[]; offset?: number; language: string }) {
  return <SourceAppRows allowed={presentSourceApps(apps, connectionId, lastReads)} archived={archived} connectionId={connectionId} offset={offset} language={language} />;
}

/**
 * `archived`: the page of an archived entry. Apps approved for it before its data source was removed still read it and
 * are listed. With none, the empty state offers to connect an app: the approval chooser offers an
 * archived entry that holds records.
 */
export function SourceAppRows({ allowed, archived, connectionId, offset, language }: { allowed: readonly SourceAppRow[]; archived: boolean; connectionId: string; offset: number; language: string }) {
  const renderApp = ({ app, hrefId, since }: SourceAppRow) => {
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
      ) : (
        <div className="rr-g-stack">
          <p className="rr-g-second">{archived ? NO_APP_CAN_READ : NO_APP_CAN_READ_YET}</p>
          <Link className={buttonClass({ tone: "outlined" })} href="/connect-an-app">Connect an app</Link>
        </div>
      )}
    </RowGroup>
  );
}
