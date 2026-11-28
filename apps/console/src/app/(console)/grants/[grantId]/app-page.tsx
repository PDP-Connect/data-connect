"use client";
import { appAccessKinds, appPlaceLine } from "../app-access-words.ts";
import { buttonVariants, IcButton } from "@pdpp/brand-react";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import Link from "next/link";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import { ThingPage } from "../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { type AppAccess, appSourceName, deriveAppReadingView, formatAppLastRead } from "../app-access.ts";
import { personDate, personDay } from "../../history/day-cut.ts";
import { RecentReading } from "./recent-reading.tsx";
import { useAppRemoval } from "./use-app-removal.ts";

export function AppPage({
  app,
  demo,
  recent,
}: {
  app: AppAccess;
  demo?: string;
  recent?: Parameters<typeof RecentReading>[0];
}) {
  const offset = recent?.offset ?? app.offset ?? -new Date().getTimezoneOffset();
  const date = (value: string) => personDate(value, offset);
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
  const { reading, visibleRows, showRemoveAll, justRemoved } = deriveAppReadingView(app, removal.removed);
  const question = (key: string, title: string, sentence: string, submit: () => void, label: string) =>
    removal.question === key ? (
      <div aria-label={title} className="rr-g-stack" role="alertdialog">
        <p>{title}</p>
        <p className="rr-g-second">{sentence}</p>
        <div className="rr-g-buttons">
          <IcButton disabled={removal.busy} onClick={submit} variant="destructive">
            {label}
          </IcButton>
          <IcButton onClick={() => removal.setQuestion(null)} variant="ghost">
            Cancel
          </IcButton>
        </div>
      </div>
    ) : null;
  const failure = (source: string, retry: () => void) =>
    removal.error?.source === source ? (
      <div className="rr-g-stack" role="alert">
        <StateMark tone="attention">Access could not be removed.</StateMark>
        <div className="rr-g-buttons">
          <IcButton disabled={removal.busy} onClick={retry} variant="ghost">
            Try again
          </IcButton>
          <Link className="underline" href={`/grants/${encodeURIComponent(app.hrefId)}/technical`}>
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
          className={buttonVariants()}
          href={demo ? "/consent?demo=one" : `/grants/approvals/${encodeURIComponent(app.pendingId || app.hrefId)}`}
        >
          Review
        </Link>
      </>
    ) : reading ? (
      <span>
        Can read your data{app.since ? ` since ${date(app.since)}` : ""}.{" "}
        {app.lastRead ? `Last read ${formatAppLastRead(app.lastRead)}.` : ""}{" "}
        {app.expiresAt ? `Access ends ${date(app.expiresAt)}.` : "Access lasts until you remove it."}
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
  return (
    <ThingPage
      intro={appPlaceLine(app) || undefined}
      state={state}
      technical={`/grants/${encodeURIComponent(app.hrefId)}/technical${demo ? `?demo=${encodeURIComponent(demo)}` : ""}`}
      title={app.name}
      trail={[{ href: "/grants", label: "Apps" }]}
    >
      {app.state !== "waiting" && !reading ? (
        <p className="rr-g-second">To let it read again, connect it again from {app.name}.</p>
      ) : null}
      {app.state === "waiting" ? null : (
        <RowGroup label={reading ? "What it can read" : "What it could read"}>
          {visibleRows.map((source) => {
            const key = JSON.stringify(source.source);
            const name = source.name || appSourceName(source.source) || "Data source";
            const kinds = appAccessKinds(source);
            const canRead = reading;
            const lines = [
              kinds.length > 5 ? `${kinds.slice(0, 3).join(", ")} and ${kinds.length - 3} more` : kinds.join(", "),
              app.since && personDay(source.first_issued_at,offset) === personDay(app.since as string,offset) ? "" : `since ${date(source.first_issued_at)}`,
              source.last_read_at
                ? `Last read ${formatAppLastRead(source.last_read_at)}`
                : source.neverRead && app.lastRead
                  ? "Has not read anything yet"
                  : "",
            ].filter(Boolean);
            return (
              <Row
                action={canRead ? (
                  <IcButton aria-label={`Remove ${name}`} onClick={() => removal.setQuestion(key)} variant="ghost">
                    Remove
                  </IcButton>
                ) : undefined}
                key={key}
                label="source"
                mark={<ConnectorMark connectorId={source.source.connector_id || source.source.id} name={name} />}
                name={
                  <Link href={source.source.connection_id ? `/sources/${encodeURIComponent(source.source.connection_id)}` : "/sources"}>
                    {name}
                  </Link>
                }
                second={lines.join(" · ")}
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
        </RowGroup>
      )}
      {recent ? <RecentReading {...recent} app={app} demo={demo} /> : null}
      {showRemoveAll ? (
        <RowGroup
          label="Remove"
          note={app.verified ? undefined : "DataConnect could not confirm who runs this app. Remove its access if you don’t recognise it."}
        >
          <Row
            name="Remove access"
            onClick={() => removal.setQuestion("all")}
            second={`${app.name} will no longer be able to read your data. It keeps anything it already read.`}
            tone="danger"
          >
            {question(
              "all",
              `Remove ${app.name}'s access?`,
              `${app.name} will no longer be able to read your data. It keeps anything it already read.`,
              () => void removal.remove("all"),
              "Remove access"
            )}
            {failure("all", () => void removal.remove("all"))}
          </Row>
        </RowGroup>
      ) : null}
    </ThingPage>
  );
}
