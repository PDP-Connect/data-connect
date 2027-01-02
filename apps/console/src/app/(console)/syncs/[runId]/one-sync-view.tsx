// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { NEEDS_YOU } from "@pdpp/display/standing-words";
import { historySourceDetailHref } from "../../history/source-names.ts";
import { navTrail } from "../../components/navigation-trail.ts";
import { buttonClass } from "../../components/button.tsx";
import { SyncNowButton } from "../../sources/[connector]/sync-now-button.tsx";
import { ThingPage } from "../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import { RunProgressLine } from "../../components/run-progress.tsx";
import { LiveRunStatus } from "../../components/live-run-status.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import Link from "next/link";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import { relativeTime } from "@pdpp/display/relative-time";
import type { PersonZone } from "../../history/day-cut.ts";
import { StopCopying } from "../../connect/status/[connectionId]/stop-copying.tsx";
import { resolveHistorySyncCause, historyStopHead, STOPPED_SYNC, SIGN_IN_PAGE_UNEXPECTED_HEADING, SIGN_IN_PAGE_BROWSER_UNAVAILABLE } from "../../lib/sync-cause.ts";
import { setAsideItemsSentence } from "../../lib/gap-reason-sentence.ts";
import { RunInteractionForm } from "./interaction-form.tsx";
import { pendingCodeAssistance } from "../../lib/run-assistance.ts";
import { RunCodeEntry } from "./pending-run-code.tsx";
import { CUT_OFF_BY_CLOSE, firstSyncWords, syncingSentence, WAITING_FOR_SAVE } from "../../lib/source-status-words.ts";
import { currentStateBeyond, durationWords, notCopiedRowSecond, oneSyncHeading, oneSyncSections, oneSyncSentence, runCountFact, runCountPhrase, storedSourceCountSentence, type OneSyncModel } from "./one-sync-model.ts";
const LATER_SYNC_CAN_RETRY = "A later sync can try to copy these records again.";

/** Keep the default clock read out of the render body. */
function clockNow(): number { return Date.now(); }
export function OneSyncView({ model, offset, zone = offset, language, now = clockNow(), practice = false }: { model: OneSyncModel; offset: number; zone?: PersonZone; language: string; now?: number; practice?: boolean }) {
  const m = model; const took = durationWords(m.started,m.completed,language);
  const heading = oneSyncHeading(m, zone, language, now);
  const runActive = m.outcome === "syncing" || m.outcome === "needs_you";
  const code = m.outcome === "needs_you" ? pendingCodeAssistance(m.assistance) : null;
  const current = m.currentSource;
  const sameRun = current?.lastRunId === m.id;
  const sourceAnswer = current?.currentAnswer;
  const sameRunAnswer = sameRun ? sourceAnswer : undefined;
  // Only the exact run can say it is saving, ask for input, or supply a cut-off sync's next step.
  const answer = runActive || m.outcome === "interrupted" ? sameRunAnswer : sourceAnswer;
  const waitingForSave = m.outcome === "syncing" && sameRunAnswer?.sentence?.text === WAITING_FOR_SAVE;
  const running = m.outcome === "syncing"
    ? { sentence: syncingSentence(m.started, { now: new Date(now), offset, zone, language }, waitingForSave), waitingForSave }
    : undefined;
  const sourceHref = practice && m.connection
    ? `/data-sources/${encodeURIComponent(m.connection)}`
    : historySourceDetailHref(m.currentSource);
  const viewerIsRunOwner = m.viewerIsRunOwner ?? m.currentSource?.viewerIsRunOwner ?? false;
  const cause = resolveHistorySyncCause(m.evidence ?? {error:m.cause},m.currentSource?.serviceName ?? m.name,{viewerIsRunOwner,credentialKind:m.currentSource?.credentialKind});
  const waiting = sameRunAnswer?.row === 8 ? sameRunAnswer.sentence?.text.split(/(?<=\.)\s/)[0] ?? null : null;
  const unexpectedSignIn = m.outcome === "failed" && cause.signInPageUnexpected === true;
  const sections = oneSyncSections(m);
  const ownerGap = m.outcome === "finished" ? sections.needsYou[0] : undefined;
  const ownerHeadline = ownerGap ? (waiting ?? `${NEEDS_YOU}.`) : null;
  // The server's count of records it could not save: the headline of a finished sync, a line under any other.
  const rejected = m.permanentlyRejected ?? null;
  const rejectionWarning = rejected === null || rejected <= 0 ? null : firstSyncWords.countRejected(rejected);
  const rejectionIsHeadline = m.outcome === "finished" && ownerHeadline === null;
  const sentenceFacts = {
    outcome: m.outcome, trigger: m.trigger, viewerIsRunOwner, took, finishedWithGaps: sections.incomplete, copiedCount: m.total,
    rejectionWarning: rejectionIsHeadline ? rejectionWarning : null,
    cause: { sentence: cause.sentence, known: cause.known, ...(cause.stoppedByYou ? { stoppedByYou: true as const } : {}), stopHead: cause.stop ? historyStopHead(cause.stop,m.name,m.currentSource?.savingLimitMs) : null },
    waiting, startedAgo: m.started ? relativeTime(m.started, { now, zone, language }) : null, genericStop: STOPPED_SYNC,
    ...(running ? { running } : {}),
  };
  const setAsideSentence = setAsideItemsSentence(m.setAside ?? [], { displayName: m.currentSource?.serviceName ?? m.name }, m.retryArmed === true);
  const sentence = unexpectedSignIn ? `${oneSyncSentence({ ...sentenceFacts, outcome: "needs_you", waiting: SIGN_IN_PAGE_UNEXPECTED_HEADING })}`
    : ownerHeadline ? oneSyncSentence({ ...sentenceFacts, outcome: "needs_you", waiting: ownerHeadline })
    : oneSyncSentence(sentenceFacts);
  const storedCount = storedSourceCountSentence(m, language);
  // The cause the sentence above carries, as typed facts: what the current line need not say again.
  const said = m.outcome === "syncing" ? running?.sentence ?? null : m.outcome === "failed" ? cause.sentence : m.outcome === "interrupted" ? CUT_OFF_BY_CLOSE : m.outcome === "stopped" && !cause.stoppedByYou && sentenceFacts.cause.stopHead && sentenceFacts.cause.stopHead !== STOPPED_SYNC ? sentenceFacts.cause.stopHead : null;
  // A source's distinct next step can still add context to a cut-off run. Another running sync's progress cannot.
  const otherRunIsActive = !sameRun && sourceAnswer?.row === 11;
  const showCurrentLine = sameRun || (!runActive && !(otherRunIsActive && (m.outcome === "interrupted" || m.outcome === "finished")));
  // The data source's setup state is said on the data source's page, not on a page about one sync: neither its
  // line nor its Continue setup step appears here.
  const sourceSetup = sourceAnswer?.action?.kind === "continue_setup";
  const nowLine = showCurrentLine && !sourceSetup ? current?.currentState?.replace(/^Now: /, "") : undefined;
  const nowBeyond = nowLine ? currentStateBeyond(m.outcome, said, nowLine, sameRun) : null;
  const copiedFact = runCountFact(m.outcome, m.total, language);
  // A failed sync's total is its own line unless the rows above already add up to it: the rows that copied and the rows that need the person.
  const totalIsShown = m.total !== null && m.total > 0 && [...sections.brought, ...sections.needsYou].reduce((sum, row) => sum + row.count, 0) === m.total;
  const tone = ownerGap || (rejectionWarning && rejectionIsHeadline) || m.outcome === "failed" || m.outcome === "needs_you" ? "attention" : "none";
  return <ThingPage
    mark={<ConnectorMark connectorId={m.connector} name={m.name} />}
    state={<div className="rr-g-stack" data-testid="sync-state">
      <p><LiveRunStatus active={runActive}><StateMark tone={tone}>{sentence}</StateMark></LiveRunStatus></p>
      {m.outcome === "syncing" && !waitingForSave && m.progress ? <RunProgressLine language={language} progress={m.progress} /> : null}
      {storedCount ? <p>{storedCount}</p> : null}
      {rejectionWarning && !rejectionIsHeadline ? <p>{rejectionWarning}</p> : null}
      {unexpectedSignIn ? <p>{cause.sentence}</p> : null}
      {unexpectedSignIn ? <p>{SIGN_IN_PAGE_BROWSER_UNAVAILABLE}</p> : null}
      {unexpectedSignIn && viewerIsRunOwner && m.updateSignInHref ? <p>Changed your {m.name} password? <Link href={m.updateSignInHref}>Update sign-in</Link></p> : null}
      {setAsideSentence && m.knownGaps === undefined && m.outcome === "finished" ? <p data-testid="set-aside-items">{setAsideSentence}</p> : null}
      {!unexpectedSignIn && nowBeyond && m.outcome !== "needs_you" && !(m.outcome === "finished" && (ownerGap || sections.incomplete || sections.stillToCome.length > 0 || sections.brought.some(row => row.gap === "automatic_retry"))) ? <p>{nowBeyond}</p> : null}
      {!unexpectedSignIn && !sourceSetup && answer?.action && m.retryHref && m.outcome !== "needs_you" && m.outcome !== "finished" ? <div>{answer.action.kind === "sync_now" && m.connection ? <SyncNowButton connectionId={m.connection} connectorId={m.connector} displayName={m.name} idleLabel={answer.action.label} retryOlderItems={answer.action.retryOlderItems} initialRunning={false} variant="default" /> : <Link className={buttonClass({ tone: "filled" })} href={m.retryHref}>{answer.action.label}</Link>}</div> : null}
      {m.outcome === "syncing" ? <div><StopCopying name={m.name} runId={m.id} preview={practice} /></div> : null}
      {code && !unexpectedSignIn ? <RunCodeEntry assistance={code} preview={practice} runId={m.id} /> : null}
      {m.outcome === "needs_you" && !code ? <div><Link className={buttonClass({ size: "large", tone: "filled" })} href={`/sync-history/${encodeURIComponent(m.id)}/stream`}>{answer?.action?.label ?? "Continue"}</Link></div> : null}
      {!unexpectedSignIn && m.assistance?.kind === "credentials" && m.assistance.responseContract === "response_required" && m.assistance.ownerAction === "provide_value" ? <RunInteractionForm fields={m.assistance.fields} interactionId={m.assistance.id} kind={m.assistance.kind} message={m.assistance.message} runId={m.id} serviceName={m.name} heading={false} preview={practice} /> : null}
    </div>}
    technical={`/sync-history/${encodeURIComponent(m.id)}/technical${practice ? "?demo=technical" : ""}`}
    title={heading.title}
    sourceHeading={{ under: heading.under }}
    intro={heading.time}
    trail={navTrail("/sync-history", { label: heading.title })}
  >
    {sections.needsYou.length ? <RowGroup label={NEEDS_YOU}>{sections.needsYou.map(row => <Row key={row.kind ?? "records"} name={row.name} second={[row.reason, row.count > 0 ? runCountPhrase(m.outcome, row.count, language) : null].filter(Boolean).join(" ") || undefined} action={m.retryHref && row.action ? <Link className={buttonClass({ tone: "outlined" })} href={m.retryHref}>{row.action}</Link> : undefined} />)}</RowGroup> : null}
    {sections.brought.length ? <RowGroup label="What it copied">{sections.brought.map(row => {
      let second: string | undefined;
      if (row.gap === "automatic_retry") {
        second = m.retryArmed ? "More is still being copied." : "There is more to copy. Sync again to get it.";
      } else if (row.gap === "not_retried") {
        const setAside = setAsideItemsSentence(row.setAside ?? [], { displayName: m.currentSource?.serviceName ?? m.name }, m.retryArmed === true);
        second = setAside ?? (m.outcome === "finished" && row.canRetryOnLaterSync
          ? [row.reason, LATER_SYNC_CAN_RETRY].filter(Boolean).join(" ")
          : "Some could not be copied.");
      }
      return <Row
        href={`/data-sources/${encodeURIComponent(m.connection ?? m.connector)}/${encodeURIComponent(row.kind ?? "")}`}
        key={row.kind}
        name={row.name}
        second={second}
        time={runCountPhrase(m.outcome, row.count, language)}
      />;
    })}</RowGroup> : null}
    {copiedFact && (rejectionWarning === null || (m.total ?? 0) > 0) && (m.outcome === "failed" ? !totalIsShown : !sections.brought.length && !(sections.needsYou.length || sections.stillToCome.length || sections.notCopied.length)) ? <p>{copiedFact}</p> : null}
    {sections.stillToCome.length ? <RowGroup label="Still to come">{sections.stillToCome.map(row => <Row key={row.kind ?? "records"} name={row.name} second={m.retryArmed ? "DataConnect will keep trying on its own." : "Sync again to get it."} />)}</RowGroup> : null}
    {sections.notCopied.length ? <RowGroup label="Not copied this time">{sections.notCopied.map(row => {
      const setAside = setAsideItemsSentence(row.setAside ?? [], { displayName: m.currentSource?.serviceName ?? m.name }, m.retryArmed === true);
      const reason = notCopiedRowSecond(m.outcome, row, setAside, said);
      const retryHref = row.canRetry ? m.retryHref : null;
      const next = m.outcome === "finished" && !retryHref && !setAside
        ? row.canRetryOnLaterSync
          ? LATER_SYNC_CAN_RETRY
          : "DataConnect doesn’t know whether another sync can copy these records."
        : null;
      return <Row
        key={row.kind ?? "records"}
        name={row.kind === null ? (m.total === 0 ? "The records" : "Some records") : row.name}
        second={[reason, next].filter(Boolean).join(" ") || undefined}
        action={retryHref ? <Link className={buttonClass({ tone: "outlined" })} href={retryHref}>Try again</Link> : undefined}
      />;
    })}</RowGroup> : null}
    {sourceHref ? <RowGroup><Row href={sourceHref} name={`Open ${m.name}`} /></RowGroup> : null}
  </ThingPage>;
}
