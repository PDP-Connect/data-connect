"use client";
import { navTrail } from "../../components/navigation-trail.ts";
import { APP_UNCONFIRMED, appAccessEndLine, appAccessKindLine, appNameSharedLine, appOriginLine, appOriginUnconfirmedLine } from "../app-access-words.ts";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import Link from "next/link";
import { useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import { ThingPage } from "../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { type AppAccess, appActiveConnections, appApprovals, appSourceName, deriveAppReadingView, formatAppLastRead } from "../app-access.ts";
import { approvalEnd } from "@pdpp/display";
import { personDate, personDateWithYear, personDay } from "../../history/day-cut.ts";
import { usePersonDate } from "../../history/person-date-context.tsx";
import { RecentReading, recentReadingEmptyLine } from "./recent-reading.tsx";
import { useAppRemoval } from "./use-app-removal.ts";
import { Button, buttonClass } from "../../components/button.tsx";
import { earlierRegistrationKey, earlierRowKey, earlierRowsAfterRemoval } from "../app-presentation.ts";
import { EarlierConnections } from "./earlier-connections.tsx";
// The source rows' "…" menu is drawn by the sources stylesheet; a page opened directly (not from Data sources) must load it too.
import "../../sources/sources-view.css";

/** A row that joins many connections lists this many before "Show all". */
export const CONNECTIONS_SHOWN = 3;

export const LAST_SOURCE_REMOVED = "The data sources this app could read were removed.";

export function AppPage({
  app,
  demo,
  earlier = [],
  recent,
  hasSeparateAccess = false,
}: {
  app: AppAccess;
  demo?: string;
  earlier?: readonly { readonly rowId: string; readonly words: string; readonly href: string; readonly technicalHref: string; readonly clientId: string | null; readonly grantIds: readonly string[] }[];
  hasSeparateAccess?: boolean;
  recent?: Parameters<typeof RecentReading>[0] & { timeZone?: string };
}) {
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const hasRecentReading = Boolean(recent?.rows.length || recent?.records?.length || recent?.recordsFailed);
  const offset = recent?.offset ?? app.offset ?? -new Date().getTimezoneOffset();
  const zone = recent?.timeZone ?? offset;
  const { language } = usePersonDate();
  // The loader's clock, not the render's: with no clock every date shows its year, so the server and the browser agree.
  const date = (value: string) => recent?.now === undefined ? personDateWithYear(personDay(value, zone), language, true) : personDate(value, zone, language, recent.now);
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
  const { reading, visibleRows, showRemoveAll, justRemoved, lastSourceRemoved } = deriveAppReadingView(app, removal.removed);
  // When access ends, in the same words as the Allow bar the person agreed from. Said once when every source the app
  // can read ends at the same time (or none ends); the source rows say the rest.
  const ends = new Set(visibleRows.filter((row) => row.in_force).map((row) => row.expires_at ?? null));
  const [onlyEnd] = ends;
  const until = reading && ends.size === 1 ? approvalEnd(onlyEnd ?? null, { offsetMinutes: offset, timeZone: recent?.timeZone }) : "";
  const question = (key: string, title: string, sentence: string, submit: () => void, label: string) =>
    removal.question === key ? (
      <div aria-label={title} className="rr-g-stack" role="alertdialog">
        <p>{title}</p>
        <p className="rr-g-second">{sentence}</p>
        <div className="rr-g-buttons">
          <Button tone="danger" disabled={removal.busy} onClick={submit}>
            {label}
          </Button>
          <Button tone="outlined" onClick={() => removal.setQuestion(null)}>
            Cancel
          </Button>
        </div>
      </div>
    ) : null;
  const failure = (source: string, retry: () => void, technicalHref = `/apps/${encodeURIComponent(app.hrefId)}/technical`) =>
    removal.error?.source === source ? (
      <div className="rr-g-stack" role="alert">
        <StateMark tone="attention">Access could not be removed.</StateMark>
        <div className="rr-g-buttons">
          <Button tone="outlined" disabled={removal.busy} onClick={retry}>
            Try again
          </Button>
          <Link className="underline" href={technicalHref}>
            What went wrong
          </Link>
        </div>
      </div>
    ) : null;
  const state =
    app.state === "waiting" ? (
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
        No longer has access.
        {justRemoved
          ? " You removed it just now."
          : app.stoppedAt
            ? ` ${app.stoppedReason === "expired" ? "It ended" : "You removed it"} ${formatAppLastRead(app.stoppedAt)}.`
            : ""}
      </span>
    );
  const connections = reading ? appActiveConnections(app).filter((connection) => !removal.removed.includes(`connection:${connection.clientId}`)) : [];
  // A row that joins several registrations lists them, and removes them one by one or all at once.
  const joined = connections.length > 1;
  const local = app.localSignIns === true;
  const signInsCount = `${connections.length.toLocaleString("en-US")} sign-in${connections.length === 1 ? "" : "s"}`;
  const removeAllLabel = joined ? "Remove all" : "Remove access";
  // The remove-access question and its failure are one pair, shown by whichever "Remove access" the page draws.
  const removeAllQuestion = (
    <>
      {question(
        "all",
        `Remove ${app.name}'s access?`,
        `${app.name} will no longer be able to read your data. It keeps anything it already read.`,
        () => void removal.remove("all"),
        removeAllLabel
      )}
      {failure("all", () => void removal.remove("all"))}
    </>
  );
  // An app DataConnect could not confirm says "remove its access" first, so the action sits right under that sentence.
  // An app that returns to a verified address is not doubted: it says where it returns, and "Remove" keeps its place lower.
  const unrecognized = reading && !app.verified && !app.returnsToVerifiedOrigin;
  const unconfirmedLine = reading && app.returnsToVerifiedOrigin ? `${appOriginUnconfirmedLine(app)}.` : "";
  // A verified app says what DataConnect checked, and its removal action keeps its place lower on the page.
  const origin = reading && app.verified ? appOriginLine(app) : "";
  const approvals = appApprovals(app, offset);
  const approvalLabel = (day: string, count: number) =>
    `Allowed ${date(day)}, ${count.toLocaleString("en-US")} data source${count === 1 ? "" : "s"}`;
  return (
    <ThingPage
      state={<>{state}{origin ? <span className="rr-g-second">{origin}.</span> : null}{unconfirmedLine ? <span className="rr-g-second">{unconfirmedLine}</span> : null}{reading && app.sharesName ? <span className="rr-g-second">{appNameSharedLine(app.name)}</span> : null}{unrecognized ? (
        <>
          <span className="rr-g-second">{APP_UNCONFIRMED} {local ? "If you don’t recognize a sign-in, remove it below." : "If you don’t recognize it, remove its access."}</span>
          {!local ? <>
            <Button tone="danger" aria-expanded={removal.question === "all"} onClick={() => removal.setQuestion("all")}>
              {removeAllLabel}
            </Button>
            {removeAllQuestion}
          </> : null}
        </>
      ) : null}</>}
      technical={`/apps/${encodeURIComponent(app.hrefId)}/technical${demo ? `?demo=${encodeURIComponent(demo)}` : ""}`}
      title={local ? `${app.name} on this computer` : app.name}
      trail={navTrail("/apps", { label: app.name })}
    >
      {app.state !== "waiting" && !reading ? (
        <p className="rr-g-second">
          {lastSourceRemoved ? `${LAST_SOURCE_REMOVED} ` : ""}To let it read again, connect it again from {app.name}.
        </p>
      ) : null}
      {app.state === "waiting" ? null : (
        <RowGroup label={reading ? "What it can read" : "What it could read"}>
          {visibleRows.map((source) => {
            const key = JSON.stringify(source.source);
            const connectionId = source.source.connection_id;
            const retired = recent?.sources.find((candidate) => candidate.id === connectionId)?.setupFailed === true;
            const sourceHref = retired ? undefined : connectionId ? `/data-sources/${encodeURIComponent(connectionId)}` : "/data-sources";
            const name = source.name || appSourceName(source.source) || "Data source";
            const canRead = reading && !local;
            return (
              <Row
                action={canRead ? (
                  <Menu.Root>
                    <Menu.Trigger aria-label={`More actions for ${name}`} className="rr-s-menu-trigger" type="button">…</Menu.Trigger>
                    <Menu.Portal><Menu.Positioner className="rr-s-menu-positioner" sideOffset={6}><Menu.Popup className="rr-s-menu">
                      <Menu.Item aria-label={`Stop reading ${name}`} className="rr-s-menu__item" onClick={() => removal.setQuestion(key)}>Stop reading this source</Menu.Item>
                    </Menu.Popup></Menu.Positioner></Menu.Portal>
                  </Menu.Root>
                ) : undefined}
                key={key}
                label="source"
                mark={<ConnectorMark connectorId={source.source.connector_id || source.source.id} name={name} />}
                name={sourceHref ? <Link href={sourceHref}>{source.accountNames?.join(", ") || name}</Link> : source.accountNames?.join(", ") || name}
                second={[appAccessKindLine(source), reading && source.in_force && source.short_lived ? appAccessEndLine(source.expires_at, { offset, timeZone: recent?.timeZone }, language, recent?.now) : ""].filter(Boolean).join(" · ")}
              >
                {question(
                  key,
                  `Stop ${app.name} reading ${name}?`,
                  "It keeps anything it already read.",
                  () => void removal.remove(key, source.source),
                  "Stop"
                )}
                {failure(key, () => void removal.remove(key, source.source))}
              </Row>
            );
          })}
          {recent && !hasRecentReading ? <p className="rr-g-second">{recentReadingEmptyLine(app)}</p> : null}
        </RowGroup>
      )}
      {joined || (local && connections.length > 0) ? (
        <RowGroup label={local ? signInsCount : `${connections.length.toLocaleString("en-US")} connections`}>
          {(connectionsOpen ? connections : connections.slice(0, CONNECTIONS_SHOWN)).map((connection) => {
            const key = `connection:${connection.clientId}`;
            const name = connection.since
              ? `${local ? "Signed in" : "Connected"} ${date(connection.since)}`
              : local ? "Sign-in" : "Connection";
            return (
              <Row
                action={
                  <Menu.Root>
                    <Menu.Trigger aria-label={`More actions for ${name}`} className="rr-s-menu-trigger" type="button">…</Menu.Trigger>
                    <Menu.Portal><Menu.Positioner className="rr-s-menu-positioner" sideOffset={6}><Menu.Popup className="rr-s-menu">
                      <Menu.Item aria-label={`Remove ${name}`} className="rr-s-menu__item" onClick={() => removal.setQuestion(key)}>{local ? "Remove this sign-in" : "Remove this connection"}</Menu.Item>
                    </Menu.Popup></Menu.Positioner></Menu.Portal>
                  </Menu.Root>
                }
                key={key}
                label={local ? "sign-in" : "connection"}
                name={name}
                second={[connection.sources.join(", "), connection.lastRead ? `${local ? "Last used" : "Read"} ${formatAppLastRead(connection.lastRead)}` : local ? "Never used" : "Never read"].filter(Boolean).join(" · ")}
              >
                {question(
                  key,
                  `Remove ${app.name}'s ${name.toLowerCase()}?`,
                  local ? "That sign-in will no longer be able to read your data. It keeps anything it already read." : "That connection will no longer be able to read your data. It keeps anything it already read.",
                  () => void removal.remove(key, undefined, [connection.clientId]),
                  local ? "Remove sign-in" : "Remove connection"
                )}
                {failure(key, () => void removal.remove(key, undefined, [connection.clientId]))}
              </Row>
            );
          })}
          {connections.length > CONNECTIONS_SHOWN ? (
            <Row
              expanded={connectionsOpen}
              name={connectionsOpen ? "Show fewer" : `Show all ${connections.length.toLocaleString("en-US")}`}
              onClick={() => setConnectionsOpen(!connectionsOpen)}
            />
          ) : null}
        </RowGroup>
      ) : null}
      {approvals.length > 1 ? (
        <RowGroup label="Approvals">
          {(approvalsOpen ? approvals : approvals.slice(0, 1)).map((approval) => (
            <Row key={approval.day} label="approval" name={approvalLabel(approval.day, approval.sourceCount)} />
          ))}
          {approvals.length > 1 ? (
            <Row
              expanded={approvalsOpen}
              name={approvalsOpen ? "Hide earlier approvals" : `${approvals.length - 1} earlier approval${approvals.length === 2 ? "" : "s"}`}
              onClick={() => setApprovalsOpen(!approvalsOpen)}
            />
          ) : null}
        </RowGroup>
      ) : null}
      {hasSeparateAccess ? <RowGroup><Row href="/server-checks/access-for-scripts-and-tools" name="Separate access for scripts and tools" /></RowGroup> : null}
      {recent && hasRecentReading ? <RecentReading {...recent} app={app} demo={demo} /> : null}
      {showRemoveAll && !unrecognized && !local ? (
        <RowGroup label="Remove">
          <Row expanded={removal.question === "all"} label="action" name={removeAllLabel} onClick={() => removal.setQuestion("all")} tone="danger">
            {removeAllQuestion}
          </Row>
        </RowGroup>
      ) : null}
      <EarlierConnections rows={earlierRowsAfterRemoval(earlier, removal.removed).flatMap((row) => {
        // Question, failure and retry follow the registration; only a finished removal is keyed by the grants it ended.
        const key = earlierRegistrationKey(row);
        const clientId = row.clientId;
        if (row.removed || !clientId) return [{ key, words: row.words, href: row.href }];
        const remove = () => void removal.remove(key, undefined, [clientId], earlierRowKey(row));
        return [{
          key,
          words: row.words,
          href: row.href,
          action: <Button aria-expanded={removal.question === key} disabled={removal.busy} onClick={() => removal.setQuestion(key)} tone="outlined">Remove connection</Button>,
          details: <>
            {question(key, "Remove this earlier connection?", "It will no longer be able to read your data. It keeps anything it already read.", remove, "Remove connection")}
            {failure(key, remove, row.technicalHref)}
          </>,
        }];
      })} />
    </ThingPage>
  );
}
