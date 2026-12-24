"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { countWords, formatCount, joinList } from "@pdpp/display/plain-words";
import type { PersonClock } from "../history/day-cut.ts";
import { Text } from "@pdpp/brand-react";
import Link from "next/link";
import { FilterBox } from "../components/filter-box.tsx";
import { StateMark } from "../components/state-mark.tsx";
import { Row, RowGroup, RowGroups, type ListGroupData } from "../components/row.tsx";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { approvalEachApp } from "@pdpp/display";
import type { EndingDisposition } from "../lib/ref-client.ts";
import { EndingChoice } from "./ending-choice.tsx";
import { endingRetention } from "./ending-disposition.ts";
import type { AppAccess } from "./app-access.ts";
import { NO_APP_CAN_READ_YET } from "./app-access-words.ts";
import { AppAccessList, MAX_STOPPED_SHOWN } from "./app-access-list.tsx";
import { presentAppRegistrations } from "./app-presentation.ts";
import { sortAppsByRecentReading } from "./app-rows.tsx";
import { removeAppAction } from "./remove-app-action.ts";
import { type AppAccessRemovalFailure, NEW_ACCESS_ARRIVED } from "./app-action-words.ts";
import { appSourceCount, removeUnusedApps, unusedApps } from "./unused-apps.ts";
import { Button, buttonClass } from "../components/button.tsx";

/** The Apps page narrowed to one data source (the source page's "All N apps" link): only its apps, all shown. */
export function AppsForSource({
  apps,
  clock,
  language,
  demo,
  fullAccess,
  fullAccessKnown,
  now,
  sourceName,
}: {
  apps: AppAccess[];
  clock?: PersonClock | null;
  language: string;
  demo?: string;
  fullAccess: ListGroupData;
  fullAccessKnown: boolean;
  now: number;
  sourceName: string;
}) {
  const presentation = new Map(presentAppRegistrations(apps).map((row) => [row.hrefId, row]));
  const appRows = apps.filter((app) => presentation.has(app.hrefId));
  return (
    <>
      <RowGroup action={<Link href="/apps">Show all apps</Link>} label={`Apps that can read ${sourceName}`}>
        {apps.length ? (
          <AppAccessList apps={sortAppsByRecentReading(appRows)} clock={clock} demo={demo} language={language} now={now} presentation={presentation} />
        ) : fullAccessKnown && !fullAccess.rows.length ? (
          <ConnectAppEmptyState />
        ) : null}
      </RowGroup>
      {fullAccess.rows.length ? <RowGroups groups={[fullAccess]} /> : null}
    </>
  );
}

function ConnectAppEmptyState() {
  return (
    <div className="rr-g-stack" data-empty-apps-action="">
      <p className="rr-g-second">{NO_APP_CAN_READ_YET}</p>
      <Link className={buttonClass({ tone: "outlined" })} href="/connect-an-app">Connect an app</Link>
    </div>
  );
}

export function AppsGroups({
  apps,
  clock,
  language,
  demo,
  fullAccess,
  fullAccessKnown = true,
  now,
  showUnused = true,
  waiting,
}: {
  apps: AppAccess[];
  clock?: PersonClock | null;
  language: string;
  /** The Full access keys, drawn under the filter so one box searches every group. */
  fullAccess?: ListGroupData;
  fullAccessKnown?: boolean;
  demo?: string;
  now: number;
  showUnused?: boolean;
  waiting?: { name: string; place: string; node: React.ReactNode }[];
}) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [foldOpen, setFoldOpen] = useState(false);
  const [stoppedOpen, setStoppedOpen] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [answer, setAnswer] = useState<{ choice: EndingDisposition; apps: string; shown: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string[]>([]);
  const [failedReason, setFailedReason] = useState<AppAccessRemovalFailure | null>(null);
  const [removed, setRemoved] = useState<string[]>([]);
  const reading = apps.filter((app) => app.state === "reading" && !removed.includes(app.hrefId));
  const unused = showUnused ? unusedApps(reading, now) : [];
  const view = presentAppRegistrations(reading);
  const displayById = new Map(view.map((entry) => [entry.hrefId, entry]));
  const unusedIds = new Set(unused.map((app) => app.hrefId));
  const activeView = reading.filter((app) => displayById.has(app.hrefId));
  const recent = sortAppsByRecentReading(activeView.filter((app) => {
    const item = displayById.get(app.hrefId);
    return !unusedIds.has(app.hrefId) || item?.earlier.some(({ hrefId }) => !unusedIds.has(hrefId));
  }));
  const displayedUnused = sortAppsByRecentReading(activeView.filter((app) => !recent.includes(app)));
  const sortedUnused = sortAppsByRecentReading(unused);
  const filtering = query.trim() !== "";
  const foldShown = foldOpen || filtering || recent.length === 0;
  const matches = (app: AppAccess, filter: string) => `${app.name} ${app.place}`.toLowerCase().includes(filter.trim().toLowerCase());
  const visibleUnused = sortedUnused.filter((app) => matches(app, query));
  const chosen = visibleUnused.filter((app) => selected.includes(app.hrefId)).sort((a,b) => (a.since || "").localeCompare(b.since || ""));
  // The keep-or-delete answer belongs to the exact registrations it was asked about, also after a refresh.
  const asked = JSON.stringify(chosen.map((app) => app.clientIds));
  const ending = answer?.apps === asked ? answer.choice : null;
  function closeConfirm() {
    setConfirm(false);
    setAnswer(null);
  }
  function select(next: (previous: string[]) => string[]) {
    setSelected(next);
    closeConfirm();
  }
  function filterApps(next: string) {
    const visibleIds = new Set(unused.filter((app) => matches(app, next)).map((app) => app.hrefId));
    setQuery(next);
    select((previous) => previous.filter((id) => visibleIds.has(id)));
  }
  const activeIdentities = new Set(reading.flatMap((app) => app.presentationIdentity ? [app.presentationIdentity] : []));
  const stoppedCandidates = apps.filter((app) =>
    (app.state === "stopped" || removed.includes(app.hrefId)) &&
    (!app.presentationIdentity || !activeIdentities.has(app.presentationIdentity))
  );
  const stoppedView = presentAppRegistrations(stoppedCandidates);
  const stoppedIds = new Set(stoppedView.map(({ hrefId }) => hrefId));
  // The stopped rows are grouped too, so their search must cover every registration of the group.
  const stoppedById = new Map(stoppedView.map((entry) => [entry.hrefId, entry] as const));
  const stopped = stoppedCandidates
    .filter(({ hrefId }) => stoppedIds.has(hrefId))
    .sort((a, b) => (b.stoppedAt || "").localeCompare(a.stoppedAt || ""));
  async function remove() {
    if (answer === null || ending === null) return;
    setBusy(true);
    setFailed([]);
    try {
      const result = await removeUnusedApps(chosen, ending, answer.shown, demo ? () => Promise.resolve({ ok: true, message: null }) : removeAppAction);
      setFailed(result.failedNames);
      const reason = "failureReason" in result ? result.failureReason ?? null : null;
      setFailedReason(reason);
      // A new permission arrived: the person answers again for what the refreshed list shows.
      if (reason === "changed") setAnswer(null);
      if (result.ok) {
        closeConfirm();
        setRemoved((previous) => [...previous, ...chosen.map((app) => app.hrefId)]);
      }
      if (!demo) {
        router.refresh();
      }
    } catch {
      setFailed(chosen.map((app) => app.name));
      setFailedReason("unknown");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {apps.length + (fullAccess?.rows.length ?? 0) > 10 ? (
        <FilterBox id="apps-filter" label="Find an app" onChange={filterApps} placeholder="Find an app" value={query} />
      ) : null}
      {fullAccess ? <RowGroups groups={[{ ...fullAccess, rows: fullAccess.rows.filter(row => `${row.title} ${row.second ?? ""}`.toLowerCase().includes(query.trim().toLowerCase())) }]} /> : null}
      {waiting?.length ? (
        <RowGroup id="pending-approvals" label="Waiting for you">
          {waiting
            .filter((row) => `${row.name} ${row.place}`.toLowerCase().includes(query.trim().toLowerCase()))
            .map((row, index) => (
              <div key={index}>{row.node}</div>
            ))}
        </RowGroup>
      ) : null}
      {reading.length ? (
        <>
          {recent.length || !unused.length ? (
            <RowGroup
              label={`Can read your data${activeView.length > 5 ? ` · ${formatCount(activeView.length, language)}` : ""}`}
            >
              <AppAccessList apps={recent} presentation={displayById} clock={clock} demo={demo} language={language} now={now} query={query} />
            </RowGroup>
          ) : null}
          {unused.length ? (
            <>
              {recent.length ? (
                <RowGroup>
                  <Row
                    expanded={foldShown}
                    name={countWords(unused.length, { one: "app that has not read lately", other: "apps that have not read lately" }, language)}
                    onClick={() => setFoldOpen(!foldOpen)}
                  />
                </RowGroup>
              ) : null}
              {foldShown ? (
                <RowGroup note="Don’t recognize an app, or no longer use it? Remove its access. You choose what happens to the data it already has.">
                  {choosing ? <div className="rr-g-buttons">
                    <Button tone="outlined" onClick={() => select(() => visibleUnused.map(app=>app.hrefId))}>Tick all</Button>
                    <Button tone="outlined" onClick={() => {setChoosing(false);select(() => []);}}>Cancel</Button>
                    <Button tone="danger" disabled={!chosen.length || busy || confirm} onClick={() => setConfirm(true)}>Remove access for {formatCount(chosen.length, language)} apps</Button>
                  </div> : <Button tone="outlined" onClick={() => { setChoosing(true); select(() => []); }}>Choose apps to remove</Button>}
                  {confirm ? (
                    <div
                      aria-label="Remove unused apps"
                      className="rr-g-stack"
                      role="alertdialog"
                    >
                      <Text as="p">Remove access for {formatCount(chosen.length, language)} apps?</Text>
                      <ul>{chosen.map(app=><li key={app.hrefId}>{app.name}{app.place && app.place !== "no address given" ? ` · ${app.place}` : ""} · {countWords(appSourceCount(app), { one: "data source", other: "data sources" }, language)}</li>)}</ul>
                      <EndingChoice
                        app={approvalEachApp}
                        id="remove-unused"
                        retention={chosen.flatMap((app) => endingRetention(app.name, app.sourceAccess))}
                        onChange={(choice) => setAnswer({ apps: asked, choice, shown: chosen.flatMap((app) => app.grantIds) })}
                        value={ending}
                      />
                      <Button data-ending-submit="" tone="danger" disabled={busy || ending === null} onClick={remove}>
                        Remove access for {formatCount(chosen.length, language)} apps
                      </Button>
                      <Button tone="outlined" disabled={busy} onClick={closeConfirm}>
                        Cancel
                      </Button>
                    </div>
                  ) : null}
                  {failed.length ? (
                    <div className="rr-g-stack" role="alert">
                      <StateMark tone="attention">Access could not be removed for {joinList(failed, language)}.</StateMark>
                      {failedReason === "changed" ? <p className="rr-g-second">{NEW_ACCESS_ARRIVED}</p> : null}
                      <Button tone="outlined" disabled={busy} onClick={() => setConfirm(true)}>
                        Try again
                      </Button>
                    </div>
                  ) : null}
                  {choosing ? visibleUnused.map(app=><Row control={<input aria-label={`Remove ${app.name}`} checked={selected.includes(app.hrefId)} id={`remove-${app.hrefId}`} onChange={event=>{const {checked}=event.target;select(previous=>checked?[...previous,app.hrefId]:previous.filter(id=>id!==app.hrefId));}} type="checkbox" value={app.hrefId} />} htmlFor={`remove-${app.hrefId}`} key={app.hrefId} name={`${app.name}${app.place && app.place !== "no address given" ? ` · ${app.place}` : ""}`} />) : <AppAccessList apps={displayedUnused} presentation={displayById} clock={clock} demo={demo} language={language} now={now} query={query} />}
                </RowGroup>
              ) : null}
            </>
          ) : null}
        </>
      ) : fullAccessKnown && !fullAccess?.rows.length ? (
        <RowGroup>
          <ConnectAppEmptyState />
        </RowGroup>
      ) : null}
      {stopped.length ? (
        <RowGroup>
          <Row
            expanded={stoppedOpen || filtering}
            name={`${countWords(stopped.length, fullAccessKnown
              ? { one: "app no longer has access", other: "apps no longer have access" }
              : { one: "ended approval", other: "ended approvals" }, language)}${stopped.length > MAX_STOPPED_SHOWN ? ` · newest ${formatCount(MAX_STOPPED_SHOWN, language)} shown` : ""}`}
            onClick={() => setStoppedOpen(!stoppedOpen)}
          />
          {stoppedOpen || filtering ? <AppAccessList apps={stopped} presentation={stoppedById} demo={demo} language={language} now={now} query={query} stopped /> : null}
        </RowGroup>
      ) : null}
    </>
  );
}
