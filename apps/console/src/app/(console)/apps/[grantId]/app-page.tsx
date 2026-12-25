"use client";
import { SourceName } from "../../../../components/source-name.tsx";
import { navTrail } from "../../components/navigation-trail.ts";
import { appAccessEndLine, appAccessKindLine, appAccessLimitLines, CAN_READ_EVERYTHING, FULL_ACCESS_UNKNOWN, allowedDaysLine, approvedOn, approvedThisApp, connectionName, knownAppPlace, removeConnectionEffect, removeConnectionQuestion } from "../app-access-words.ts";
import { appAccessRemovalReason, type AppAccessRemovalFailure } from "../app-action-words.ts";
import { ARCHIVED_SENTENCE } from "../../lib/source-status-words.ts";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import Link from "next/link";
import { useId, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import { ThingPage } from "../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import { TryAgain } from "../../components/try-again.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { type AppAccess, appActiveConnections, appApprovals, appSourceName, deriveAppReadingView, endingSourceName } from "../app-access.ts";
import { appIdentityDescription, appNameSharedLine, approvalEnd, approvalEndingWords } from "@pdpp/display";
import { compareNames, countWords, formatCount, joinList } from "@pdpp/display/plain-words";
import { relativeTime } from "@pdpp/display/relative-time";
import { personDate, personDateWithYear, personDay, personTime } from "../../history/day-cut.ts";
import { usePersonDate } from "../../history/person-date-context.tsx";
import { RecentReading, recentReadingEmptyLine } from "./recent-reading.tsx";
import { type EarlierRemoval, useAppRemoval } from "./use-app-removal.ts";
import { Button, buttonClass } from "../../components/button.tsx";
import type { EndingDisposition } from "../../lib/ref-client.ts";
import { EndingChoice, type EndingLines } from "../ending-choice.tsx";
import { practiceEnding, practiceEndingReview } from "../practice-ending.ts";
import { CURRENT_ACCESS_STAYS, InlineQuestion, ReviewAppRemoval } from "../remove-access-confirmation.tsx";
import { endAppAccessAction, reviewAppEndingAction } from "../remove-app-action.ts";
import { approvalMoments, statedEndingTerms, type StatedLimit, statedLimits } from "../ending-disposition.ts";
import { type AppConnectionRow, type AppEnding, appEndingLine, unansweredServerEndingLines, unknownAppEndingLines, newestRegistrationReads } from "../app-presentation.ts";
import { EarlierConnections } from "./earlier-connections.tsx";
// The source rows' "…" menu is drawn by the sources stylesheet; a page opened directly (not from Data sources) must load it too.
import "../../sources/sources-view.css";

/** A row that joins many connections lists this many before "Show all". */
export const CONNECTIONS_SHOWN = 3;
/** Data sources shown under "What it can read" before the rest are folded away. */
export const SOURCES_SHOWN = 8;
/** From this many, the group's label says how many there are. */
const SOURCES_COUNTED_FROM = 6;

export const LAST_SOURCE_REMOVED = "The data sources this app could read were removed.";

const EARLIER_DATA = "earlier-data";
const CHOOSE_FOR_DATA = "Choose what happens to it";

type Removal = (choice: EndingDisposition, shown: readonly string[]) => void;

export function AppPage({
  app,
  registrations = [app],
  demo,
  connectionRows = [],
  deletionStatusUnavailable = false,
  endings = [],
  recent,
  fullAccess,
  fullAccessUnknown = false,
}: {
  app: AppAccess;
  /** Every registration shown as this app, its own included: "Last read" is the newest over all of them. */
  registrations?: readonly AppAccess[];
  demo?: string;
  connectionRows?: readonly AppConnectionRow[];
  deletionStatusUnavailable?: boolean;
  endings?: readonly AppEnding[];
  fullAccess?: React.ReactNode;
  fullAccessUnknown?: boolean;
  recent?: Parameters<typeof RecentReading>[0] & { timeZone?: string };
}) {
  const approvalOnly = Boolean(fullAccess) || fullAccessUnknown;
  const keepsFullAccess = fullAccess
    ? `${app.name} keeps its full access.`
    : "Any full access stays in place.";
  const keepsOtherAccess = `${app.name} keeps its other access.`;
  // One verb for every removal. An app that also has full access keeps that, so its label says which access goes.
  const removeLabel = approvalOnly ? "Remove approved access" : "Remove access";
  /** An app that still reads through other access is not said to read nothing new; the answers say what that access changes. */
  const linesWhen = (keeps: string | null): EndingLines | undefined =>
    keeps === null ? undefined : { reads: null, ...(approvalOnly ? { readsAgainThrough: fullAccess ? "its full access" : "any full access it has" } : { leftOutBy: "its other access" }) };
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const hasRecentReading = Boolean(recent?.rows.length || recent?.records?.length || recent?.recordsFailed);
  const offset = recent?.offset ?? app.offset ?? -new Date().getTimezoneOffset();
  const zone = recent?.timeZone ?? offset;
  const { language } = usePersonDate();
  const [shownAt] = useState(() => Date.now());
  const now = recent?.now ?? shownAt;
  const relativeOptions = { language, now, zone };
  // The loader's clock, not the render's: with no clock every date shows its year, so the server and the browser agree.
  const date = (value: string) => recent?.now === undefined ? personDateWithYear(personDay(value, zone), language, true) : personDate(value, zone, language, recent.now);
  const approvedAt = (at: string, beside: readonly string[]) => approvedOn(at, beside, { date, time: (value) => personTime(value, zone, language) });
  // A made-up app has no server to list its access, so the practice page lists what it shows.
  const [reviewEnding] = useState(() => demo ? practiceEndingReview(app) : reviewAppEndingAction);
  const removal = useAppRemoval(
    app.clientIds,
    Boolean(demo),
    demo === "app-remove-question"
      ? "all"
      : demo === "app-source-question"
        ? JSON.stringify(app.sourceAccess[0]?.source)
        : null,
    demo === "app-remove-failed"
  );
  // The place a question about all access was opened in. A refresh while it is open must not move it: it would lose what it says.
  const [allAskedOnTop, setAllAskedOnTop] = useState<boolean | null>(null);
  const projectedClientIds = new Set(connectionRows.map((row) => row.clientId));
  const { reading, visibleRows, showRemoveAll, justRemoved, lastSourceRemoved } = deriveAppReadingView(app, removal.removed);
  // When access ends, in the same words as the Allow bar the person agreed from. Said once when every source the app
  // can read ends at the same time (or none ends); the source rows say the rest.
  const ends = new Set(visibleRows.filter((row) => row.in_force).map((row) => row.expires_at ?? null));
  const [onlyEnd] = ends;
  // The stored moment with its time, in the person's zone and language: a picked day's end is a time of day there.
  const until = reading && ends.size === 1 ? approvalEnd(onlyEnd ?? null, { includeTime: true, language, offsetMinutes: offset, ...(recent?.timeZone ? { timeZone: recent.timeZone } : {}), ...(recent?.now === undefined ? {} : { now: recent.now }) }) : "";
  const endingId = useId();
  const removalOpenerId = `${endingId}-opener`;
  const earlierDataOpenerId = `${endingId}-earlier-data`;
  const returnToOpener = (openerId: string) => () => {
    const row = document.getElementById(openerId)?.nextElementSibling;
    return row?.matches("button") ? row as HTMLElement : row?.querySelector<HTMLElement>("button");
  };
  // Only one confirmation is open at a time. The answer belongs to the question it was given for, and to the
  // permissions the page showed when it was given: a second try sends those, never ones that arrived since.
  const [ending, setEnding] = useState<{ key: string; choice: EndingDisposition; shown: readonly string[] } | null>(null);
  const menuId = (key: string) => `${endingId}-menu-${key}`;
  const confirmation = (
    key: string,
    title: string,
    sentence: string | null,
    submit: Removal | undefined,
    shown: readonly string[],
    label: string,
    cancel: () => void,
    limits: readonly StatedLimit[],
    lines?: EndingLines,
  ) => {
    const choice = ending?.key === key ? ending.choice : null;
    const moments = [...approvalMoments(limits).values()];
    // A question that ends several approvals names them all.
    const effect = [allowedDaysLine(moments, approvedAt, language), sentence].filter(Boolean).join(" ");
    return (
    <InlineQuestion title={title} onCancel={() => { setEnding(null); cancel(); }} returnFocus={() => document.getElementById(menuId(key))}>
      {(close) => <>
      {effect ? <p className="rr-g-second">{effect}</p> : null}
      <EndingChoice
        app={app.name}
        id={`${endingId}-${key}`}
        lines={lines}
        onChange={(next) => setEnding({ key, choice: next, shown })}
        statements={statedEndingTerms(app.name, limits, (at) => `allowed ${approvedAt(at, moments)}`)}
        value={choice}
      />
      <div className="rr-g-buttons">
        <Button
          data-ending-submit=""
          tone="danger"
          disabled={removal.busy || !submit || choice === null}
          onClick={() => ending?.key === key && submit?.(ending.choice, ending.shown)}
        >
          {label}
        </Button>
        <Button tone="outlined" onClick={close}>
          Cancel
        </Button>
      </div>
      </>}
    </InlineQuestion>
    );
  };
  // A new permission arrived: nothing ended, and the person answers again for what the refreshed page shows.
  const answerAgainIfChanged = async (removing: Promise<AppAccessRemovalFailure | null | undefined>) => {
    if (await removing === "changed") setEnding(null);
  };
  const question = (
    key: string,
    title: string,
    sentence: string | null,
    submit: Removal,
    shown: readonly string[],
    label: string,
    limits: readonly StatedLimit[],
    lines?: EndingLines,
  ) =>
    removal.question === key ? confirmation(key, title, sentence, submit, shown, label, () => removal.setQuestion(null), limits, lines) : null;
  /** A second try repeats the answer already given; without one it opens the question again. */
  const retryWith = (key: string, run: Removal) => () => {
    if (ending?.key === key) run(ending.choice, ending.shown);
    else removal.setQuestion(key);
  };
  const removalFailure = (reason: AppAccessRemovalFailure, action?: { retry: () => void; technicalHref: string }) => (
    <div className="rr-g-stack" role="alert">
      <StateMark tone="attention">Access could not be removed.</StateMark>
      <p className="rr-g-second">{appAccessRemovalReason(reason)}</p>
      {action ? (
        <div className="rr-g-buttons">
          <Button tone="outlined" disabled={removal.busy} onClick={action.retry}>
            Try again
          </Button>
          <Link className="underline" href={action.technicalHref}>
            What went wrong
          </Link>
        </div>
      ) : null}
    </div>
  );
  const failure = (source: string, retry: () => void) =>
    removal.error?.source === source ? removalFailure(removal.error.reason, { retry, technicalHref: `/apps/${encodeURIComponent(app.hrefId)}/technical` }) : null;
  /** An earlier registration whose access the person ended here, when nothing new was approved for it since. */
  const removedHere = ({ clientId, activeGrantIds }: AppConnectionRow) => {
    const entry = clientId ? removal.earlierRemovals.get(clientId) : undefined;
    return entry?.status === "removed" && (activeGrantIds === null || activeGrantIds.every((id) => entry.grantIds.includes(id)));
  };
  // The app can have another registration that reads. No removal on this page ends that one as well.
  const otherReading = (except?: string | null) =>
    connectionRows.some((row) => row.otherReading && (!except || row.clientId !== except) && !removedHere(row));
  const readsElsewhere = otherReading();
  /** What stays when all access on this page has ended. */
  const keepsAfterAll = approvalOnly ? keepsFullAccess : readsElsewhere ? keepsOtherAccess : null;
  const earlierDetails = (
    key: string,
    entry: EarlierRemoval | undefined,
    clientId: string | null | undefined,
    sources: readonly string[],
    limits: readonly StatedLimit[],
    action?: { retry: () => void; submit: Removal; shown: readonly string[]; technicalHref: string },
  ) => {
    const otherApproval = connections.some((connection) => connection.clientId !== clientId) || otherReading(clientId);
    const keeps = approvalOnly ? keepsFullAccess : otherApproval ? keepsOtherAccess : null;
    return entry && entry.status !== "removed" ? (
      <>
        {entry.confirmationOpen ? confirmation(
          key,
          "Remove this earlier access?",
          action ? removeConnectionEffect(sources, keeps, language) : approvalOnly ? "This approval is no longer listed." : `${app.name} can’t read your data through it any more.`,
          action?.submit,
          action?.shown ?? [],
          removeLabel,
          removal.cancelEarlier,
          limits,
          linesWhen(keeps),
        ) : null}
        {entry.status === "failed" ? removalFailure(entry.reason, action) : null}
      </>
    ) : null;
  };
  const relativeWhen = (at: string) => relativeTime(at, relativeOptions);
  const latestEnding = app.stoppedAt ? appEndingLine(app.name, relativeWhen(app.stoppedAt), endings) : "";
  const state =
    fullAccess ? <span>{CAN_READ_EVERYTHING}.</span> : app.state === "waiting" ? (
      <>
        <span>{app.name} is waiting for your answer.</span>
        <Link
          className={buttonClass({ tone: "filled" })}
          href={demo ? "/consent?demo=one" : `/apps/approvals/${encodeURIComponent(app.pendingId || app.hrefId)}`}
        >
          Review
        </Link>
      </>
    ) : reading ? (
      <span>
        Can read your data{until ? ` ${until}` : app.since ? ` since ${date(app.since)}` : ""}.
      </span>
    ) : (
      <span>
        {approvalOnly ? "The approval is no longer in place." : `${app.name} can’t read your data${readsElsewhere ? " through this access" : ""} any more.`}
        {justRemoved
          ? ` You ended this access ${relativeTime(now, relativeOptions)}.`
          : latestEnding ? ` ${latestEnding}` : ""}
        {!approvalOnly && readsElsewhere ? ` ${keepsOtherAccess}` : ""}
      </span>
    );
  // When the app last read stands right under the title and leads to what it did.
  const newest = newestRegistrationReads(app, registrations);
  const lastRead = newest.lastRead;
  const lastReader = registrations.find((item) => item.lastRead === lastRead) ?? app;
  const lastReadWords = app.state === "waiting" ? null : lastRead ? (
    <> <Link href={`/activity?app=${encodeURIComponent(lastReader.hrefId)}${demo ? "&demo=app" : ""}`}>Last read {relativeWhen(lastRead)}.</Link></>
  ) : recent && !hasRecentReading ? <> <span>{recentReadingEmptyLine({ ...app, ...newest })}</span></> : null;
  const connections = reading ? appActiveConnections(app).filter((connection) => !removal.removed.includes(`connection:${connection.clientId}`)) : [];
  // A row that joins several registrations lists them, and removes them one by one or all at once.
  const joined = connections.length > 1;
  const local = app.localSignIns === true;
  // Access that ended without the person's answer about the data keeps the question open until they ask for deletion.
  const showEndedData = !demo && !reading && app.state !== "waiting";
  const dataUndecided = showEndedData && endings.some(entry => !entry.deletionAsked && !entry.disposition);
  const dataKept = showEndedData && !dataUndecided && endings.some(entry => entry.disposition === "keep");
  // The same app can be approved again before the person answers, or after "keep". The new approval says nothing about
  // the data from the access that ended, so that question stays here, beside what the app can read now.
  const endedEarlier = !demo && reading ? endings.filter(entry => entry.at !== null && !entry.deletionAsked && entry.serverReason !== "approval_not_completed") : [];
  const earlierUndecided = endedEarlier.some(entry => !entry.disposition);
  const earlierEnding = endedEarlier.map(entry => entry.at ?? "").sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  const earlierKept = !earlierUndecided && endedEarlier.some(entry => entry.disposition === "keep");
  const latestEarlierEnding = earlierEnding ? appEndingLine(app.name, relativeWhen(earlierEnding), endedEarlier) : "";
  // The sentences above name the latest ending only, and none beside full access. The question covers every ending, so the other reasons stand beside it.
  const serverEndings = dataUndecided && !justRemoved ? unansweredServerEndingLines(app.name, relativeWhen, endings, fullAccess ? "" : latestEnding)
    : earlierUndecided ? unansweredServerEndingLines(app.name, relativeWhen, endedEarlier, latestEarlierEnding) : [];
  const otherServerEndings = serverEndings.map((line) => <p className="rr-g-second" key={line}>{line}</p>);
  const removeAllLabel = joined && keepsAfterAll === null ? "Remove all access" : removeLabel;
  // The remove-access question and its failure are one pair, shown by whichever "Remove access" the page draws.
  const removeAllQuestion = (
    <>
      {removal.question === "all" ? (
        <ReviewAppRemoval
          app={app.name}
          clientIds={app.clientIds}
          id={`${endingId}-all`}
          sentence={dataUndecided ? CHOOSE_FOR_DATA : dataKept ? `${approvalEndingWords.askToDelete(app.name)}?` : approvalOnly ? `Remove ${app.name}’s approved access? ${keepsFullAccess}` : readsElsewhere ? `Remove this access? ${keepsOtherAccess}` : `Remove ${joined ? "all of " : ""}${app.name}’s access?`}
          lines={linesWhen(keepsAfterAll)}
          submitLabel={dataUndecided ? "Save answer" : dataKept ? approvalEndingWords.askToDelete(app.name) : removeAllLabel}
          answerEnded={dataUndecided}
          deleteKept={dataKept}
          review={reviewEnding}
          end={demo ? practiceEnding : endAppAccessAction}
          sourceName={(grant) => endingSourceName(app, grant)}
          date={approvedAt}
          onCancel={() => removal.setQuestion(null)}
          returnFocus={returnToOpener(removalOpenerId)}
          onComplete={dataUndecided || dataKept
            ? removal.completeRecordedAnswer
            : () => removal.completeReviewedRemoval(app.sourceAccess.flatMap((source) => source.active_grant_ids))}
        />
      ) : null}
      {demo ? failure("all", () => removal.setQuestion("all")) : null}
    </>
  );
  // A removal prompt in the identity sentence keeps the page-level action beside it.
  // Several sign-ins on this computer keep it below their list, because the sentence is about one of them.
  const removeOnTop = !app.verified && !app.returnsToVerifiedOrigin && !(local && joined);
  const unrecognized = reading && (removal.question === "all" ? allAskedOnTop ?? removeOnTop : removeOnTop);
  const askToRemoveAll = () => {
    setAllAskedOnTop(removeOnTop);
    removal.setQuestion("all");
  };
  const identity = reading ? appIdentityDescription({
    verifiedHost: app.verifiedHost,
    place: knownAppPlace(app.place),
    registeredReturnHost: app.registeredReturnHost ?? null,
    grouped: local && joined,
    returnsToVerifiedOrigin: app.returnsToVerifiedOrigin === true,
    nameGiven: app.nameGiven !== false,
  }) : "";
  const approvals = appApprovals(app, offset);
  const shownSourceName = (source: (typeof visibleRows)[number]) =>
    joinList(source.accountNames ?? [], language) || source.name || appSourceName(source.source) || "Data source";
  const sortedRows = [...visibleRows].sort((a, b) => compareNames(shownSourceName(a), shownSourceName(b)));
  // The connections of a joined or on-this-computer app are its approvals: one line each, so the list of approvals is not drawn twice.
  const approvalsAreConnections = joined || (local && connections.length > 0);
  // "Allowed Dec 9 · 32 data sources · last used 29 minutes ago". The sources are counted, not listed again: "What it can read" lists them.
  // One connection's line counts the rows "What it can read" lists for it, archived entries included:
  // sourceKeys drops rows the inventory filter does not survive, so it can say fewer than the list shows.
  const approvalLine = (connection: (typeof connections)[number], allowed: string) => [
    allowed,
    (connections.length === 1 ? visibleRows.length : connection.sourceKeys.length) > 0 ? countWords(connections.length === 1 ? visibleRows.length : connection.sourceKeys.length, { one: "data source", other: "data sources" }, language) : null,
    connection.lastRead ? `${local ? "last used" : "last read"} ${relativeTime(connection.lastRead, relativeOptions)}` : null,
  ].filter(Boolean).join(" · ");
  const momentsOf = (connection: (typeof connections)[number]) =>
    connection.approvals?.length ? connection.approvals.map((approval) => approval.issued_at) : connection.since ? [connection.since] : [];
  // The only row says how often the owner approved this app, and when last. How many data sources and when it last
  // read are higher on the page, and there is no other row to tell it from.
  const rowWords = (connection: (typeof connections)[number], days: readonly string[]) => {
    const latest = [...momentsOf(connection)].sort((a, b) => Date.parse(b) - Date.parse(a))[0];
    if (connections.length === 1 && latest) {
      const name = approvedThisApp(days.length > 1 ? [...days.slice(0, -1), date(latest)] : days, language);
      return { name, line: `${name}.` };
    }
    const name = connectionName(days, language);
    return { name, line: approvalLine(connection, name) };
  };
  const connectionMoments = connections.flatMap(momentsOf);
  const approvalLabel = (at: string, count: number) =>
    `Allowed ${approvedAt(at, approvals.map((approval) => approval.at))}, ${countWords(count, { one: "data source", other: "data sources" }, language)}`;
  return (
    <ThingPage
      state={<>{state}{lastReadWords}{identity ? <span className="rr-g-second">{identity}</span> : null}{reading && app.sharesName ? <StateMark tone="attention">{appNameSharedLine(app.name)}</StateMark> : null}{unrecognized ? (
        <>
          {removal.question === "all" ? null : (
            <>
              <span id={removalOpenerId} hidden />
              <Button tone="danger" aria-expanded={false} onClick={askToRemoveAll}>
                {removeAllLabel}
              </Button>
            </>
          )}
          {removeAllQuestion}
        </>
      ) : null}</>}
      technical={`/apps/${encodeURIComponent(app.hrefId)}/technical${demo ? `?demo=${encodeURIComponent(demo)}` : ""}`}
      title={app.name}
      trail={navTrail("/apps", { label: app.name })}
    >
      {fullAccessUnknown ? <p role="alert"><StateMark tone="attention">{FULL_ACCESS_UNKNOWN}</StateMark> <TryAgain /></p> : null}
      {app.state !== "waiting" && !reading && keepsAfterAll === null ? (
        <p className="rr-g-second">
          {lastSourceRemoved ? `${LAST_SOURCE_REMOVED} ` : ""}To let it read again, connect it again from {app.name}.
        </p>
      ) : null}
      {deletionStatusUnavailable ? <p className="rr-g-second" role="alert">Couldn’t read the deletion status. <TryAgain /></p> : null}
      {unknownAppEndingLines(app.name, endings).map(words => <p key={words} className="rr-g-second">{words}</p>)}
      {[...new Set(connectionRows
        .filter(row => !row.earlier && row.clientId !== null && app.clientIds.includes(row.clientId))
        .flatMap(row => row.deletionLines ?? []))].map(words =>
          <p key={words} className="rr-g-second">{words}</p>
      )}
      {fullAccess}
      {app.state === "waiting" ? null : (
        <RowGroup label={`${approvalOnly ? "Data covered by the approval" : reading ? "What it can read" : "What it could read"}${visibleRows.length >= SOURCES_COUNTED_FROM ? ` · ${formatCount(visibleRows.length, language)}` : ""}`}>
          {sortedRows.filter((source, index) => {
            const key = JSON.stringify(source.source);
            // A row with a question or a failure open is never folded away.
            return sourcesOpen || index < SOURCES_SHOWN || removal.question === key || removal.error?.source === key;
          }).map((source) => {
            const key = JSON.stringify(source.source);
            const connectionId = source.source.connection_id;
            const retired = recent?.sources.find((candidate) => candidate.id === connectionId)?.setupFailed === true;
            const sourceHref = retired ? undefined : connectionId ? `/data-sources/${encodeURIComponent(connectionId)}` : "/data-sources";
            const name = source.name || appSourceName(source.source) || "Data source";
            const canRead = reading && !local;
            const label = shownSourceName(source);
            const sourceLabel = label.includes(" · ") ? <SourceName value={label} /> : label;
            const otherSources = visibleRows.length > 1;
            const removeSource: Removal = (choice, shown) =>
              void answerAgainIfChanged(removal.remove(key, choice, shown, source.source));
            return (
              <Row
                action={canRead ? (
                  <Menu.Root>
                    <Menu.Trigger aria-label={`More actions for ${name}`} id={menuId(key)} className="rr-s-menu-trigger" type="button">…</Menu.Trigger>
                    <Menu.Portal><Menu.Positioner className="rr-s-menu-positioner" sideOffset={6}><Menu.Popup className="rr-s-menu" finalFocus={() => removal.question !== key}>
                      <Menu.Item className="rr-s-menu__item" onClick={() => removal.setQuestion(key)}>{removeLabel} to {name}</Menu.Item>
                    </Menu.Popup></Menu.Positioner></Menu.Portal>
                  </Menu.Root>
                ) : undefined}
                key={key}
                label="source"
                mark={<ConnectorMark connectorId={source.source.connector_id || source.source.id} name={name} />}
                name={sourceHref ? <Link href={sourceHref}>{sourceLabel}</Link> : sourceLabel}
                second={[
                  // An archived entry: this app's grant names a data source that was removed, and the server still
                  // returns its saved records to it (test/people-archived-source-app-reads.test.ts).
                  source.archived ? ARCHIVED_SENTENCE : "",
                  [appAccessKindLine(source, language), reading && source.in_force && (source.short_lived || ends.size > 1) ? appAccessEndLine(source.expires_at, { offset, timeZone: recent?.timeZone }, language, recent?.now) : ""].filter(Boolean).join(" · "),
                ].filter(Boolean).join(" ")}
              >
                {appAccessLimitLines(source, language).map((line) => <p className="rr-g-second" key={line}>{line}</p>)}
                {question(
                  key,
                  `Remove ${app.name}’s ${approvalOnly ? "approved " : ""}access to ${name}?`,
                  keepsAfterAll ?? (otherSources ? keepsOtherAccess : null),
                  removeSource,
                  source.grant_ids,
                  removeLabel,
                  statedLimits(name, source),
                  keepsAfterAll ? linesWhen(keepsAfterAll) : { reads: `It can’t read anything new from ${name}.`, ...(otherSources && { stays: "its other access" }) }
                )}
                {failure(key, retryWith(key, removeSource))}
              </Row>
            );
          })}
          {visibleRows.length > SOURCES_SHOWN ? (
            <Row
              expanded={sourcesOpen}
              name={sourcesOpen ? "Show fewer" : `Show all ${formatCount(visibleRows.length, language)}`}
              onClick={() => setSourcesOpen(!sourcesOpen)}
            />
          ) : null}
        </RowGroup>
      )}
      {approvalsAreConnections ? (
        <RowGroup label="Approvals">
          {(connectionsOpen ? connections : connections.slice(0, CONNECTIONS_SHOWN)).map((connection) => {
            const key = `connection:${connection.clientId}`;
            const days = momentsOf(connection).map((at) => approvedAt(at, connectionMoments));
            const { name, line } = rowWords(connection, days);
            const shown = connection.allGrantIds ?? connection.grantIds;
            const removeApproval: Removal = (choice, seen) =>
              void answerAgainIfChanged(removal.remove(key, choice, seen, undefined, [connection.clientId]));
            const keeps = keepsAfterAll ?? (joined ? keepsOtherAccess : null);
            return (
              <Row
                action={
                  <Menu.Root>
                    <Menu.Trigger aria-label={`More actions for ${name}`} id={menuId(key)} className="rr-s-menu-trigger" type="button">…</Menu.Trigger>
                    <Menu.Portal><Menu.Positioner className="rr-s-menu-positioner" sideOffset={6}><Menu.Popup className="rr-s-menu" finalFocus={() => removal.question !== key}>
                      <Menu.Item aria-label={`${removeLabel}: ${name}`} className="rr-s-menu__item" onClick={() => removal.setQuestion(key)}>{removeLabel}</Menu.Item>
                    </Menu.Popup></Menu.Positioner></Menu.Portal>
                  </Menu.Root>
                }
                key={key}
                label="connection"
                name={line}
              >
                {question(
                  key,
                  removeConnectionQuestion(app.name, days, language),
                  removeConnectionEffect(connection.sources, keeps, language),
                  removeApproval,
                  shown,
                  removeLabel,
                  connection.limits ?? [],
                  linesWhen(keeps)
                )}
                {failure(key, retryWith(key, removeApproval))}
              </Row>
            );
          })}
          {connections.length > CONNECTIONS_SHOWN ? (
            <Row
              expanded={connectionsOpen}
              name={connectionsOpen ? "Show fewer" : `Show all ${formatCount(connections.length, language)}`}
              onClick={() => setConnectionsOpen(!connectionsOpen)}
            />
          ) : null}
        </RowGroup>
      ) : null}
      {approvals.length > 1 && !approvalsAreConnections ? (
        <RowGroup label="Approvals">
          {(approvalsOpen ? approvals : approvals.slice(0, 1)).map((approval) => (
            <Row key={approval.id} label="approval" name={approvalLabel(approval.at, approval.sourceCount)} />
          ))}
          {approvals.length > 1 ? (
            <Row
              expanded={approvalsOpen}
              name={approvalsOpen ? "Hide earlier approvals" : countWords(approvals.length - 1, { one: "earlier approval", other: "earlier approvals" }, language)}
              onClick={() => setApprovalsOpen(!approvalsOpen)}
            />
          ) : null}
        </RowGroup>
      ) : null}
      {recent && hasRecentReading ? <RecentReading {...recent} app={app} demo={demo} /> : null}
      {earlierUndecided || earlierKept ? (
        <RowGroup label="Data from earlier access">
          {earlierKept ? <p className="rr-g-second">{approvalEndingWords.kept(app.name)}</p> : null}
          <p className="rr-g-second">{latestEarlierEnding ? `${latestEarlierEnding} ` : ""}What {app.name} can read now does not change.</p>
          {otherServerEndings}
          <span id={earlierDataOpenerId} hidden />
          {removal.question === EARLIER_DATA ? (
            <ReviewAppRemoval
              app={app.name}
              clientIds={app.clientIds}
              id={`${endingId}-${EARLIER_DATA}`}
              sentence={earlierUndecided ? CHOOSE_FOR_DATA : `${approvalEndingWords.askToDelete(app.name)}?`}
              lines={CURRENT_ACCESS_STAYS}
              submitLabel={earlierUndecided ? "Save answer" : approvalEndingWords.askToDelete(app.name)}
              answerEnded={earlierUndecided}
              deleteKept={earlierKept}
              review={reviewAppEndingAction}
              end={endAppAccessAction}
              sourceName={(grant) => endingSourceName(app, grant)}
              date={approvedAt}
              onCancel={() => removal.setQuestion(null)}
              returnFocus={returnToOpener(earlierDataOpenerId)}
              onComplete={removal.completeRecordedAnswer}
            />
          ) : (
            <Row label="action" name={earlierKept ? approvalEndingWords.askToDelete(app.name) : CHOOSE_FOR_DATA} onClick={() => removal.setQuestion(EARLIER_DATA)} />
          )}
        </RowGroup>
      ) : null}
      {dataUndecided || dataKept ? (
        <RowGroup label="Data it already has">
          {dataKept && !endings.some(entry => entry.at === null && entry.disposition === "keep" && !entry.deletionAsked) ? <p className="rr-g-second">{approvalEndingWords.kept(app.name)}</p> : null}
          {otherServerEndings}
          <span id={removalOpenerId} hidden />
          {removal.question === "all" ? removeAllQuestion : (
            <Row label="action" name={dataKept ? approvalEndingWords.askToDelete(app.name) : CHOOSE_FOR_DATA} onClick={() => removal.setQuestion("all")} />
          )}
        </RowGroup>
      ) : null}
      {showRemoveAll && !unrecognized ? (
        <RowGroup label="Remove">
          {removal.question === "all" ? removeAllQuestion : (
            <>
              <span id={removalOpenerId} hidden />
              <Row label="action" name={removeAllLabel} onClick={askToRemoveAll} tone="danger">
                {removeAllQuestion}
              </Row>
            </>
          )}
        </RowGroup>
      ) : null}
      <EarlierConnections label={!reading && readsElsewhere ? "Other connections" : undefined} rows={[
        ...connectionRows.flatMap((row) => {
          const { clientId, activeGrantIds, href, words, technicalHref, sources } = row;
          const entry = clientId ? removal.earlierRemovals.get(clientId) : undefined;
          const removed = removedHere(row);
          // When this page's own access has ended, the registration that still reads stays on the page.
          if (!row.earlier && !(row.otherReading && !reading) && !removed && (!entry || entry.status === "removed")) return [];
          const submit = clientId && activeGrantIds && !removed
            ? (choice: EndingDisposition, seen: readonly string[]) => void answerAgainIfChanged(removal.removeEarlier(clientId, choice, words, activeGrantIds, seen))
            : undefined;
          const endingKey = `earlier:${clientId ?? href}`;
          const retry = submit && clientId
            ? () => { if (ending?.key === endingKey) submit(ending.choice, ending.shown); else removal.confirmEarlier(clientId, words); }
            : undefined;
          return [{
            key: clientId ?? href,
            words,
            href,
            action: row.earlier && submit && clientId ? (
              <Button aria-label={`${removeLabel}: ${words}`} aria-expanded={entry?.status !== "removed" && entry?.confirmationOpen === true} disabled={removal.busy} onClick={() => removal.confirmEarlier(clientId, words)} tone="outlined">
                {removeLabel}
              </Button>
            ) : undefined,
            details: <>
              {(row.deletionLines ?? []).map(words => <p key={words} className="rr-g-second">{words}</p>)}
              {earlierDetails(endingKey, entry, clientId, sources, row.limits, retry && submit ? { retry, submit, shown: row.shownGrantIds, technicalHref } : undefined)}
            </>,
          }];
        }),
        ...[...removal.earlierRemovals].flatMap(([clientId, entry]) =>
          entry.status !== "removed" && (entry.confirmationOpen || entry.status === "failed") &&
          !projectedClientIds.has(clientId)
            ? [{ key: clientId, words: entry.words, details: earlierDetails(`earlier:${clientId}`, entry, clientId, [], []) }]
            : []),
      ]} />
    </ThingPage>
  );
}
