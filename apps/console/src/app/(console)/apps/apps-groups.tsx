"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { countWords, formatCount } from "@pdpp/display/plain-words";
import { type PersonClock, personDate, personTime } from "../history/day-cut.ts";
import { usePersonDate } from "../history/person-date-context.tsx";
import Link from "next/link";
import { FilterBox } from "../components/filter-box.tsx";
import { Row, RowGroup, RowGroups, type ListGroupData } from "../components/row.tsx";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { approvalEachApp } from "@pdpp/display";
import type { EndAccessInput } from "../lib/ref-client.ts";
import { type AppAccess, endingSourceName } from "./app-access.ts";
import { approvedOn, NO_APP_CAN_READ_YET } from "./app-access-words.ts";
import { AppAccessList, MAX_STOPPED_SHOWN } from "./app-access-list.tsx";
import { presentAppRegistrations } from "./app-presentation.ts";
import { sortAppsByRecentReading } from "./app-rows.tsx";
import { practiceEnding, practiceEndingReview } from "./practice-ending.ts";
import { ReviewAppRemoval } from "./remove-access-confirmation.tsx";
import { endAppAccessAction, reviewAppEndingAction } from "./remove-app-action.ts";
import { unusedApps } from "./unused-apps.ts";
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
  registrations = apps,
}: {
  apps: AppAccess[];
  clock?: PersonClock | null;
  language: string;
  demo?: string;
  fullAccess: ListGroupData;
  fullAccessKnown: boolean;
  now: number;
  sourceName: string;
  /** Every registration that can read this source, for "Last read". */
  registrations?: readonly AppAccess[];
}) {
  const presentation = new Map(presentAppRegistrations(apps, registrations).map((row) => [row.hrefId, row]));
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

const appLabel = (app: AppAccess) => `${app.name}${app.place && app.place !== "no address given" ? ` · ${app.place}` : ""}`;

const activeGrants = (app: AppAccess) => app.sourceAccess.flatMap((source) => source.active_grant_ids);

/** Made-up apps have no server to list their access, so the practice page lists what it shows. */
const practiceReview = (apps: readonly AppAccess[]) => async (clientId: string) => {
  const app = apps.find(({ clientIds }) => clientIds.includes(clientId));
  return app ? practiceEndingReview(app)(clientId) : { grants: [] };
};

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
  registrations = apps,
}: {
  apps: AppAccess[];
  /** Every registration the person may see, including ones this list does not draw, for "Last read". */
  registrations?: readonly AppAccess[];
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
  // The question keeps the apps it was opened for: a refresh of the list does not change what the person answers about.
  const [asked, setAsked] = useState<{ apps: AppAccess[]; keeping: ReadonlySet<string>; label: string; review: typeof reviewAppEndingAction } | null>(null);
  const removing = useRef(false);
  const removeButton = useRef<HTMLButtonElement>(null);
  const { language: dateLanguage, zone } = usePersonDate();
  // What was removed here, by app, with the permissions that ended: an app approved again since then reads again.
  const [removed, setRemoved] = useState<ReadonlyMap<string, readonly string[]>>(new Map());
  const removedHere = (app: AppAccess) => {
    const ended = removed.get(app.hrefId);
    return ended !== undefined && activeGrants(app).every((id) => ended.includes(id));
  };
  const reading = apps.filter((app) => app.state === "reading" && !removedHere(app));
  const unused = showUnused ? unusedApps(reading, now, registrations) : [];
  const view = presentAppRegistrations(reading, registrations);
  const displayById = new Map(view.map((entry) => [entry.hrefId, entry]));
  const unusedIds = new Set(unused.map((app) => app.hrefId));
  const activeView = reading.filter((app) => displayById.has(app.hrefId));
  const recent = sortAppsByRecentReading(activeView.filter((app) => {
    const item = displayById.get(app.hrefId);
    return !unusedIds.has(app.hrefId) || item?.earlier.some(({ hrefId }) => !unusedIds.has(hrefId));
  }));
  const displayedUnused = sortAppsByRecentReading(activeView.filter((app) => !recent.includes(app)));
  const sortedUnused = sortAppsByRecentReading(unused);
  // The fold counts the apps it draws. An older approval of an app that read lately is not an app that has not read.
  const foldName = displayedUnused.length
    ? countWords(displayedUnused.length, { one: "more app, not read in 30 days", other: "more apps, not read in 30 days" }, language)
    : countWords(unused.length, { one: "older approval, not used in 30 days", other: "older approvals, not used in 30 days" }, language);
  const filtering = query.trim() !== "";
  const foldShown = foldOpen || filtering || recent.length === 0;
  const matches = (app: AppAccess, filter: string) => `${app.name} ${app.place}`.toLowerCase().includes(filter.trim().toLowerCase());
  const visibleUnused = sortedUnused.filter((app) => matches(app, query));
  const chosen = visibleUnused.filter((app) => selected.includes(app.hrefId)).sort((a,b) => (a.since || "").localeCompare(b.since || ""));
  const removeLabel = (count: number) => `Remove access for ${countWords(count, { one: "app", other: "apps" }, language)}`;
  const removeChosen = removeLabel(chosen.length);
  /** The chosen apps that still read through another registration, one that is not chosen. */
  const keepingAccess = (ending: readonly AppAccess[]) => new Set(ending
    .filter(({ presentationIdentity }) => presentationIdentity && reading.some((other) => other.presentationIdentity === presentationIdentity && !ending.includes(other)))
    .map(({ hrefId }) => hrefId));
  /** Another choice of apps closes the question, but not while access is ending: the person must see how that went. */
  function closeQuestion() {
    if (!removing.current) setAsked(null);
  }
  async function end(input: EndAccessInput) {
    removing.current = true;
    try {
      return await (demo ? practiceEnding() : endAppAccessAction(input));
    } finally {
      removing.current = false;
    }
  }
  function select(next: (previous: string[]) => string[]) {
    setSelected(next);
    closeQuestion();
  }
  function filterApps(next: string) {
    const visibleIds = new Set(unused.filter((app) => matches(app, next)).map((app) => app.hrefId));
    setQuery(next);
    select((previous) => previous.filter((id) => visibleIds.has(id)));
  }
  const activeIdentities = new Set(reading.flatMap((app) => app.presentationIdentity ? [app.presentationIdentity] : []));
  const stoppedCandidates = apps.filter((app) =>
    (app.state === "stopped" || removedHere(app)) &&
    (!app.presentationIdentity || !activeIdentities.has(app.presentationIdentity))
  );
  const stoppedView = presentAppRegistrations(stoppedCandidates, registrations);
  const stoppedIds = new Set(stoppedView.map(({ hrefId }) => hrefId));
  // The stopped rows are grouped too, so their search must cover every registration of the group.
  const stoppedById = new Map(stoppedView.map((entry) => [entry.hrefId, entry] as const));
  const stopped = stoppedCandidates
    .filter(({ hrefId }) => stoppedIds.has(hrefId))
    .sort((a, b) => (b.stoppedAt || "").localeCompare(a.stoppedAt || ""));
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
              <AppAccessList apps={recent} listed={activeView} presentation={displayById} clock={clock} demo={demo} language={language} now={now} query={query} />
            </RowGroup>
          ) : null}
          {unused.length ? (
            <>
              {recent.length ? (
                <RowGroup>
                  <Row
                    expanded={foldShown}
                    name={foldName}
                    onClick={() => setFoldOpen(!foldOpen)}
                  />
                </RowGroup>
              ) : null}
              {foldShown ? (
                <RowGroup note="Don’t recognize an app, or no longer use it? Remove its access. You choose what happens to the data it already has.">
                  {choosing ? <div className="rr-g-buttons">
                    <Button tone="outlined" onClick={() => select(() => visibleUnused.map(app=>app.hrefId))}>Tick all</Button>
                    <Button tone="outlined" onClick={() => {setChoosing(false);select(() => []);}}>Cancel</Button>
                    <Button tone="danger" ref={removeButton} disabled={!chosen.length || asked !== null} onClick={() => setAsked({ apps: chosen, keeping: keepingAccess(chosen), label: removeChosen, review: demo ? practiceReview(chosen) : reviewAppEndingAction })}>{removeChosen}</Button>
                  </div> : <Button tone="outlined" onClick={() => { setChoosing(true); select(() => []); }}>Remove access for several apps</Button>}
                  {asked ? (
                    <ReviewAppRemoval
                      app={asked.apps.length === 1 && asked.apps[0] ? asked.apps[0].name : approvalEachApp}
                      apps={asked.apps.map((app) => ({ name: app.name, label: appLabel(app), clientIds: app.clientIds, ...(asked.keeping.has(app.hrefId) && { keeps: `${app.name} keeps its other access.` }) }))}
                      lines={asked.keeping.size ? { reads: null, leftOutBy: "any other access" } : undefined}
                      clientIds={asked.apps.flatMap((app) => app.clientIds)}
                      id="remove-unused"
                      sentence={`${asked.label}?`}
                      submitLabel={asked.label}
                      countedLabel={removeLabel}
                      review={asked.review}
                      end={end}
                      sourceName={(grant, clientId) => endingSourceName(asked.apps.find((app) => app.clientIds.includes(clientId)), grant)}
                      date={(at, beside) => approvedOn(at, beside, {
                        date: (value) => personDate(value, zone, dateLanguage, now),
                        time: (value) => personTime(value, zone, dateLanguage),
                      })}
                      onCancel={closeQuestion}
                      onComplete={() => {
                        setRemoved((previous) => new Map([...previous, ...asked.apps.map((app) => [app.hrefId, activeGrants(app)] as const)]));
                        setAsked(null);
                        if (!demo) router.refresh();
                      }}
                      returnFocus={() => removeButton.current}
                    />
                  ) : null}
                  {choosing ? visibleUnused.map(app=><Row control={<input aria-label={`Remove access for ${app.name}`} checked={selected.includes(app.hrefId)} id={`remove-${app.hrefId}`} onChange={event=>{const {checked}=event.target;select(previous=>checked?[...previous,app.hrefId]:previous.filter(id=>id!==app.hrefId));}} type="checkbox" value={app.hrefId} />} htmlFor={`remove-${app.hrefId}`} key={app.hrefId} name={appLabel(app)} />) : <AppAccessList apps={displayedUnused} listed={activeView} presentation={displayById} clock={clock} demo={demo} language={language} now={now} query={query} />}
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
