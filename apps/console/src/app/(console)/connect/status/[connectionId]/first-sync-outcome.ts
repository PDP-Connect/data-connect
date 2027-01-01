// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "After the first sync ends" (design "Page 3"): one outcome, one sentence, the
 * right next button. Pure, so every state can be tested without a server.
 */

import { DEFAULT_LANGUAGE, type PersonZone } from "../../../history/day-cut.ts";
import { isApprovalOfferedKind, type StreamManifestEntry, streamDisplayLabel } from "@pdpp/display";
import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";
import { connectionDisplayName, NO_NAME_FALLBACK } from "../../../lib/connection-display-name.ts";
import type { ConnectionSetupStatus, RefManualStartAdmission, RefSchedule, RunHandleStatus, RunRecordOutcomes, SpineEvent } from "../../../lib/ref-client.ts";
import { manualStartRefusalSentence } from "../../../lib/connection-evidence.ts";
import { manualStartNeedsInstall } from "../../../lib/connector-implementation.ts";
import { classifyKnownGaps, type KnownGap } from "../../../lib/run-gaps.ts";
import { type NotCopied, notCopiedByConnector } from "../../../lib/not-copied.ts";
import type { RunProgress } from "../../../lib/run-progress.ts";
import { type ScheduleFacts, scheduleState } from "../../../lib/schedule-words.ts";
import { isOwnerRecordKind, sourceRecordLabel } from "../../../lib/source-record-label.ts";
import { ASK_TO_UPDATE, CUT_OFF_REASON, cutOffWords, firstSyncWords as words, rejectedCredentialWords, scheduleIsArmed, stopRetriesByItself } from "../../../lib/source-status-words.ts";
import { keptSentence, RETRY_AFTER_FAILURE_LABEL, refusedDetails, resolveSyncCause, STOPPED_REASONS, STOPPED_SYNC, stopSentence } from "../../../lib/sync-cause.ts";
import { connectQuestions } from "../../questions.ts";
import { resultHref, setupHref, sourceDetailHref, sourceRecordsHref } from "./connect-status-links.ts";
import { isRetryableAttempt } from "./connect-status-poll.ts";
import type { AppHere, AppsHere } from "./no-app-connected.ts";

interface CollectedKind {
  readonly count: number;
  /** The kind in the service's own words. */
  readonly label: string;
  /** The kind's name on the server, for the link to its records. */
  readonly stream: string;
}

interface MissingKind {
  readonly stream: string | null;
  readonly label: string;
  readonly message: string;
}

type RetrySchedule = Pick<RefSchedule, "hold" | "human_attention_needed" | "ineligibility_reason" | "next_due_at">;
type FirstSyncSchedule = ScheduleFacts & Partial<RetrySchedule>;

export interface FirstSyncFacts {
  /** What the source saved, for the word in a refusal; `firstSyncOutcome` reads it from the status. */
  readonly credentialKind?: string | null;
  /** The manifest's streams: the same labels the source page uses. */
  readonly streams?: readonly StreamManifestEntry[];
  readonly gaps?: readonly KnownGap[];
  readonly gapsTruncated?: boolean;
  readonly recordOutcomes?: RunRecordOutcomes;
  readonly recordsEmitted?: number | null;
  readonly failureReason?: string | null;
  /** The run's structured connector error, the same evidence the list row gives the cause resolver. */
  readonly connectorError?: unknown;
  readonly runStatus?: RunHandleStatus | "succeeded_with_gaps" | null;
  readonly timelineTerminalStatus?: string | null;
  readonly signedIn?: boolean;
  readonly pendingSignIn?: "browser" | "credentials" | null;
  readonly copyingStarted?: boolean;
  /** The run timeline was read to its end. A cut-off one cannot show that no batch arrived. */
  readonly timelineComplete?: boolean;
  /** The run has so many events that only its newest were read; the sign-in and the first batch can be among the others. */
  readonly onlyNewestEvents?: boolean;
  readonly resultUnavailable?: boolean;
  readonly hasRetainedRecords?: boolean;
  /** Which apps can read this data source. Null or left out: not known, and nothing is said or offered on it. */
  readonly apps?: AppsHere | null;
  /** Records stored so far by a sync that has not finished, per kind. */
  readonly arrivedSoFar?: readonly { count: number; kind: string }[] | null;
  readonly startedAt?: string | null;
  /** How far the running sync is, when its connector reports numbers. */
  readonly runProgress?: RunProgress | null;
  /** DataConnect runs on the person's own computer, so a sleeping computer pauses the sync. */
  readonly onThisComputer?: boolean;
  /** Counts of records accepted by storage for this run; null means no positive proof. */
  readonly kinds: readonly { count: number; kind: string }[] | null;
  /**
   * The schedule the data source's own page reads. `null`: the server has none,
   * which the Data sources list calls "Manual". `undefined`: the read failed, so
   * no sentence is better than a wrong one.
   */
  readonly schedule: FirstSyncSchedule | null | undefined;
  /** When the facts were read: a retry is promised only while a next run is ahead of it. Unknown promises none. */
  readonly now?: Date;
  /** The person's language and zone, for the time a refusal names. Left out: the default language and the server's offset. */
  readonly language?: string;
  readonly zone?: PersonZone;
  /**
   * The server's answer to "would a manual start be admitted now?" (`manual_start` on the connection's summary): the
   * only fact that hides the retry. `undefined`: it was not read, or the read failed; that is unknown and hides nothing.
   */
  /** Whether the person reading may update a connector here; absent means no. */
  readonly viewerMayUpdate?: boolean;
  readonly manualStart?: RefManualStartAdmission | null;
}

export interface OutcomeLink {
  readonly href: string;
  readonly label: string;
  /** Drawn as a quiet link, not a button. */
  readonly quiet?: boolean;
}

type PrimaryAction = OutcomeLink | { readonly action: "retry" | "resume"; readonly label: string };

export interface FirstSyncOutcome {
  readonly kind: "worked" | "empty" | "unverified" | "unavailable" | "running" | "partial" | "needs-you" | "failed" | "paused" | "revoked";
  readonly title: string;
  readonly step?: string;
  /** The one filled action. Null while a sync runs: the person has nothing to do. */
  readonly primary: PrimaryAction | null;
  readonly secondary?: OutcomeLink;
  readonly tertiary?: OutcomeLink;
  readonly collected?: readonly CollectedKind[];
  /** While a sync goes on and some records are there: that they can be asked about, with one question to try. */
  readonly askNow?: { readonly sentence: string; readonly question: string | null };
  readonly missing?: readonly MissingKind[];
  /** What the connector says it never copies, for the kinds this sync copied. */
  readonly notCopied?: readonly NotCopied[];
  readonly note?: string | null;
  readonly technical?: OutcomeLink;
  readonly progress?: { readonly runId: string | null; readonly label: string; readonly signedIn: boolean; readonly startedAt: string | null; readonly done?: RunProgress | null };
  /** The heading over `collected`: records that finished arriving, or records so far. */
  readonly collectedLabel?: string;
  /** The note promises a next sync that comes only while the desktop app runs on this computer. */
  readonly syncsWhileRunning?: boolean;
}

const ADD_ANOTHER: OutcomeLink = { href: dashboardRoutes.section.addSource, label: words.addAnother, quiet: true };
const CONNECT_APP: OutcomeLink = { href: dashboardRoutes.section.connect, label: words.connectApp };
const DATA_SOURCES: OutcomeLink = { href: dashboardRoutes.section.records, label: words.dataSources };
const GENERIC_SERVICE_SUBJECT = /^the service/;
const TERMINAL_FAILURES = new Set(["failed", "cancelled", "canceled", "abandoned", "expired", "surface_failed", "timed_out"]);

/**
 * "DataConnect checks <Name> every hour." / "... only when you ask." Words come
 * from the same derivation the Data sources list uses for its schedule column,
 * so the two never disagree. Null when the schedule could not be read.
 */
export function scheduleSentence(name: string | null, schedule: FirstSyncFacts["schedule"]): string | null {
  if (schedule?.ineligibility_reason || schedule?.effective_mode === "paused") {
    return null;
  }
  const state = scheduleState(schedule);
  if (state.kind === "manual") {
    return name ? `DataConnect checks ${name} only when you ask.` : "DataConnect checks for new records only when you ask.";
  }
  if (state.kind === "scheduled") {
    return name ? `DataConnect checks ${name} ${state.every}.` : `DataConnect checks for new records ${state.every}.`;
  }
  return null;
}

/** Draft and inactive sources have no schedule the server can read. */
export function scheduleReadApplies(status: Pick<ConnectionSetupStatus, "status">): boolean {
  return status.status === "active";
}

/** The browser may need more than one interaction before sign-in finishes. */
export function awaitsBrowserLogin(setupState: string | null | undefined): boolean {
  return setupState === "awaiting_browser_login";
}

/** A heading is not a sentence: it carries no full stop. */
export function headingWords(title: string): string {
  return title.endsWith(".") && !title.endsWith("..") ? title.slice(0, -1) : title;
}

function serviceName(name: string | null | undefined): string | null {
  const trimmed = name?.trim();
  return trimmed && trimmed.toLowerCase() !== NO_NAME_FALLBACK ? trimmed : null;
}

/** A saved username and password is signed in with again; any other saved secret is a key. */
function repairLabel(status: ConnectionSetupStatus): string | null {
  if (status.setup_kind === "manual_upload") {
    return words.importAgain;
  }
  if (status.setup_kind === "browser_session") {
    return words.signInAgain;
  }
  if (status.setup_kind !== "static_secret") {
    return null;
  }
  return status.credential.credential_kind === "username_password" ? words.signInAgain : words.enterKeyAgain;
}

/**
 * The server refused a manual start, or could not say (`null`: not read, the read failed, or it left the check for
 * later). Either way no retry is offered, because nothing says it would start. `undefined` means nothing asked (an
 * outcome that offers no retry, or sample data) and withholds nothing.
 */
function manualStartWithheldOn(facts: Pick<FirstSyncFacts, "manualStart">): boolean {
  return facts.manualStart === null || facts.manualStart?.admitted === false;
}

/** What the page says about the start it does not offer: the server's own current refusal with its time, or that it cannot say yet. Null when a start is on offer. */
function withheldWords(facts: Pick<FirstSyncFacts, "manualStart" | "now" | "language" | "zone" | "credentialKind">, name: string | null): string | null {
  if (facts.manualStart === null) return words.startUnknown;
  const now = facts.now ?? new Date();
  return manualStartRefusalSentence(facts.manualStart, now, { language: facts.language ?? DEFAULT_LANGUAGE, zone: facts.zone ?? -now.getTimezoneOffset() }, name, { credential_kind: facts.credentialKind });
}

/** A note with the current word on a start that is not offered, after what the outcome says. */
function withNextStep(note: string | null, facts: Pick<FirstSyncFacts, "manualStart" | "now" | "language" | "zone" | "credentialKind">, name: string | null): string | null {
  const next = withheldWords(facts, name);
  // An install that no longer verifies is the reason it cannot sync: say that
  // once, not after a sentence saying the reason is unknown.
  const said = next && manualStartNeedsInstall(facts.manualStart) && note === words.unknownStop ? null : note;
  return next ? [said, next].filter(Boolean).join(" ") : note;
}

/**
 * A repair (sign in again, enter the key again) stays the one button. When the connector must also be installed again,
 * say so after the note: the repair does not start a sync, and nothing syncs until the install is fixed.
 */
function withInstallStep(note: string | null, facts: Pick<FirstSyncFacts, "manualStart" | "now" | "language" | "zone" | "credentialKind">, name: string | null): string | null {
  return manualStartNeedsInstall(facts.manualStart) ? withNextStep(note, facts, name) : note;
}

/** Whether the page must ask the server if a manual start would be accepted: an active or a draft source that is not copying now. */
export function mayOfferRetry(status: Pick<ConnectionSetupStatus, "status" | "running">): boolean {
  return (status.status === "active" || status.status === "draft") && !status.running;
}

/** A failed copy uses the existing connection run action when its setup method can run again. */
function retryAction(
  status: ConnectionSetupStatus,
  fallback: OutcomeLink,
  label: string = RETRY_AFTER_FAILURE_LABEL,
  // The server refused a manual start: the retry (which starts one) is not offered; the person goes to the fallback.
  refused = false
): PrimaryAction {
  if (status.setup_kind === "manual_upload") {
    return { href: setupHref(status), label: words.importAgain };
  }
  if (status.setup_kind === "static_secret" && status.credential.present) {
    return refused ? fallback : { action: "retry", label };
  }
  if (status.setup_kind === "browser_session" && status.status === "active") {
    return refused ? fallback : { action: "retry", label };
  }
  if (status.setup_kind === "browser_session") {
    return { href: setupHref(status), label: words.startAgain };
  }
  return fallback;
}

function collectedKinds(facts: FirstSyncFacts): CollectedKind[] {
  return (facts.kinds ?? [])
    .filter(({ count }) => Number.isSafeInteger(count) && count > 0)
    .map(({ count, kind }) => ({ count, label: sourceRecordLabel(kind, facts.streams), stream: kind }));
}

/** The collector's emitted totals describe input. Only ingest success proves arrival. */
export function getCopiedKinds(events: readonly SpineEvent[], terminal: SpineEvent | null): FirstSyncFacts["kinds"] {
  const accepted = terminal?.data.records_accepted ?? terminal?.data.records_flushed;
  if (typeof accepted !== "number" || !Number.isSafeInteger(accepted) || accepted <= 0) {
    return null;
  }
  const byStream = new Map<string, number>();
  let total = 0;
  for (const event of events) {
    if (event.event_type !== "run.batch_ingested") {
      continue;
    }
    const count = event.data.records_accepted ?? event.data.records_flushed;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || !event.stream_id) {
      return null;
    }
    byStream.set(event.stream_id, (byStream.get(event.stream_id) ?? 0) + count);
    total += count;
  }
  // The terminal total also detects an incomplete timeline. Never label a selected batch as the run's total.
  return total === accepted ? [...byStream].map(([kind, count]) => ({ count, kind })) : null;
}

/** What storage has accepted so far. Only a complete timeline counts; a cut-off one would understate. */
export function getArrivedSoFar(events: readonly SpineEvent[], complete: boolean): FirstSyncFacts["kinds"] {
  if (!complete) {
    return null;
  }
  const byStream = new Map<string, number>();
  for (const event of events) {
    if (event.event_type !== "run.batch_ingested") {
      continue;
    }
    const count = event.data.records_accepted ?? event.data.records_flushed;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || !event.stream_id) {
      return null;
    }
    byStream.set(event.stream_id, (byStream.get(event.stream_id) ?? 0) + count);
  }
  const kinds = [...byStream].filter(([, count]) => count > 0).map(([kind, count]) => ({ count, kind }));
  return kinds.length ? kinds : null;
}

/**
 * The cause's words with the retry promise the schedule backs: the same rule every page reads (`stopRetriesByItself`). A
 * page that cannot tell when the facts were read, or what started the run, promises only the stops that need neither.
 */
function retryWorded(cause: ReturnType<typeof resolveSyncCause>, name: string | null, facts: FirstSyncFacts): ReturnType<typeof resolveSyncCause> {
  const { stop } = cause;
  if (!stop || !facts.now || !stopRetriesByItself(facts.schedule, undefined, stop, facts.now)) {
    return cause;
  }
  return { ...cause, sentence: stopSentence(stop, name ?? "the service", { copied: null, retryByItself: true }) };
}

function describeCause(
  status: ConnectionSetupStatus,
  cause: ReturnType<typeof resolveSyncCause>,
): string {
  if (!cause.known || (status.setup_kind === "manual_upload" && cause.needsPerson)) {
    return words.unknownGap;
  }
  const sentence = cause.sentence.replace(GENERIC_SERVICE_SUBJECT, "The service");
  if (cause.credentialRejected && status.setup_kind === "static_secret") {
    return `${sentence} ${status.credential.credential_kind === "username_password" ? words.checkSignIn : words.checkKey}`;
  }
  return sentence;
}

/**
 * A key or sign-in the data source did not accept: the heading says that, and the note is only what the person checks.
 * Said once: the heading is the cause, so the note does not repeat it.
 */
function credentialRejection(status: ConnectionSetupStatus, name: string | null): { title: string; check: string | null } {
  if (status.setup_kind !== "static_secret") {
    return { title: words.rejectedSignIn(name), check: null };
  }
  return status.credential.credential_kind === "username_password"
    ? { title: words.rejectedSignIn(name), check: words.checkSignIn }
    : { title: words.rejectedKey(name), check: words.checkKey };
}

function partialResult(status: ConnectionSetupStatus, name: string | null, facts: FirstSyncFacts) {
  const coverage = classifyKnownGaps(facts.gaps ?? []).coverageGaps;
  const reportedGaps = [status.run?.status, facts.runStatus].includes("succeeded_with_gaps");
  const rejected = facts.recordOutcomes?.permanently_rejected ?? 0;
  const unaccounted = Object.entries(facts.recordOutcomes?.unaccounted_by_stream ?? {}).filter(([, count]) => count > 0);
  if (!(coverage.length || facts.gapsTruncated || reportedGaps || rejected > 0 || unaccounted.length)) {
    return null;
  }

  let needsPerson = false;
  let canRepair = false;
  let retryable = false;
  const missingByStream = new Map<string | null, Set<string>>(
    unaccounted.map(([stream, count]) => [stream, new Set([words.countMissing(count)])]),
  );
  for (const gap of coverage) {
    const cause = resolveSyncCause({ error: gap.message, reason: gap.reason }, name ?? "the service", { credentialKind: status.credential.credential_kind });
    const stream = gap.stream || null;
    const message = describeCause(status, cause);
    const prior = missingByStream.get(stream);
    const messages = prior ?? new Set<string>();
    messages.add(message);
    missingByStream.set(stream, messages);
    const recovery = gap.recovery_hint?.action;
    canRepair ||= cause.needsPerson || recovery === "refresh_credentials";
    needsPerson ||= canRepair || recovery === "manual_action_required";
    retryable ||= gap.recovery_hint?.action === "retry_by_runtime" && gap.recovery_hint.retryable === true;
  }
  if (rejected > 0) {
    const messages = missingByStream.get(null) ?? new Set<string>();
    messages.add(words.countRejected(rejected));
    missingByStream.set(null, messages);
  }
  if (!(missingByStream.size > 0) || (facts.gapsTruncated && !missingByStream.has(null))) {
    missingByStream.set(null, new Set([words.unknownGaps]));
  }
  const { schedule } = facts;
  // A cadence alone is owner intent: the same armed-schedule rule every page reads (a next run still ahead of `now`).
  const willRetry = retryable && !needsPerson && !facts.gapsTruncated && rejected === 0 && status.status === "active" &&
    facts.now !== undefined && scheduleIsArmed(schedule, facts.now);
  return {
    missing: [...missingByStream].map(([stream, messages]): MissingKind => ({
      label: stream ? sourceRecordLabel(stream, facts.streams) : words.unknownType,
      message: [...messages].join(" "),
      stream,
    })),
    repair: canRepair ? repairLabel(status) : null,
    note: willRetry ? words.tryOnSchedule(name) : null,
  };
}

function failurePresentation(
  status: ConnectionSetupStatus,
  name: string | null,
  facts: FirstSyncFacts,
  view: OutcomeLink,
  copiedRecords: boolean,
  copiedCount: number,
): Pick<FirstSyncOutcome, "title" | "primary" | "secondary" | "note"> | null {
  const reason = facts.failureReason ?? status.last_error?.reason;
  const stopped = STOPPED_REASONS.includes(reason ?? "");
  const deferred = facts.runStatus === "deferred";
  const failed = status.setup_state === "first_sync_failed" ||
    [facts.runStatus, status.run?.status].some((runStatus) => TERMINAL_FAILURES.has(runStatus ?? ""));
  if (!(stopped || deferred || failed)) {
    return null;
  }

  const copyStarted = facts.signedIn || facts.copyingStarted || copiedRecords;
  if (stopped) {
    const wasCopying = copyStarted || (status.run?.run_id && status.setup_kind !== "browser_session");
    // The same words as every other page that says a sync was stopped (`lib/sync-cause.ts`).
    // Only the person who is setting the source up reads this page, and only the run's owner can stop it.
    const stop = resolveSyncCause({ reason }, name ?? "the service", { viewerIsRunOwner: true }).stop;
    return {
      title: wasCopying ? (stop?.head(name ?? "the service", false) ?? STOPPED_SYNC) : words.stoppedSetup,
      // What the person has: the stored count, or that none was confirmed. Never a guess.
      note: withNextStep(wasCopying ? (keptSentence(copiedCount) ?? words.noneConfirmedBeforeStop) : null, facts, name),
      primary: retryAction(status, view, words.startAgain, manualStartWithheldOn(facts)),
    };
  }

  const reported = resolveSyncCause(
    // The run's own typed reason, when it has one, speaks in the typed slot ahead of the status's last error.
    { connector_error: facts.connectorError, error: facts.failureReason, reason },
    name ?? "the service",
    { credentialKind: status.credential.credential_kind },
  );
  // A first run that never completed was never signed in: a rejected credential
  // is wrong details to check in the filled form, not a new sign-in to ask for.
  const neverSignedIn = !copyStarted && facts.hasRetainedRecords !== true && status.setup_kind === "static_secret";
  const cause = neverSignedIn ? refusedDetails(reported) : reported;
  const wrongDetails = neverSignedIn &&
    (cause.credentialRejected === true || cause.newSignInAsked === true)
    ? rejectedCredentialWords(name, status.credential.credential_kind, cause.credentialRejected === true)
    : null;
  const repair = wrongDetails ? wrongDetails.action
    : cause.needsPerson && status.setup_kind !== "manual_upload" ? repairLabel(status) : null;
  // Only name a known cause. A retry, when admitted, is offered by its control rather than promised in the explanation.
  let note: string;
  if (cause.unavailable) {
    note = words.serviceUnavailable(name);
  } else if (facts.runStatus === "surface_failed" && !copyStarted) {
    note = words.browserFailed(name);
  } else {
    note = cause.known ? describeCause(status, retryWorded(cause, name, facts)) : words.unknownStop;
  }
  // The key or sign-in was refused: that is the cause, so the heading says it instead of "Nothing was copied".
  const rejection = wrongDetails
    ? { title: wrongDetails.sentence, check: status.credential.credential_kind === "username_password" ? words.checkSignIn : words.checkKey }
    : cause.credentialRejected && status.setup_kind !== "manual_upload" && !copiedRecords ? credentialRejection(status, name) : null;
  if (rejection) {
    note = rejection.check ?? "";
  }
  // DataConnect closing mid-copy is a recorded cause, so the "doesn't know why" sentence does not apply.
  const cutOffByClose = !cause.known && reason === CUT_OFF_REASON && note === words.unknownStop;
  // "Nothing was copied" is true only when no batch reached storage; otherwise the outcome stays unproven.
  let title = words.copyFailed(name);
  if (copiedRecords) {
    title = words.partial(name);
  } else if (rejection) {
    title = rejection.title;
  } else if (!facts.copyingStarted && facts.timelineComplete === true) {
    title = words.nothingCopied(name);
  }

  // The same fact the source page and the list read: the retry is shown unless the server refused a manual start, and
  // then the person goes to the source's page instead. A stop's recovery hint and an armed retry never decide it; a stop
  // with no button of its own keeps its preferred recovery on the source's page, one link away.
  const refused = manualStartWithheldOn(facts);
  let primary: PrimaryAction = view;
  let secondary: OutcomeLink | undefined;
  if (repair) {
    primary = { href: setupHref(status, { repair: true }), label: repair };
  } else if (!refused) {
    primary = retryAction(status, view);
    secondary = cause.stop?.button === false ? view : undefined;
  }
  // The server refused to run this connector version: a retry cannot work, so the step is the updates page.
  if (reason === "unsupported_required_binding") {
    primary = facts.viewerMayUpdate ? { href: "/settings/data-source-updates", label: words.openUpdates } : view;
    secondary = undefined;
    note = facts.viewerMayUpdate ? note : `${note} ${ASK_TO_UPDATE}`;
  }
  if (cutOffByClose) {
    note = cutOffWords(primary !== view, status.setup_kind === "manual_upload");
  }
  return { title, primary, ...(secondary ? { secondary } : {}), note: deferred ? words.browserBusy : ((repair ? withInstallStep(note, facts, name) : withNextStep(note, facts, name)) || null) };
}

function pendingSignInOutcome(status: ConnectionSetupStatus, name: string | null, needsCredentials: boolean): FirstSyncOutcome {
  const runId = status.run?.run_id;
  const suffix = needsCredentials ? "?return_to=status#sign-in-details" : "/stream";
  const href = runId ? `${dashboardRoutes.run(runId)}${suffix}` : setupHref(status, { repair: status.status === "active" });
  return {
    kind: "needs-you",
    step: status.setup_kind === "browser_session" && !needsCredentials ? words.signInStep : undefined,
    title: needsCredentials ? words.enterDetails(name) : words.finishSignIn(name),
    primary: { href, label: needsCredentials ? words.enterSignInDetails : words.continueSignIn },
  };
}

/** On the person's own computer a sync goes on only while that computer is awake, so the page does not promise more. */
function leaveWords(importing: boolean, facts: Pick<FirstSyncFacts, "onThisComputer">): string {
  if (facts.onThisComputer) return words.leaveOnThisComputer;
  return importing ? words.leaveImport : words.leave;
}

/** Whom to ask about what has arrived. Nothing when no app may read any of it. */
function askThese(apps: readonly AppHere[], askable: readonly CollectedKind[], streams: FirstSyncFacts["streams"]): FirstSyncOutcome["askNow"] {
  const able = apps.filter(({ kinds }) => askable.some(({ stream }) => kinds.includes(stream)));
  if (!able.length) return undefined;
  // Any of the apps named here can answer the question.
  const shared = askable.filter(({ stream }) => able.every(({ kinds }) => kinds.includes(stream)));
  const whom = able.length > 1 ? words.appsToAsk : able[0]?.name ?? words.oneAppToAsk;
  return { question: questionAbout(shared, streams), sentence: words.askNow(whom) };
}

/** A question about the kind with the most records so far, in the words its connector gives it. */
function questionAbout(arrived: readonly CollectedKind[], streams: FirstSyncFacts["streams"]): string | null {
  const most = arrived.toSorted((a, b) => b.count - a.count)[0];
  const label = most && streamDisplayLabel(most.stream, streams?.find(({ name }) => name === most.stream), "person");
  return label ? connectQuestions([{ connectionId: "", eventLastWeek: false, label, newest: 0 }])[0] ?? null : null;
}

function liveOutcome(status: ConnectionSetupStatus, name: string | null, facts: FirstSyncFacts): FirstSyncOutcome | null {
  const runId = status.run?.run_id ?? null;
  const needsCredentials = (facts.pendingSignIn === "credentials" || status.setup_state === "awaiting_credential") &&
    status.setup_kind !== "manual_upload";
  const needsBrowser = facts.pendingSignIn === "browser" || awaitsBrowserLogin(status.setup_state);
  if (needsCredentials || needsBrowser) {
    return pendingSignInOutcome(status, name, needsCredentials);
  }

  const serverRunning = status.running || status.setup_state === "first_sync_running";
  if (!(serverRunning || status.setup_state === "first_sync_pending")) {
    return null;
  }

  const browserStarting = facts.runStatus === "waiting_for_browser_surface" || facts.runStatus === "starting_surface";
  const pastSignIn = status.setup_kind !== "browser_session" || facts.signedIn || facts.copyingStarted || facts.onlyNewestEvents;
  const copying = serverRunning && !browserStarting && Boolean(pastSignIn);
  const arrived = copying ? collectedKinds({ ...facts, kinds: facts.arrivedSoFar ?? null }) : [];
  // What a source notes about its own collection is not something a person asks about.
  const askable = arrived.filter(({ stream }) => isApprovalOfferedKind(stream) && isOwnerRecordKind(stream, facts.streams));
  const needsApp = askable.length > 0 && (facts.apps === "none" || facts.apps === "elsewhere");
  // A file import reads one file you gave it: it imports, it does not sync.
  const importing = status.setup_kind === "manual_upload";
  return {
    kind: "running",
    title: importing
      ? (copying ? words.importing(name) : words.importQueued(name))
      : (copying ? words.copying(name) : words.queued(name)),
    // No run yet means no sign-in can be waiting; an unread timeline stays silent.
    note: !runId || facts.pendingSignIn === null ? leaveWords(importing, facts) : null,
    primary: null,
    ...(needsApp ? { secondary: CONNECT_APP, tertiary: DATA_SOURCES } : { secondary: DATA_SOURCES }),
    collected: arrived.length ? arrived : undefined,
    collectedLabel: words.soFar,
    askNow: needsApp ? { question: null, sentence: words.connectToAskNow }
      : typeof facts.apps === "object" && facts.apps ? askThese(facts.apps, askable, facts.streams)
      : undefined,
    progress: {
      runId: copying ? runId : null,
      label: copying ? (importing ? words.importingProgress : words.copyingProgress) : words.queuedProgress,
      signedIn: copying && facts.signedIn === true,
      startedAt: facts.startedAt ?? status.run?.started_at ?? null,
      done: copying ? facts.runProgress : null,
    },
  };
}

function waitingForRun(status: ConnectionSetupStatus, name: string | null, facts: FirstSyncFacts, browserBusy = false): FirstSyncOutcome {
  const importing = status.setup_kind === "manual_upload";
  return {
    kind: "running",
    title: importing ? words.importQueued(name) : words.queued(name),
    note: browserBusy ? words.browserBusy : leaveWords(importing, facts),
    primary: null,
    secondary: DATA_SOURCES,
    progress: {
      runId: null,
      label: words.queuedProgress,
      signedIn: false,
      startedAt: null,
    },
  };
}

export function unavailableResult(checkHref: string, secondary?: OutcomeLink, name: string | null = null): FirstSyncOutcome {
  return { kind: "unavailable", title: words.unavailable(name), note: words.unavailableNote, primary: { href: checkHref, label: words.checkAgain }, secondary };
}

function savedConnectionOutcome(status: ConnectionSetupStatus, name: string | null, secondary: OutcomeLink): FirstSyncOutcome | null {
  const state = status.setup_state;
  if (state !== "paused" && state !== "revoked") {
    return null;
  }
  const account = serviceName(connectionDisplayName(status.display_name, name, status.connector_id));
  if (state === "revoked") {
    return {
      kind: "revoked",
      title: words.disconnected(account),
      note: words.disconnectedNote,
      primary: { href: setupHref({ ...status, status: "revoked" }), label: words.setUpAgain },
      secondary,
    };
  }
  return {
    kind: "paused",
    title: words.paused(account),
    note: words.pausedNote,
    primary: { action: "resume", label: words.resume },
    secondary,
  };
}

export function firstSyncOutcome(
  status: ConnectionSetupStatus,
  displayName: string,
  given: FirstSyncFacts,
  requestedRunId?: string,
): FirstSyncOutcome {
  const facts: FirstSyncFacts = { ...given, credentialKind: status.credential?.credential_kind };
  const name = serviceName(displayName);
  const collected = collectedKinds(facts);
  const records = { href: sourceRecordsHref(status), label: words.openRecords };
  const open = collected.length ? records : undefined;
  const retained = open ?? (facts.hasRetainedRecords ? records : undefined);
  const view = { href: sourceDetailHref(status), label: words.viewSource };
  const runId = status.run?.run_id ?? null;
  const technical = runId ? { href: `${dashboardRoutes.run(runId)}/technical`, label: "Technical details" } : undefined;
  const checkHref = resultHref(status.connection_id, requestedRunId);

  const saved = savedConnectionOutcome(status, name, retained ?? view);
  if (saved) {
    return saved;
  }
  if (facts.resultUnavailable) {
    return unavailableResult(checkHref, retained, name);
  }

  if (requestedRunId && requestedRunId !== runId) {
    return waitingForRun(status, name, facts);
  }
  const attemptStatuses = [facts.runStatus, status.run?.status, facts.timelineTerminalStatus];
  if ((status.pending || status.running) && attemptStatuses.some(isRetryableAttempt)) {
    return waitingForRun(status, name, facts, attemptStatuses.includes("deferred"));
  }

  const failure = failurePresentation(status, name, facts, view, Boolean(open), collected.reduce((sum, kind) => sum + kind.count, 0));
  if (failure) {
    return { kind: "failed", ...failure, secondary: retained ?? failure.secondary, collected, technical };
  }

  const live = liveOutcome(status, name, facts);
  if (live) {
    return live;
  }

  // With no app connected yet, reading the records is not the next step: handing them to an app is.
  const afterRecords = (records: OutcomeLink, others: readonly OutcomeLink[]): Pick<FirstSyncOutcome, "primary" | "secondary" | "tertiary"> =>
    facts.apps === "none"
      ? { primary: CONNECT_APP, secondary: records, tertiary: others[0] }
      : { primary: records, secondary: others[0] };

  if (!open && status.setup_kind === "manual_upload" && status.setup_material.present && facts.recordsEmitted === 0) {
    return {
      kind: "empty",
      title: words.emptyImport,
      primary: { href: setupHref(status), label: words.chooseDifferentFile },
      secondary: retained,
      technical,
    };
  }

  const limits = notCopiedByConnector(collected.map((kind) => kind.stream), facts.streams);
  const notCopied = limits.length ? { notCopied: limits } : {};
  const partial = partialResult(status, name, facts);
  if (partial) {
    return {
      kind: "partial",
      title: open ? words.partial(name) : words.incomplete(name),
      collected,
      missing: partial.missing,
      ...notCopied,
      note: partial.note,
      ...(partial.repair || !open
        ? {
            primary: partial.repair ? { href: setupHref(status, { repair: true }), label: partial.repair } : view,
            secondary: partial.repair ? open : undefined,
          }
        : afterRecords(open, [])),
      technical,
    };
  }
  if (open) {
    const schedule = scheduleSentence(name, facts.schedule);
    const syncsWhileRunning = status.setup_kind !== "manual_upload" && facts.onThisComputer === true &&
      schedule !== null && scheduleState(facts.schedule).kind === "scheduled";
    return {
      kind: "worked",
      title: status.setup_kind === "manual_upload" ? words.importComplete : words.ready(name),
      collected,
      ...notCopied,
      note: status.setup_kind === "manual_upload" ? words.importUpdate
        : syncsWhileRunning ? `${schedule} ${words.onlyWhileRunning}` : schedule,
      ...(syncsWhileRunning ? { syncsWhileRunning } : {}),
      ...afterRecords(open, [ADD_ANOTHER]),
    };
  }
  if (status.setup_state === "first_sync_verified_empty" || status.terminal_setup_disposition === "verified_empty") {
    return {
      kind: "empty",
      title: words.nothingCopied(name),
      note: withNextStep(words.empty(name), facts, name),
      primary: retryAction(status, view, RETRY_AFTER_FAILURE_LABEL, manualStartWithheldOn(facts)),
      secondary: ADD_ANOTHER,
      technical,
    };
  }
  const hasUnverifiedDisposition = status.setup_state === "first_sync_unverified_zero" ||
    status.setup_state === "first_sync_unverified_missing_counts" || status.setup_state === "first_sync_zero_yield";
  const reportedZero = status.setup_state === "first_sync_unverified_zero" || status.setup_state === "first_sync_zero_yield";
  return {
    kind: "unverified",
    title: words.noneConfirmed(name),
    note: withNextStep(reportedZero ? words.unverifiedZero : words.unverifiedNoCount, facts, name),
    // One word for one state: the list row for an unverified first sync says "Try again", so this page does too.
    primary: hasUnverifiedDisposition ? retryAction(status, { href: checkHref, label: words.checkResult }, RETRY_AFTER_FAILURE_LABEL, manualStartWithheldOn(facts)) : { href: checkHref, label: words.checkResult },
    secondary: retained ?? view,
    technical,
  };
}
