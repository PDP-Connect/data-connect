// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { historySourceDetailHref } from "../../history/source-names.ts";
import { navTrail } from "../../components/navigation-trail.ts";
import { buttonClass } from "../../components/button.tsx";
import { SyncNowButton } from "../../sources/[connector]/sync-now-button.tsx";
import { ThingPage } from "../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import { LiveRunStatus } from "../../components/live-run-status.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import Link from "next/link";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import { relativeTime } from "@pdpp/display/relative-time";
import { clockLabel, sentenceDayLabel, personDay, type PersonZone } from "../../history/day-cut.ts";
import { StopCopying } from "../../connect/status/[connectionId]/stop-copying.tsx";
import { isOwnerRecordKind } from "../../lib/source-record-label.ts";
import { resolveSyncCause, startedByHandWords, STOPPED_SYNC, SIGN_IN_PAGE_UNEXPECTED_HEADING, SIGN_IN_PAGE_BROWSER_UNAVAILABLE } from "../../lib/sync-cause.ts";
import { setAsideItemsSentence } from "../../lib/gap-reason-sentence.ts";
import { runStatusWithGaps } from "../../lib/run-gaps.ts";
import { RunInteractionForm } from "./interaction-form.tsx";
import { CUT_OFF_BY_CLOSE } from "../../lib/source-status-words.ts";
import { currentStateAddsToFailure, durationWords, recordKindName, runCountPhrase, runCountSentence, storedSourceCountSentence, type OneSyncModel } from "./one-sync-model.ts";
export function OneSyncView({ model, offset, zone = offset, language, now = new Date().getTime(), practice = false }: { model: OneSyncModel; offset: number; zone?: PersonZone; language: string; now?: number; practice?: boolean }) {
  const m = model; const took = durationWords(m.started,m.completed);
  // The one sentence and tone the source page uses for this state, from the shared status words.
  const answer = m.currentSource?.currentAnswer;
  const sourceHref = practice && m.connection
    ? `/data-sources/${encodeURIComponent(m.connection)}`
    : historySourceDetailHref(m.currentSource);
  const viewerIsRunOwner = m.viewerIsRunOwner ?? m.currentSource?.viewerIsRunOwner ?? false;
  const cause = resolveSyncCause(m.evidence ?? {error:m.cause},m.currentSource?.serviceName ?? m.name,{viewerIsRunOwner});
  const waiting = answer?.row === 8 ? answer.sentence.text.split(/(?<=\.)\s/)[0] ?? null : null;
  const unexpectedSignIn = m.outcome === "failed" && cause.signInPageUnexpected === true;
  const withGaps = runStatusWithGaps(m.outcome, m.missing.length > 0) === "succeeded_with_gaps";
  const setAsideSentence = setAsideItemsSentence(m.setAside ?? [], { displayName: m.currentSource?.serviceName ?? m.name });
  const sentence = unexpectedSignIn ? SIGN_IN_PAGE_UNEXPECTED_HEADING : m.outcome === "finished" ? `Finished${withGaps ? " with gaps" : ""}.${took ? ` It took ${took}.` : ""}`
    : m.outcome === "syncing" ? `Syncing now.${m.started ? ` Started ${relativeTime(m.started, { now, zone, language })}.` : ""}`
    : m.outcome === "needs_you" ? (waiting ?? "Needs you to finish signing in.")
    : m.outcome === "could_not_start" ? "DataConnect could not start this sync."
    : m.outcome === "stopped" ? (cause.stop?.head(m.name, false, m.currentSource?.savingLimitMs) ?? STOPPED_SYNC)
    : m.outcome === "interrupted" ? CUT_OFF_BY_CLOSE
    : m.total && m.total > 0 ? `Copied ${m.total.toLocaleString("en-US")} record${m.total === 1 ? "" : "s"} before the sync failed.`
    : `Failed${took ? ` after ${took}` : ""}.`;
  const storedCount = storedSourceCountSentence(m);
  const tone = m.outcome === "failed" || m.outcome === "needs_you" ? "attention" : m.outcome === "syncing" ? "accent" : "none";
  return <ThingPage
    mark={<ConnectorMark connectorId={m.connector} name={m.name} />}
    state={<div className="rr-g-stack" data-testid="sync-state">
      <p><LiveRunStatus active={m.outcome === "syncing" || m.outcome === "needs_you"}><StateMark tone={tone}>{sentence}</StateMark></LiveRunStatus></p>
      {storedCount ? <p>{storedCount}</p> : null}
      {m.outcome === "failed" ? <p>{cause.sentence}</p> : null}
      {unexpectedSignIn ? <p>{SIGN_IN_PAGE_BROWSER_UNAVAILABLE}</p> : null}
      {unexpectedSignIn && viewerIsRunOwner && m.updateSignInHref ? <p>Changed your {m.name} password? <Link href={m.updateSignInHref}>Update sign-in</Link></p> : null}
      {setAsideSentence && m.outcome === "finished" ? <p data-testid="set-aside-items">{setAsideSentence}</p> : null}
      {!unexpectedSignIn && m.currentSource?.currentState && m.outcome !== "needs_you" && currentStateAddsToFailure(m.outcome, cause.sentence, m.currentSource.currentState) ? <p>{m.currentSource.currentState}</p> : null}
      {!unexpectedSignIn && m.currentSource?.currentAnswer?.action && m.retryHref && m.outcome !== "needs_you" && m.outcome !== "finished" ? <div>{m.currentSource.currentAnswer.action.kind === "sync_now" && m.connection ? <SyncNowButton connectionId={m.connection} connectorId={m.connector} displayName={m.name} idleLabel={m.currentSource.currentAnswer.action.label} retryOlderItems={m.currentSource.currentAnswer.action.retryOlderItems} initialRunning={false} variant="default" /> : <Link className={buttonClass({ tone: "filled" })} href={m.retryHref}>{m.currentSource.currentAnswer.action.label}</Link>}</div> : null}
      {m.outcome === "syncing" ? <div><StopCopying name={m.name} runId={m.id} preview={practice} /></div> : null}
      {m.outcome === "needs_you" ? <div><Link className={buttonClass({ size: "large", tone: "filled" })} href={`/sync-history/${encodeURIComponent(m.id)}/stream`}>{m.currentSource?.currentAnswer?.action?.label ?? "Continue"}</Link></div> : null}
      {!unexpectedSignIn && m.assistance?.kind === "credentials" && m.assistance.responseContract === "response_required" && m.assistance.ownerAction === "provide_value" ? <RunInteractionForm fields={m.assistance.fields} interactionId={m.assistance.id} kind={m.assistance.kind} message={m.assistance.message} runId={m.id} serviceName={m.name} heading={false} preview={practice} /> : null}
      {m.trigger ? <p className="rr-g-second">{m.trigger === "manual" ? `${startedByHandWords(viewerIsRunOwner)}.` : m.trigger === "scheduled" ? "Automatic" : m.trigger === "retry" ? "A second try after a failure." : ""}</p> : null}
    </div>}
    technical={`/sync-history/${encodeURIComponent(m.id)}/technical${practice ? "?demo=technical" : ""}`}
    title={`${m.name}${m.at ? `, ${sentenceDayLabel(personDay(m.at,zone),zone,language,now)} at ${clockLabel(m.at,zone)}` : ""}`}
    trail={navTrail("/sync-history", { href: sourceHref ?? "/data-sources", label: m.name })}
  >
    {m.kinds?.some(kind => kind.count > 0) ? <RowGroup label="What it brought">{m.kinds.filter(kind=>kind.count>0 && isOwnerRecordKind(kind.kind,m.connector)).map(kind => <Row href={`/data-sources/${encodeURIComponent(m.connection ?? m.connector)}/${encodeURIComponent(kind.kind)}`} key={kind.kind} name={m.kindNames?.[kind.kind] ?? recordKindName(kind.kind)} time={runCountPhrase(m.outcome,kind.count)} />)}</RowGroup> : m.total !== null && (["finished","stopped","interrupted"].includes(m.outcome) || (m.outcome !== "failed" && m.total > 0)) && runCountSentence(m.outcome,m.total) ? <p>{runCountSentence(m.outcome,m.total)}</p> : null}
    {m.missing.some(row=>row.name === "records") ? <p>Some records didn’t come.</p> : null}
    {m.missing.some(row=>row.name !== "records") ? <RowGroup label="Didn't come">{m.missing.filter(row=>row.name!=="records").map(row => <Row key={row.name} name={row.name} second="Didn’t come at this sync." />)}</RowGroup> : null}
    {sourceHref ? <RowGroup><Row href={sourceHref} name={`See ${m.name}`} /></RowGroup> : null}
  </ThingPage>;
}
