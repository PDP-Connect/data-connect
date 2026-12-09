// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { countWords } from "@pdpp/display/plain-words";
import { NEEDS_YOU } from "@pdpp/display/standing-words";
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
import type { PersonZone } from "../../history/day-cut.ts";
import { StopCopying } from "../../connect/status/[connectionId]/stop-copying.tsx";
import { resolveSyncCause, startedByHandWords, STOPPED_SYNC, SIGN_IN_PAGE_UNEXPECTED_HEADING, SIGN_IN_PAGE_BROWSER_UNAVAILABLE } from "../../lib/sync-cause.ts";
import { setAsideItemsSentence } from "../../lib/gap-reason-sentence.ts";
import { RunInteractionForm } from "./interaction-form.tsx";
import { CUT_OFF_BY_CLOSE, firstSyncWords } from "../../lib/source-status-words.ts";
import { currentStateAddsToFailure, durationWords, oneSyncHeading, oneSyncSections, runCountPhrase, runCountSentence, storedSourceCountSentence, type OneSyncModel } from "./one-sync-model.ts";
export function OneSyncView({ model, offset, zone = offset, language, now = new Date().getTime(), practice = false }: { model: OneSyncModel; offset: number; zone?: PersonZone; language: string; now?: number; practice?: boolean }) {
  const m = model; const took = durationWords(m.started,m.completed,language);
  const heading = oneSyncHeading(m, zone, language, now);
  // The one sentence and tone the source page uses for this state, from the shared status words.
  const answer = m.currentSource?.currentAnswer;
  const sourceHref = practice && m.connection
    ? `/data-sources/${encodeURIComponent(m.connection)}`
    : historySourceDetailHref(m.currentSource);
  const viewerIsRunOwner = m.viewerIsRunOwner ?? m.currentSource?.viewerIsRunOwner ?? false;
  const cause = resolveSyncCause(m.evidence ?? {error:m.cause},m.currentSource?.serviceName ?? m.name,{viewerIsRunOwner});
  const waiting = answer?.row === 8 ? answer.sentence.text.split(/(?<=\.)\s/)[0] ?? null : null;
  const unexpectedSignIn = m.outcome === "failed" && cause.signInPageUnexpected === true;
  const sections = oneSyncSections(m);
  const ownerGap = m.outcome === "finished" ? sections.needsYou[0] : undefined;
  const ownerHeadline = ownerGap ? (waiting ?? `${NEEDS_YOU}.`) : null;
  const rejected = m.permanentlyRejected ?? null;
  const rejectionWarning = rejected === null || rejected <= 0 ? null : firstSyncWords.countRejected(rejected);
  const rejectionIsHeadline = m.outcome === "finished" && ownerHeadline === null;
  const setAsideSentence = setAsideItemsSentence(m.setAside ?? [], { displayName: m.currentSource?.serviceName ?? m.name }, m.retryArmed === true);
  const finishedSentence = ownerHeadline ?? rejectionWarning ?? (sections.incomplete
    ? "Finished. Some records weren't copied."
    : `Finished.${took ? ` It took ${took}.` : ""}`);
  const sentence = unexpectedSignIn ? SIGN_IN_PAGE_UNEXPECTED_HEADING : m.outcome === "finished" ? finishedSentence
    : m.outcome === "syncing" ? `Syncing now.${m.started ? ` Started ${relativeTime(m.started, { now, zone, language })}.` : ""}`
    : m.outcome === "needs_you" ? (waiting ?? `${NEEDS_YOU} to finish signing in.`)
    : m.outcome === "could_not_start" ? "DataConnect could not start this sync."
    : m.outcome === "stopped" ? (cause.stop?.head(m.name, false, m.currentSource?.savingLimitMs) ?? STOPPED_SYNC)
    : m.outcome === "interrupted" ? CUT_OFF_BY_CLOSE
    : m.total && m.total > 0 ? `Copied ${countWords(m.total, { one: "record", other: "records" }, language)} before the sync failed.`
    : `Failed${took ? ` after ${took}` : ""}.`;
  const storedCount = storedSourceCountSentence(m, language);
  const tone = ownerGap || (rejectionWarning && rejectionIsHeadline) || m.outcome === "failed" || m.outcome === "needs_you" ? "attention" : m.outcome === "syncing" ? "accent" : "none";
  return <ThingPage
    mark={<ConnectorMark connectorId={m.connector} name={m.name} />}
    state={<div className="rr-g-stack" data-testid="sync-state">
      <p><LiveRunStatus active={m.outcome === "syncing" || m.outcome === "needs_you"}><StateMark tone={tone}>{sentence}</StateMark></LiveRunStatus></p>
      {storedCount ? <p>{storedCount}</p> : null}
      {rejectionWarning && !rejectionIsHeadline ? <p>{rejectionWarning}</p> : null}
      {m.outcome === "failed" ? <p>{cause.sentence}</p> : null}
      {unexpectedSignIn ? <p>{SIGN_IN_PAGE_BROWSER_UNAVAILABLE}</p> : null}
      {unexpectedSignIn && viewerIsRunOwner && m.updateSignInHref ? <p>Changed your {m.name} password? <Link href={m.updateSignInHref}>Update sign-in</Link></p> : null}
      {setAsideSentence && m.knownGaps === undefined && m.outcome === "finished" ? <p data-testid="set-aside-items">{setAsideSentence}</p> : null}
      {!unexpectedSignIn && m.currentSource?.currentState && m.outcome !== "needs_you" && !(m.outcome === "finished" && (ownerGap || sections.incomplete || sections.stillToCome.length > 0 || sections.brought.some(row => row.gap === "automatic_retry"))) && currentStateAddsToFailure(m.outcome, cause.sentence, m.currentSource.currentState) ? <p>{m.currentSource.currentState}</p> : null}
      {!unexpectedSignIn && m.currentSource?.currentAnswer?.action && m.retryHref && m.outcome !== "needs_you" && m.outcome !== "finished" ? <div>{m.currentSource.currentAnswer.action.kind === "sync_now" && m.connection ? <SyncNowButton connectionId={m.connection} connectorId={m.connector} displayName={m.name} idleLabel={m.currentSource.currentAnswer.action.label} retryOlderItems={m.currentSource.currentAnswer.action.retryOlderItems} initialRunning={false} variant="default" /> : <Link className={buttonClass({ tone: "filled" })} href={m.retryHref}>{m.currentSource.currentAnswer.action.label}</Link>}</div> : null}
      {m.outcome === "syncing" ? <div><StopCopying name={m.name} runId={m.id} preview={practice} /></div> : null}
      {m.outcome === "needs_you" ? <div><Link className={buttonClass({ size: "large", tone: "filled" })} href={`/sync-history/${encodeURIComponent(m.id)}/stream`}>{m.currentSource?.currentAnswer?.action?.label ?? "Continue"}</Link></div> : null}
      {!unexpectedSignIn && m.assistance?.kind === "credentials" && m.assistance.responseContract === "response_required" && m.assistance.ownerAction === "provide_value" ? <RunInteractionForm fields={m.assistance.fields} interactionId={m.assistance.id} kind={m.assistance.kind} message={m.assistance.message} runId={m.id} serviceName={m.name} heading={false} preview={practice} /> : null}
      {m.trigger ? <p className="rr-g-second">{m.trigger === "manual" ? `${startedByHandWords(viewerIsRunOwner)}.` : m.trigger === "scheduled" ? "Automatic" : m.trigger === "retry" ? "A second try after a failure." : ""}</p> : null}
    </div>}
    technical={`/sync-history/${encodeURIComponent(m.id)}/technical${practice ? "?demo=technical" : ""}`}
    title={heading.title}
    sourceHeading={{ under: heading.under }}
    intro={heading.time}
    trail={navTrail("/sync-history", { href: sourceHref ?? "/data-sources", label: m.name })}
  >
    {sections.needsYou.length ? <RowGroup label={NEEDS_YOU}>{sections.needsYou.map(row => <Row key={row.kind ?? "records"} name={row.name} second={row.reason} action={m.retryHref && row.action ? <Link className={buttonClass({ tone: "outlined" })} href={m.retryHref}>{row.action}</Link> : undefined} />)}</RowGroup> : null}
    {sections.brought.length ? <RowGroup label="What it brought">{sections.brought.map(row => <Row href={`/data-sources/${encodeURIComponent(m.connection ?? m.connector)}/${encodeURIComponent(row.kind ?? "")}`} key={row.kind} name={row.name} time={runCountPhrase(m.outcome,row.count,language)} second={row.gap === "automatic_retry" ? m.retryArmed ? "More is still being copied." : "There is more to copy. Sync again to get it." : row.gap === "not_retried" ? (setAsideItemsSentence(row.setAside ?? [], { displayName: m.currentSource?.serviceName ?? m.name }, m.retryArmed === true) ?? "Some could not be copied.") : undefined} />)}</RowGroup> : !sections.needsYou.length && !sections.stillToCome.length && !sections.notCopied.length && m.total !== null && (rejectionWarning === null || m.total > 0) && (["finished","stopped","interrupted"].includes(m.outcome) || (m.outcome !== "failed" && m.total > 0)) && runCountSentence(m.outcome,m.total,language) ? <p>{runCountSentence(m.outcome,m.total,language)}</p> : null}
    {sections.stillToCome.length ? <RowGroup label="Still to come">{sections.stillToCome.map(row => <Row key={row.kind ?? "records"} name={row.name} second={m.retryArmed ? "DataConnect will keep trying on its own." : "Sync again to get it."} />)}</RowGroup> : null}
    {sections.notCopied.length ? <RowGroup label="Not copied this time">{sections.notCopied.map(row => <Row key={row.kind ?? "records"} name={row.name} second={setAsideItemsSentence(row.setAside ?? [], { displayName: m.currentSource?.serviceName ?? m.name }, m.retryArmed === true) ?? row.reason} action={m.retryHref && row.canRetry ? <Link className={buttonClass({ tone: "outlined" })} href={m.retryHref}>Try again</Link> : undefined} />)}</RowGroup> : null}
    {sourceHref ? <RowGroup><Row href={sourceHref} name={`See ${m.name}`} /></RowGroup> : null}
  </ThingPage>;
}
