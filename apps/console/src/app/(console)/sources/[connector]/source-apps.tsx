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
import { listAppAccess, listAppLastReads } from "../../lib/ref-client.ts";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";
import { loadSourceNames } from "../../apps/load-source-names.ts";
import { appSecondLine } from "../../apps/app-rows.tsx";
import { appIdentityLine, CAN_READ_EVERYTHING, FULL_ACCESS, FULL_ACCESS_UNKNOWN, NO_APP_CAN_READ, NO_APP_CAN_READ_YET } from "../../apps/app-access-words.ts";
import { fullAccessDetailId, groupFullAccess, loadFullAccess, type FullAccessApp } from "../../apps/full-access.ts";
import { madeDate } from "../../deployment/tokens/token-model.ts";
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

export interface SourceAppsData {
  scoped: SourceAppRow[];
  full: FullAccessApp[];
  fullUnknown: boolean;
}

/**
 * The Apps page classification, applied to this source: groupFullAccess decides
 * which apps hold full access (from owner-issued clients and the session key
 * list alike) and which scoped approvals it promotes out of the scoped list.
 * A scoped approval alone never makes an app full access, and a full-access
 * key is listed even beside scoped apps. Scoped rows are then narrowed to
 * this connection by presentSourceApps.
 */
export function classifySourceApps(
  apps: readonly AppAccess[],
  connectionId: string,
  full: readonly FullAccessApp[],
  fullUnknown = false,
  lastReads?: readonly ConnectionRead[]
): SourceAppsData {
  const { rows, promoted } = groupFullAccess(full, [...apps]);
  const scoped = apps.filter((app) => app.state === "reading" && !promoted.has(app.hrefId));
  return { scoped: presentSourceApps(scoped, connectionId, lastReads), full: rows, fullUnknown };
}

/** Read once for the Apps preview and the keep-records choice; null is not a known empty list. */
export async function readSourceApps(connectionId: string, offset: number): Promise<SourceAppsData | null> {
  const [read, inventory, lastReads, full] = await Promise.all([
    readServerData(listAppAccess(), () => true),
    readServerData(loadSourceNames(), () => true),
    readServerData(listAppLastReads(historyRange(offset)), () => true),
    loadFullAccess(),
  ]);
  if (!(read.available && inventory.available) || read.data.has_more) return null;
  if (!inventory.data.has(connectionId)) return null;
  const apps = groupGrantAccessByApp(read.data.data, Date.now(), [], inventory.data);
  // Per-connection history ranks the apps; without it they rank by
  // first_issued_at, never by a merged row's last_read_at.
  return classifySourceApps(apps, connectionId, full.apps, full.incomplete, lastReads.available ? lastReads.data : undefined);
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

export function sourceRemovalAppNames(data: SourceAppsData | null): string[] | null {
  if (!data) return null;
  return [...data.scoped.map(({ app }) => app.name), ...data.full.map((app) => app.name)];
}

export async function SourceApps({ archived = false, connectionId, rows, offset, language }: { archived?: boolean; connectionId: string; rows: Promise<SourceAppsData | null>; offset: number; language: string }) {
  const data = await rows;
  if (data === null) return COULD_NOT_CHECK;
  return <SourceAppRows allowed={data.scoped} full={data.full} fullUnknown={data.fullUnknown} archived={archived} connectionId={connectionId} offset={offset} language={language} />;
}

export function SourceAppsList({ apps, archived = false, connectionId, full = [], fullUnknown = false, lastReads, offset = 0, language }: { apps: AppAccess[]; archived?: boolean; connectionId: string; full?: readonly FullAccessApp[]; fullUnknown?: boolean; lastReads?: readonly ConnectionRead[]; offset?: number; language: string }) {
  const data = classifySourceApps(apps, connectionId, full, fullUnknown, lastReads);
  return <SourceAppRows allowed={data.scoped} full={data.full} fullUnknown={data.fullUnknown} archived={archived} connectionId={connectionId} offset={offset} language={language} />;
}

/**
 * `archived`: the page of an archived entry. Apps approved for it before its data source was removed still read it and
 * are listed. With none, the empty state offers to connect an app: the approval chooser offers an
 * archived entry that holds records.
 */
export function SourceAppRows({ allowed, full = [], fullUnknown = false, archived, connectionId, offset, language }: { allowed: readonly SourceAppRow[]; full?: readonly FullAccessApp[]; fullUnknown?: boolean; archived: boolean; connectionId: string; offset: number; language: string }) {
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
  const connectAnApp = <Link className={buttonClass({ tone: "outlined", className: "rr-g-connect-app" })} href="/connect-an-app">Connect an app</Link>;
  const knownEmpty = allowed.length === 0 && full.length === 0 && !fullUnknown;
  return (
    <>
      <RowGroup label="Apps that can read this">
        {allowed.length ? (
          <>
            {allowed.slice(0, SOURCE_APPS_PREVIEW).map(renderApp)}
            {allowed.length >= SOURCE_APPS_PREVIEW ? (
              <Row href={`/apps?source=${encodeURIComponent(connectionId)}`} label="apps" name={`All ${formatCount(allowed.length, language)} apps`} />
            ) : null}
          </>
        ) : knownEmpty ? (
          <div className="rr-g-stack">
            <p className="rr-g-second">{archived ? NO_APP_CAN_READ : NO_APP_CAN_READ_YET}</p>
            {connectAnApp}
          </div>
        ) : null}
        {fullUnknown ? (
          <p role="alert">
            <StateMark tone="attention">{FULL_ACCESS_UNKNOWN}</StateMark> <TryAgain />
          </p>
        ) : null}
        {fullUnknown && !allowed.length && !full.length ? connectAnApp : null}
      </RowGroup>
      {full.length ? (
        <RowGroup label={FULL_ACCESS}>
          {full.map((app) => (
            <Row
              href={`/apps/${encodeURIComponent(app.approvalId ?? fullAccessDetailId(app.id))}`}
              key={app.approvalId ?? app.id}
              label="app"
              name={app.name}
              second={[`${CAN_READ_EVERYTHING}, so it can read this too`, madeDate(app.tokens[0]?.createdAt ?? "", offset, language)].filter(Boolean).join(" · ")}
            />
          ))}
          {allowed.length ? null : connectAnApp}
        </RowGroup>
      ) : null}
    </>
  );
}
