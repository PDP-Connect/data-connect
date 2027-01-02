// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { primaryRequiredAction } from "./source-actionability.ts";
import { TIME_NOT_AVAILABLE } from "@pdpp/display/date-words";
import { countWords, formatCount, joinList } from "@pdpp/display/plain-words";
import { relativeTime } from "@pdpp/display/relative-time";
import { isActiveRunStatus, isFinishedRunStatus } from "@pdpp/display/run-status";
import { NEEDS_YOU, needsNewSetup, needsYouOf, recordsKept } from "@pdpp/display/standing-words";
import { classifyKnownGaps, normalizeKnownGaps, SET_ASIDE_GAP_REASON, type KnownGap } from "./run-gaps.ts";
import { recordCountLabel } from "./record-count-label.ts";
import { substituteCommandTemplate } from "../../../lib/pdpp-cli-command.ts";
import { keptSecretWord, savedSecretNoun, savedSecretUpdateLabel } from "./saved-secret-words.ts";
import { type ArmableSchedule, automaticRetryAt, EMPTY_FIRST_SYNC_CHECK, isUnknownStop, offersSyncAgain, PRIVATE_DISPLAY_UNAVAILABLE, PRIVATE_DISPLAY_UNAVAILABLE_NO_START_SENTENCE, PRIVATE_DISPLAY_UNAVAILABLE_SENTENCE, PRIVATE_DISPLAY_WAS_UNAVAILABLE_SENTENCE, RETRY_AFTER_FAILURE_LABEL, refusedDetails, repairsSignIn, resolveSyncCause, savingStopStep, signInPageNeedsYou, startedBySchedule, STOPPED_REASONS, stopSentence, SPENT_SAVING_CHAIN_STOP, syncAgainLabel, TRY_AGAIN_AT_NEXT_CHECK, tryAgainOnItsOwn, unknownSyncStop, type SyncCause, type WordedStop } from "./sync-cause.ts";
import { formatSourceRowSchedule, isScheduled, lastSuccessfulSync, overdueScheduleSentence, sourceHasSynced } from "./schedule-words.ts";
import { DEFAULT_LANGUAGE, type PersonZone } from "../history/day-cut.ts";
import { formatLocalTime } from "../settings/plain-text.ts";
import { formatRelative } from "@pdpp/display";
import { dataSourceServiceName } from "@pdpp/display/data-source-service-name";
import type { RefConnectorRunSummary, RefConnectorSummary, RefRequiredAction } from "./ref-client.ts";
import type { StreamManifestEntry } from "@pdpp/display";
import { midSentenceKind, sourceRecordLabelInSentence } from "./source-record-label.ts";
import { allGapKinds, GAP_CONDITIONS, mainLineKinds, shareSentence } from "./not-copied-words.ts";
import { manualStartRefusalSentence, summarizeOutboxStallRemediation } from "./connection-evidence.ts";
import { connectorReinstallWords, isConnectorNotInstalled, REPAIR_LABEL } from "./connector-implementation.ts";
import { projectSourceActionability } from "./source-actionability.ts";
import { sourceRecordCount } from "./source-record-count.ts";
import { LAST_SYNCED_LABEL } from "../sources/sources-copy.ts";
import { START_AFTER_RESTART } from "../settings/desktop-settings-words.ts";

/**
 * Why an archived source is on the list. Archived is only ever a recovered fragment: a data source that was removed
 * while its records were kept (server/recovered-fragment.ts). It never syncs and offers no action.
 */
import { ARCHIVED_SOURCE_SENTENCE } from "@pdpp/display";
/** The one sentence for an archived entry; it lives in @pdpp/display so the server's approval chooser says it too. */
export const ARCHIVED_SENTENCE = ARCHIVED_SOURCE_SENTENCE;

export type SourceStatusRow =
  | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12
  | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | 21 | 22 | 23 | 24 | 25;
export type SourceStatusTone = "plain" | "attention" | "accent" | "faint";
export type SourceStatusActionKind =
  | "continue_setup"
  | "set_up_again"
  | "sync_again"
  | "install"
  | "review_setup"
  | "retry_first_sync"
  | "review_result"
  | "server_cta"
  | "resume"
  | "repair_sign_in"
  | "repair_credential"
  | "sync_now"
  | "update_connector"
  | "view_device";

export interface SourceStatusAction {
  kind: SourceStatusActionKind;
  label: string;
  filled: boolean;
  retryOlderItems?: true;
}

export interface SourceStatusWords {
  row: SourceStatusRow;
  words: string;
  tone: SourceStatusTone;
  action: SourceStatusAction | null;
  /** True when the shared answer offers a next step for the person. */
  needsYou: boolean;
  /**
   * The newest stop's words have no next step of their own, yet the page may still add its generic "Sync now" when the
   * server would admit one: the stop's preferred recovery action (or the lack of one) is a suggestion, not a refusal.
   */
  genericStart?: true;
  /**
   * The words name a problem and no step of their own: the source's own page leads to the last sync, which explains it
   * (or offers Sync now where there is no sync to show).
   */
  seeLastSync?: true;
}

const SOME_OPTIONAL_MISSING = "Some optional data is missing";
const SOME_NOT_SAVED = "Some records couldn’t be saved yet";
const SOME_NOT_COPIED = "Some records weren’t copied";
const STATE_UNKNOWN = "DataConnect can’t tell how this data source is doing";
const FINAL_STOP = /\.$/;
const POSSESSIVE_LABEL_PREFIX = /^your\s+/i;
/** The one name for a data source with no timer: a schedule that is off, or none at all. */
export const MANUAL_SCHEDULE_WORDS = "Only when you choose Sync now";

/**
 * Set only by `saysSyncStopped`: the row speaks for the whole run ("the last sync stopped ..."). `sourceAnswer` refuses
 * such a row when the newest sync finished, and the type is what carries that, not the wording. Per-stream gap language
 * ("Not copied: ...") is never a stop row.
 */
type StopClaim = { readonly stop: "unexplained" | "explained"; /** The server's own required action for the owner backs this row's step, so a finished sync keeps the step and Needs you; only the words change. */ readonly keepsOwnerStep?: true };
type MatchedStatus = Omit<SourceStatusWords, "needsYou"> & { sentence: SourceStateSentence; problem: boolean; /** The owner must act, whether or not this page has an action to offer for it. */ needsOwner?: boolean } & Partial<StopClaim>;

/** The only way to build a row that says a sync stopped. */
function saysSyncStopped(status: Omit<MatchedStatus, "stop" | "keepsOwnerStep">, kind: StopClaim["stop"] = "explained", keepsOwnerStep = false): MatchedStatus {
  return { ...status, stop: kind, ...(keepsOwnerStep ? { keepsOwnerStep: true as const } : {}) };
}

export interface SourceAnswer extends SourceStatusWords { sentence: SourceStateSentence; problem: boolean }

/** A sentence for the data source's own page. `slot` names a fact only the page holds. */
export interface SourceStateSentence {
  text: string;
  slot: "what_is_kept_and_what_set_up_again_does" | "what_you_can_do" | null;
  /** The text is the overdue schedule sentence ("It should check about every hour, but the last successful sync was …"): the Schedule row does not say it again. */
  overdueScheduleStated?: true;
}

export interface SourceStatusOptions {
  /** The service presentation name when the caller already has the manifest. */
  serviceName?: string;
  /** Set from a separate schedule read when attempted. Otherwise use the schedule in the current summary. */
  scheduleConfirmed?: boolean;
  now: Date;
  /** The person's language and zone, for a time the words name ("has not synced since …"). Left out: the default language and `offset`. */
  language?: string;
  zone?: PersonZone;
  /**
   * Whether the data source's own page has an address where the person can
   * update its sign-in. Only that page knows (it reads the connector's setup
   * needs). Elsewhere, a paused archive uses the shared "Continue" label and
   * links to the page, which then decides.
   */
  offset?: number;
  /** Whether whoever is reading owns the runs. Absent falls back to the row's `viewer_is_run_owner` (set when the console read it), then to false: neutral words. Decides "You stopped this sync." versus "This sync was stopped." */
  viewerIsRunOwner?: boolean;
  pendingDetails?: boolean;
  /**
   * An update is ready for this data source's connector (the Settings packages table's `canUpdate`, read by the page for
   * a source whose newest stop needs one: see `stopNeedsUpdate`). Absent means the page did not read it, and the row says nothing about updates.
   */
  updateReady?: boolean;
  /** The person reading may update connectors for everyone on the install (`personMayChangeInstall`). Absent means no: a page that does not say gets no Update. */
  viewerCanUpdateConnectors?: boolean;
  signInRepairAvailable?: boolean;
  /** The manifest's streams, so a record kind has the same name here as on the source page. */
  streams?: readonly StreamManifestEntry[];
}

export function connectedAccountCountWords(count: number): string {
  return `${countWords(count, { one: "account", other: "accounts" }, DEFAULT_LANGUAGE)} connected`;
}

/** The label of the step that leads to the sync where a security code is entered. */
export const ENTER_THE_CODE = "Enter the code";

/** The label of the step that leads to the running sync that waits for the person: a sign-in, a check, an approval. */
export const FINISH_THE_STEP = "Finish the step";

/** The label of the step that shows what to do at the computer that holds the data. Short: it must fit a row beside the row menu. */
export const DEVICE_STEPS_LABEL = "What to do";

/** The person every time here is worded for: their language and zone, else the default language and the offset (the server's own when none was reported). */
function personOf(options: Pick<SourceStatusOptions, "now" | "language" | "zone" | "offset">): { language: string; zone: PersonZone } {
  return { language: options.language ?? DEFAULT_LANGUAGE, zone: options.zone ?? options.offset ?? -options.now.getTimezoneOffset() };
}

/** One form for "when" on every page: the relative phrase from the one helper ("10 days ago"; a date from 7 days). No time clause without a usable timestamp. */
function formatWhen(value: string | null, options: Pick<SourceStatusOptions, "now" | "language" | "zone" | "offset">): string | null {
  if (!value) return null;
  const phrase = relativeTime(value, { now: options.now.getTime(), ...personOf(options) });
  return phrase === TIME_NOT_AVAILABLE ? null : phrase;
}

function action(kind: SourceStatusActionKind, label: string, filled: boolean): SourceStatusAction {
  return { kind, label, filled };
}

function ownerAction(source: RefConnectorSummary): RefRequiredAction | null {
  return source.rendered_verdict?.required_actions.find((item) => item.audience === "owner" && item.kind !== "reattach_schedule") ?? null;
}

function pendingProviderCodeRunId(source: RefConnectorSummary): string | null {
  const required = ownerAction(source);
  if (source.owner_state?.resolver !== "needs_owner" || required?.surface?.kind !== "provider_interaction" ||
      required.target?.kind !== "sync") return null;
  const needsCode = source.connection_health.conditions?.some(condition =>
    condition.type === "AttentionClear" && condition.reason === "otp_required" && condition.status !== "true");
  return needsCode ? required.target.run_id : null;
}

/**
 * The running sync has asked the person for something other than a code and waits for the answer. Only the server's open
 * request for this same sync proves it: a request from an earlier sync says nothing about the one that runs now.
 */
function activeSyncWaitsForStep(source: RefConnectorSummary): boolean {
  const required = ownerAction(source);
  const running = source.last_run;
  if (source.owner_state?.resolver !== "needs_owner" || required?.surface?.kind !== "provider_interaction" ||
      required.target?.kind !== "sync" || !running || running.run_id !== required.target.run_id || !isActiveRunStatus(running.status)) return false;
  return source.connection_health.conditions?.some(condition =>
    condition.type === "AttentionClear" && condition.reason !== "otp_required" && condition.status === "false") ?? false;
}

export function activePendingCodeRunId(source: RefConnectorSummary): string | null {
  const target = pendingProviderCodeRunId(source);
  const running = source.last_run;
  return target && running?.run_id === target && isActiveRunStatus(running.status) ? target : null;
}

/**
 * The server refused a manual start (`manual_start.admitted === false`: a provider-pressure cooldown, a run already
 * going, a connector it cannot run). It is that fact and no other: no stop, hint or retry schedule decides it.
 */
export function manualStartRefused(source: Pick<RefConnectorSummary, "manual_start">): boolean {
  return source.manual_start?.admitted === false;
}

/**
 * The server gave no answer (`manual_start: null`): a connection it did not ask (a device that pushes its own data, a
 * paused or inactive one), an install whose check was left for later because one page checks only so many installs,
 * or a read that failed. That is a state of its own, neither "admitted" nor "refused": nothing says a start would work,
 * so nothing offers one. An answer field that is absent (sample data, an older server) is not this: nothing asked.
 */
export function manualStartUnknown(source: Pick<RefConnectorSummary, "manual_start">): boolean {
  return source.manual_start === null;
}

/**
 * Nothing may promise a manual start: the server refused one, or could not say. Every surface that starts an ordinary
 * sync reads this one definition. The server still checks again when the person presses.
 */
export function manualStartWithheld(source: Pick<RefConnectorSummary, "manual_start">): boolean {
  return manualStartRefused(source) || manualStartUnknown(source);
}

/** The words for a start that is not on offer: the server's own refusal (its reason and its time), or that it cannot say yet. Null when a start is on offer. */
export function manualStartWithheldWords(source: RefConnectorSummary, options: Pick<SourceStatusOptions, "now" | "language" | "zone" | "offset">, name?: string): string | null {
  if (manualStartRefused(source)) return manualStartRefusalSentence(source.manual_start, options.now, personOf(options), name ?? dataSourceServiceName({ display_name: source.connector_display_name }, source.connector_id), source);
  return manualStartUnknown(source) && canActOnSource(source) ? firstSyncWords.startUnknown : null;
}

/**
 * The one rule for "this source can be started by hand now": the kind of source and its lifecycle (structure), and the
 * server's own admission answer. Only an answer that admits (or sample data with no answer field) offers a start;
 * a refusal and a missing answer both withhold it. Nothing here infers admission from a stop, a hint or a schedule.
 */
export function canStartSync(source: RefConnectorSummary): boolean {
  return canActOnSource(source) && !source.archive && !manualStartWithheld(source);
}

/**
 * The one rule for a plain "Sync now". A source that is only half set up can be started, to run or retry its first
 * sync, but it has nothing to sync "now": its own setup step is what it offers.
 */
export function canOfferSyncNow(source: RefConnectorSummary): boolean {
  return canStartSync(source) && source.status !== "draft";
}

/**
 * The structure half of `canStartSync`: the kind of source and its lifecycle, with no admission. An action that is not a
 * sync (signing in again, entering the key again) needs only this: a refused manual sync never hides it.
 */
export function canActOnSource(source: RefConnectorSummary): boolean {
  return source.source_kind !== "local_device" &&
    source.source_kind !== "manual" &&
    !isConnectorNotInstalled(source) &&
    source.status !== "paused" &&
    source.status !== "revoked" &&
    source.source_visibility !== "setup_failed" &&
    !source.revoked_at;
}

/** Every kind of action that starts an ordinary manual sync: the server's refusal removes all of them, not only "Sync now". */
const STARTS_ORDINARY_SYNC: ReadonlySet<SourceStatusAction["kind"]> = new Set(["sync_now", "retry_first_sync"]);

/** The server's own owner actions that are a sync under another name. */
const SERVER_ACTIONS_THAT_SYNC: ReadonlySet<string> = new Set(["refresh_now", "retry_gap"]);

/** The one rule for "the owner must do this": the status table marks a required action filled; an optional one (Sync now, View this device, Review result) is not. */
export function actionIsRequired(action: SourceStatusAction | null): boolean {
  return action?.filled === true;
}

function syncAction(source: RefConnectorSummary): SourceStatusAction | null {
  if (source.source_kind === "local_device") return action("view_device", "View this device", false);
  return canOfferSyncNow(source) ? action("sync_now", "Sync now", false) : null;
}

function retryAfterFailure(source: RefConnectorSummary, filled = true): SourceStatusAction | null {
  return canStartSync(source) ? action("sync_now", RETRY_AFTER_FAILURE_LABEL, filled) : null;
}

/**
 * The one fact "the last sync stopped" rests on, read from the newest run. A source whose newest sync finished never
 * says a sync stopped, whatever else the server reports about it (a gap no later run can fill, stale data).
 * `sourceAnswer` asks it once, at the single exit every page reads. No run at all proves nothing either way.
 */
export function newestSyncFinished(source: Pick<RefConnectorSummary, "last_run">): boolean {
  return isFinishedRunStatus(source.last_run?.status);
}

/** What is true of a source whose newest sync finished but that the server marks as having a problem: which kinds were not copied, else only when it last synced. Existing wording only. */
function finishedSyncWords(source: RefConnectorSummary, options: SourceStatusOptions): string {
  const when = formatWhen(lastSuccessfulSync(source), options);
  const lines = notCopiedSentences(source, options);
  if (lines.length > 0) return `${lines.join(" ")}${when ? ` Last synced ${when}.` : ""}`;
  // Items still missing but too few to say on this line are in the Details fold; this line says only when it last synced.
  if (when && allGapKinds(source).length > 0) return `Last synced ${when}.`;
  return `Synced${when ? ` ${when}` : ""}.`;
}

/**
 * What replaces a stop row when the newest sync finished: the words, and also the control, tone and Needs-you group of a
 * source that synced. The stopped row's retry, problem badge and Needs-you entry go with it. A repair a gap itself supports
 * ("Sign in again") is not a stop row, so it never comes through here.
 */
function finishedAnswer(source: RefConnectorSummary, options: SourceStatusOptions, stopped: MatchedStatus): MatchedStatus {
  const sentence = finishedSyncWords(source, options);
  // The row's status line carries no full stop (the healthy path's "Synced {when}"); the source page's sentence keeps it.
  const words = sentence.replace(/\.$/u, "");
  if (stopped.keepsOwnerStep) return { ...stopped, stop: undefined, keepsOwnerStep: undefined, words, sentence: { text: sentence, slot: null } };
  return { row: stopped.row, words, tone: "plain", action: null, needsOwner: false, sentence: { text: sentence, slot: null }, problem: notCopiedSentences(source, options).length > 0 };
}

export function sourceNeverConnected(source: RefConnectorSummary): boolean {
  return source.source_visibility === "setup_failed";
}

// These are the two exact CTAs authored only by the unmeasured-completeness
// branch in runtime/rendered-verdict.ts. Unknown or changed server copy stays
// on the maintainer path; never infer this exception from code_fix alone.
export function onlyUnmeasuredCompleteness(source: RefConnectorSummary): boolean {
  const actions = source.rendered_verdict?.required_actions ?? [];
  const item = actions[0];
  return Boolean(lastSuccessfulSync(source)) &&
    (!source.last_run || isFinishedRunStatus(source.last_run.status)) &&
    actions.length === 1 &&
    item?.audience === "maintainer" && item.kind === "code_fix" && !item.terminal &&
    item.satisfied_when.kind === "none" && item.surface?.kind === "maintainer" &&
    (item.cta.replaceAll(/'/gu, "’") === "Some data from this source isn’t being measured yet" ||
      item.cta === "Some data from this source ended before it could be measured, and this one-time import will not run again");
}

/** The one sentence for a copy DataConnect cannot yet check. The list row says "Synced {when}" only. */
/** The cause of a failure is unknown. */
export const UNKNOWN_CAUSE = "DataConnect couldn’t tell why.";
export const UNMEASURED_CAVEAT = "DataConnect can’t yet tell whether it got everything. Nothing for you to do.";

/** The sentence for a source whose last copy is old. Says "a refresh is due" only when a schedule is on. */
function refreshRow(source: RefConnectorSummary, name: string, when: string | null, options: SourceStatusOptions): MatchedStatus {
  const now = options.now;
  const lastSynced = when ? `${LAST_SYNCED_LABEL} ${when}` : null;
  const syncedClause = lastSynced ? `${lastSynced}.` : "";
  if (!isScheduled(source.schedule ?? null)) {
    const text = `${when ? `${syncedClause} ` : ""}DataConnect checks ${name} only when you ask.`;
    return { row: 17, words: text, tone: "plain", action: syncAction(source), sentence: { text, slot: null }, problem: false };
  }
  // Only a next check the server named, and that its scheduler will run, is promised.
  const nextDue = source.schedule?.ineligibility_reason ? null : Date.parse(source.schedule?.next_due_at ?? "");
  if (nextDue !== null && nextDue > now.getTime()) {
    const next = `Next sync ${formatRelative(source.schedule?.next_due_at, now.getTime(), personOf(options))}`;
    return { row: 17, words: when ? `${next} · last synced ${when}` : next, tone: "plain", action: syncAction(source), sentence: { text: `${next}.${when ? ` ${syncedClause}` : ""}`, slot: null }, problem: false };
  }
  // A source that is more than two intervals behind says so in the one overdue sentence, which is also the Schedule row's.
  const overdue = overdueScheduleSentence(name, source.schedule, now, lastSuccessfulSync(source), personOf(options));
  if (overdue !== null) return { row: 17, words: lastSynced ?? "Hasn’t synced yet", tone: "plain", action: syncAction(source), sentence: { text: overdue, slot: null, overdueScheduleStated: true }, problem: false };
  const cadence = formatSourceRowSchedule(source.schedule ?? null);
  const cadenceClause = cadence === "—" ? "" : `It should sync ${cadence.charAt(0).toLowerCase()}${cadence.slice(1)}.`;
  return { row: 17, words: lastSynced ?? "Hasn’t synced yet", tone: "plain", action: syncAction(source), sentence: { text: `${when ? `${syncedClause} ` : ""}${cadenceClause}`.trim() || "Hasn’t synced yet.", slot: null }, problem: false };
}

export const REINSTALL_SOURCE = REPAIR_LABEL;

export { connectorReinstallWords };

/** A running sync that met a busy save path waits and carries on by itself: it says so and offers nothing to press. */
export const WAITING_FOR_SAVE = "Waiting for DataConnect to finish saving. This sync carries on by itself.";
export const SYNCING_NOW = "Syncing now.";

/**
 * The sentence for a running sync, on every page that shows it. The page hands in its own instant, language and zone,
 * so the source page and the sync page write "Started 3 minutes ago" from the same inputs in the same words.
 */
export function syncingSentence(startedAt: string | null, options: Pick<SourceStatusOptions, "now" | "language" | "zone" | "offset">, waitingForSave = false): string {
  if (waitingForSave) return WAITING_FOR_SAVE;
  const started = formatWhen(startedAt, options);
  return `${SYNCING_NOW}${started ? ` Started ${started}.` : ""}`;
}

/** A running sync needs nothing from the person, so it is drawn in the neutral tone, not the accent one. */
function syncingStatus(startedAt: string | null, options: SourceStatusOptions, waitingForSave = false): MatchedStatus {
  return {
    row: 11,
    words: waitingForSave ? WAITING_FOR_SAVE : "Syncing now",
    tone: "plain",
    action: null,
    sentence: { text: syncingSentence(startedAt, options, waitingForSave), slot: null },
    problem: false,
  };
}

function pausedSentence(source: RefConnectorSummary, options: SourceStatusOptions, when: string | null): string {
  if (source.source_kind === "local_device") {
    return `Paused on ${source.local_device_progress?.device_name ?? "the computer that holds this data"}. Resume it there.`;
  }
  const lastSync = when ? ` Last synced ${when}.` : "";
  const language = options.language ?? DEFAULT_LANGUAGE;
  if (options.signInRepairAvailable && keptSecretWord(source.credential_kind) !== "key") {
    return `Paused. ${recordsKept(language, ["records", "sign-in"])}${lastSync}`;
  }
  return `Paused. ${recordsKept(language)}${lastSync}`;
}

/** Whether signing in again returns to this same connection. An older reference does not say: then only a provider sign-in is unknown, and unknown is no. */
export function signInReturns(source: RefConnectorSummary): boolean {
  return source.sign_in_returns_to_this_connection ?? source.source_binding_kind !== "provider_auth_account";
}

function lifecycleRow(
  source: RefConnectorSummary,
  projection: ReturnType<typeof projectSourceActionability>,
  options: SourceStatusOptions
): MatchedStatus | null {
  const {signInRepairAvailable} = options;
  const name = serviceNameOf(source, options);
  const when = formatWhen(lastSuccessfulSync(source), options);
  if (projection.renderedStatus.kind === "archived") return { row: 1, words: "Removed", tone: "faint", action: null , sentence: { text: ARCHIVED_SENTENCE, slot: null }, problem: false };
  if (projection.renderedStatus.kind === "setup_failed") {
    const text = sourceNeverConnected(source) ? `${name} was never connected.` : "Setup was never completed.";
    return {row:2,needsOwner:false,words:text,tone:"faint",action:action("continue_setup","Set up again",true),sentence:{text,slot:null},problem:true};
  }
  if (projection.revoked) {
    // A removed source comes back, except an imported archive (nothing to sync from) and one a new sign-in would not return to.
    const back = source.source_binding_kind !== "historical_archive" && signInReturns(source);
    const text = back ? `Disconnected. ${recordsKept(options.language ?? DEFAULT_LANGUAGE)}` : needsNewSetup(name);
    return { row: 3, words: "Disconnected", tone: "faint", action: back ? action("sync_again", "Sync again", false) : action("set_up_again", "Set up again", false), sentence: { text, slot: null }, problem: false };
  }
  if (isConnectorNotInstalled(source)) {
    const state = source.connector_implementation?.state;
    if (state === "restoring") {
      const text = `Restoring the ${name} connection…`;
      return { row: 4, words: text, tone: "faint", action: null, sentence: { text, slot: null }, problem: false };
    }
    let text = connectorReinstallWords(name);
    if (state === "not_published") {
      text = `${name} can’t sync in this version of DataConnect yet. ${recordsKept(options.language ?? DEFAULT_LANGUAGE)}`;
    } else if (state === "catalog_unavailable") {
      text = `${name} can’t sync while DataConnect can’t check the connector catalog. ${recordsKept(options.language ?? DEFAULT_LANGUAGE)}`;
    }
    const installAction = state === "not_installed" ? action("install", REINSTALL_SOURCE, true) : null;
    return { row: 4, words: text, tone: state === "not_published" ? "plain" : "attention", action: installAction, sentence: { text, slot: null }, problem: true };
  }

  const resolver = source.owner_state?.resolver;
  const lastRun = source.last_run;
  const activeRun = lastRun && isActiveRunStatus(lastRun.status);
  const requiredAction = ownerAction(source);
  // The server names the pending step in the health conditions (AttentionClear
  const waitingForCode = pendingProviderCodeRunId(source) !== null;
  const waitingForStep = activeSyncWaitsForStep(source);
  const waitingOnActiveRun = waitingForStep || activePendingCodeRunId(source) !== null;
  if (!projection.paused && activeRun && !waitingOnActiveRun) {
    return syncingStatus(lastRun.started_at ?? null, options, Boolean(lastRun.waiting_for_save));
  }

  switch (source.terminal_setup_disposition) {
    case "unverified_missing_counts": {
      const serverAction = ownerAction(source);
      const renderableServerAction = serverAction && serverAction.satisfied_when.kind !== "none";
      const fallbackAction = source.source_kind === "local_device"
        ? syncAction(source)
        : source.status === "paused"
          ? action("resume", "Resume", false)
          : syncAction(source);
      const firstSyncAction = fallbackAction?.kind === "sync_now"
        ? { ...fallbackAction, label: "Try again" }
        : fallbackAction;
      return {
        row: 5,
        words: firstSyncWords.noneConfirmed(name),
        tone: "attention",
        action: renderableServerAction
          ? action("review_setup", "Review setup", true)
          : firstSyncAction ? { ...firstSyncAction, filled: true } : null,
      sentence: { text: firstSyncWords.noneConfirmed(name), slot: "what_you_can_do" }, problem: true };
    }
    case "unverified_zero":
      return { row: 6, words: firstSyncWords.noneConfirmed(name), tone: "attention", action: action("retry_first_sync", "Try again", true) , sentence: { text: `${firstSyncWords.noneConfirmed(name)} ${EMPTY_FIRST_SYNC_CHECK}`, slot: "what_you_can_do" }, problem: true };
    case "verified_empty":
      return { row: 7, words: firstSyncWords.empty(name).replace(FINAL_STOP, ""), tone: "plain", action: action("review_result", "Review result", false) , sentence: { text: firstSyncWords.empty(name), slot: "what_you_can_do" }, problem: false };
  }

  if (projection.paused) {
    // A recovered archive usually has no sign-in on this server, so resuming it
    // alone makes the next sync fail. Updating the sign-in resumes it too (the
    // server resumes a paused archive when it saves the sign-in). Resume is the
    // next step only when there is no sign-in to update.
    const pausedAction = source.source_kind === "local_device"
      ? action("view_device", "View this device", false)
      : source.source_binding_kind === "historical_archive"
        ? signInRepairAvailable === false
          ? action("resume", "Resume", false)
          : action("repair_credential", "Resume", false)
        : action("resume", "Resume", false);
    return { row: 10, words: when ? `Paused · last synced ${when}` : "Paused", tone: "faint", action: pausedAction , sentence: { text: pausedSentence(source, options, when), slot: null }, problem: false };
  }
  const setupStop = lastRun?.failure_reason ?? lastRun?.terminal_reason ?? "";
  if (!activeRun && (resolver === "setup_in_progress" || resolver === "needs_owner" && !lastSuccessfulSync(source) && sourceRecordCount(source).count === 0) && STOPPED_REASONS.includes(setupStop) && setupStop !== "system_cancelled") {
    const own = options.viewerIsRunOwner ?? source.viewer_is_run_owner ?? false;
    const text = own ? firstSyncWords.stoppedSetup : "Setup was stopped.";
    return { row: 9, needsOwner: false, words: text.replace(FINAL_STOP, ""), tone: "faint", action: action("continue_setup", firstSyncWords.startAgain, false), sentence: { text, slot: null }, problem: false };
  }
  if (resolver === "needs_owner" && requiredAction?.kind === "retry_gap") {
    const olderItems = olderItemsStatus(source, options, name);
    if (olderItems && (olderItems.problem || automaticRetry(source, options.now))) {
      return olderItems;
    }
  }
  if (resolver === "needs_owner") {
    const surface = requiredAction?.surface?.kind;
    // A collector on another computer owns this data: its answer is the
    // device sentence and next step even when the server names no owner step.
    const isDevice = surface === "local_device" || source.source_kind === "local_device";
    const devicePlaceRefused = requiredAction?.remediation?.cause === "saved_place_refused";
    if (isDevice && !devicePlaceRefused && source.local_device_progress?.records_pending === 0) {
      return { row: 20, words: "No records are waiting to be sent", tone: "plain", action: null , sentence: { text: "No records are waiting to be sent.", slot: null }, problem: false };
    }
    const unknownStep = !waitingForCode && !waitingForStep && surface === "provider_interaction" && (!requiredAction?.target || requiredAction.cta === "Complete the requested action");
    if (!isDevice && !waitingForCode && !waitingForStep && (unknownStep || !requiredAction)) {
      // The server names no step here. The latest run's own sign-in step, when it has one, is the answer.
      const repair = failedRunAnswer(source, options, name);
      if (repair?.action?.kind === "repair_sign_in") return repair;
    }
    const devicePending = source.local_device_progress?.records_pending;
    const deviceName = source.local_device_progress?.device_name;
    const deviceHasSteps = Boolean(requiredAction?.remediation?.commands.some(command=>substituteCommandTemplate(command.command_template,{connectionId:source.connection_id,connectorId:source.connector_id,sourceInstanceId:source.local_device_progress?.source_instance_id ?? null,providerUrl:null}) !== null)) ||
      (!requiredAction?.remediation && summarizeOutboxStallRemediation(source.connection_health, source.local_device_progress) !== null);
    // The one thing waiting there is the note about the failed run, so this never counts unsent records.
    const deviceReadNothing = requiredAction?.remediation?.cause === "run_ended_without_records";
    const deviceText = devicePlaceRefused
      ? `DataConnect cannot save how far it has read ${name}, so every run reads the same part again and may not reach the rest. The server, or a proxy in front of it, refused a message that was too large. Update DataConnect on ${deviceName ?? "the computer that holds this data"}. If a proxy stands in front of this server, let it accept messages of up to 50 MB.`
      : deviceReadNothing
      ? `The last run on ${deviceName ?? "the computer that holds this data"} stopped before it read anything new from ${name}. Run it there again to see the reason.`
      : deviceHasSteps && typeof devicePending === "number" && devicePending > 0
      ? `The computer that holds this data${deviceName ? ` (${deviceName})` : ""} could not send ${countWords(devicePending, { one: "record", other: "records" }, options.language ?? DEFAULT_LANGUAGE)}.`
      : `Open DataConnect on ${deviceName ?? "the computer that holds this data"} and look for a message about ${name}.`;
    let sentence: string;
    let words: string;
    if (waitingForCode) {
      sentence = `${name} is waiting for a security code.`;
      words = sentence;
    } else if (isDevice) {
      sentence = deviceText;
      words = devicePlaceRefused || deviceReadNothing || (typeof devicePending === "number" && devicePending > 0)
        ? deviceText.replace(FINAL_STOP, "") : "Needs attention on your device";
    } else if (unknownStep || !requiredAction) {
      sentence = unknownSyncStop();
      words = sentence;
    } else if (surface === "browser_session") {
      sentence = `${needsYouOf(name)} to sign in again.`;
      words = `${NEEDS_YOU} to sign in again`;
    } else if (surface === "stored_credential") {
      const secret = savedSecretNoun(source.credential_kind);
      sentence = `${name} needs its saved ${secret} updated.`;
      words = `Needs its saved ${secret} updated`;
    } else {
      sentence = `${name} is waiting for you to finish a step.`;
      words = surface === "provider_interaction" ? "Waiting for you to finish a step" : NEEDS_YOU;
    }
    const row = {
      row: 8,
      needsOwner: true,
      words,
      sentence: {text:sentence,slot:null}, problem:true,
      tone: "attention",
      action: waitingForCode ? action("server_cta", ENTER_THE_CODE, true) : waitingForStep ? action("server_cta", FINISH_THE_STEP, true) : isDevice ? (deviceHasSteps ? action("server_cta", DEVICE_STEPS_LABEL, true) : null) : unknownStep || !requiredAction ? (canStartSync(source) ? action("sync_now", "Try again", true) : null) : requiredAction ? action("server_cta", surface === "stored_credential" ? savedSecretUpdateLabel(source.credential_kind) : requiredAction.cta, true) : null,
    } satisfies Omit<MatchedStatus, "stop">;
    // A finished sync keeps the owner's step only on concrete, current evidence: the server's own required action. A stale
    // needs_owner resolver with no required action proves no step, so it reads as synced and is not under Needs you.
    return !waitingForCode && !isDevice && (unknownStep || !requiredAction) ? saysSyncStopped(row, "unexplained", Boolean(requiredAction)) : row;
  }
  if (resolver === "setup_in_progress") {
    return { row: 9, words: "Setup in progress", tone: "attention", action: action("continue_setup", "Continue setup", true) , sentence: { text: "Setup is in progress.", slot: null }, problem: true };
  }
  return null;
}

// Compatibility for reference servers that do not yet send a pill code.
const LEGACY_VERDICT_CODES: ReadonlyMap<string, string> = new Map([
  ["Missing optional data", "missing_optional_data"],
  ["Some records stuck", "records_stuck"],
  ["Missing data", "missing_data"],
  ["Can’t collect", "cannot_collect"],
  // Older responses spell the label with a straight apostrophe; accept it as an input.
  ["Can’t collect".replace("’", "'"), "cannot_collect"],
  ["Import complete", "import_complete"],
  ["Needs refresh", "needs_refresh"],
  ["Not measured", "not_measured"],
  ["Healthy", "healthy"],
  ["Collected, not independently checked", "collected_unverified"],
]);

function verdictCode(source: RefConnectorSummary): string | undefined {
  const pill = source.rendered_verdict?.pill;
  if (!pill) return undefined;
  return pill.code ?? LEGACY_VERDICT_CODES.get(pill.label) ?? "unknown";
}

function fallbackPillRow(source: RefConnectorSummary, options: SourceStatusOptions): MatchedStatus | null {
  const name = serviceNameOf(source, options);
  const code = verdictCode(source);
  if (!code) return null;
  const when = formatWhen(lastSuccessfulSync(source), options);
  const withWhen = (prefix: string) => when ? `${prefix} · last synced ${when}` : prefix;
  const partly = (row: 14 | 15 | 16, words: string): MatchedStatus => ({ row, words: withWhen(words), tone: "plain", action: null, seeLastSync: true, sentence: { text: `${withWhen(words)}.`, slot: null }, problem: true });
  if (code === "missing_optional_data") return partly(14, SOME_OPTIONAL_MISSING);
  if (code === "records_stuck") return partly(15, SOME_NOT_SAVED);
  if (code === "missing_data") return partly(16, SOME_NOT_COPIED);
  if (code === "cannot_collect") return partly(16, `DataConnect can’t copy from ${name} right now`);
  if (code === "import_complete") return { row: 18, words: when ? `Imported ${when}` : "Imported", tone: "plain", action: null , sentence: { text: `${when ? `Imported ${when}` : "Imported"}. This was a one-time import; it does not sync on its own.`, slot: null }, problem: false };
  if (code === "needs_refresh") return refreshRow(source, name, when, options);
  if (code === "not_measured") {
    if (sourceHasSynced(source)) return { row: 21, words: when ? `Synced ${when}` : "Synced", tone: "plain", action: null , sentence: { text: `Synced${when ? ` ${when}` : ""}.`, slot: null }, problem: false };
    return { row: 23, words: source.source_kind === "manual" ? "Nothing imported yet" : "Not synced yet", tone: "plain", action: syncAction(source) , sentence: { text: source.source_kind === "manual" && !lastSuccessfulSync(source) ? "Nothing imported yet. Add an export to copy your records." : `${(source.source_kind === "manual" ? "Nothing imported yet" : "Not synced yet") .replace(FINAL_STOP, "")}.`, slot: null }, problem: false };
  }
  if (code === "healthy" || code === "collected_unverified") {
    return { row: 20, words: when ? `Synced ${when}` : "Synced", tone: "plain", action: null , sentence: { text: source.local_device_progress?.records_pending === 0 && source.owner_state?.resolver === "needs_owner" ? "No records are waiting to be sent." : `Synced${when ? ` ${when}` : ""}.${source.connection_health.lateness?.state === "late" || source.connection_health.lateness?.state === "overdue" ? " The next sync is late." : ""}`, slot: null }, problem: false };
  }
  return unknownState(source);
}

/** Said when nothing the server sends tells how the source is doing. */
function unknownState(source: RefConnectorSummary): MatchedStatus {
  const nothingImported = source.source_kind === "manual" && !lastSuccessfulSync(source);
  return { row: 23, words: STATE_UNKNOWN, tone: "faint", action: null, seeLastSync: true, sentence: { text: nothingImported ? "Nothing imported yet. Add an export to copy your records." : `${STATE_UNKNOWN}.`, slot: null }, problem: false };
}

/**
 * The answer for a failed last run, or a run that finished with gaps, from that run's own
 * cause (the failure, or the gaps' causes). With
 * `any` false it answers only when the cause is a step for the person or an
 * unavailable service (the cases the server's maintainer verdict gets wrong).
 */
/** The credential kind a manifest declares for saved sign-in details, if any. */
export function manifestCredentialKind(manifest: { setup?: unknown } | null | undefined): string | null {
  const setup = manifest?.setup;
  if (typeof setup !== "object" || setup === null || !("credential_capture" in setup)) return null;
  const capture = setup.credential_capture;
  if (typeof capture !== "object" || capture === null) return null;
  // The server reads `kind` first, then `credential_kind` (polyfill-connectors-runtime.ts).
  for (const field of ["kind", "credential_kind"] as const) {
    const value = field in capture ? (capture as Record<string, unknown>)[field] : undefined;
    if (typeof value === "string" && value !== "") return value;
  }
  return null;
}

/** A schedule is intent. Older items also need a dispatch time still in the future. */
function automaticRetry(source: RefConnectorSummary, olderItemsAt?: Date): boolean {
  const { schedule } = source;
  if (schedule?.enabled !== true || schedule.effective_mode !== "automatic" ||
      schedule.human_attention_needed || schedule.ineligibility_reason) {
    return false;
  }
  const backoff = schedule.scheduler_backoff;
  if (olderItemsAt) {
    const nextRun = backoff?.next_run_at ?? schedule.next_due_at;
    return backoff?.recommended_health_state !== "blocked" &&
      Date.parse(nextRun ?? "") > olderItemsAt.getTime();
  }
  return backoff?.backoff_applied === true && backoff.recommended_health_state === "cooling_off";
}

function retryingStatus(source: RefConnectorSummary, options: SourceStatusOptions, name: string, olderItems = false, cause?: string): MatchedStatus {
  if (olderItems) {
    // A small backlog is in Details once; the line says only when it last synced.
    const synced = formatWhen(lastSuccessfulSync(source), options);
    const sentence = synced ? `Last synced ${synced}.` : "Synced.";
    return { row: 12, words: sentence.slice(0, -1), tone: "plain", action: null, sentence: { text: sentence, slot: null }, problem: false };
  }
  const when = formatWhen(lastSuccessfulSync(source), options);
  const sentence = backoffSentence(source, options, name, cause);
  const retrying = `Trying again on its own${comingAt(source.schedule?.scheduler_backoff?.next_run_at, options)}`;
  const words = cause ? sentence : when ? `${retrying} · last synced ${when}` : retrying;
  // "Trying again" or "did not finish" speaks for the run; a cause that is a gap's own is not a stop (see `didNotComeRow`).
  // The row adds no button of its own while a retry is coming; a manual start stays open (the server admits it).
  const row = { row: 12, words, tone: "plain", action: null, sentence: { text: sentence, slot: null }, problem: true } as const;
  return cause ? { ...row } : saysSyncStopped({ ...row });
}

export type { ArmableSchedule } from "./sync-cause.ts";

/** A schedule that will try the source again by itself. */
export function scheduleIsArmed(schedule: ArmableSchedule | null | undefined, now: Date): boolean {
  return automaticRetryAt(schedule, now) !== null;
}

export function scheduleArmed(source: RefConnectorSummary, now: Date): boolean {
  return scheduleIsArmed(source.schedule, now);
}

/**
 * The last sync stopped and the cause has its own worded entry (see `WordedStop`). What the person can expect depends
 * on who started it: a scheduled check runs again by itself, a sync the person pressed does not.
 */
/** Said when an update is ready and the person reading may not apply it (the design lead's ruling 13). */
export const ASK_TO_UPDATE = "Ask an admin to update it.";
/** Said when the stop needs an update and none is ready: the row neither promises a retry nor asks anything of the person. */
export const NO_UPDATE_READY = "No update is ready yet. Nothing for you to do.";
export const UPDATE_LABEL = "Update";

/**
 * A stop only an update fixes. With an update ready the row's one control is "Update" and it is under Needs you; for
 * someone who may not update, or with none ready, the row has no control and is not under Needs you. Never a retry promise.
 */
function needsUpdateAnswer(source: RefConnectorSummary, stop: WordedStop, name: string, options: SourceStatusOptions): MatchedStatus {
  const head = stop.head(name, false);
  const canUpdate = options.viewerCanUpdateConnectors === true;
  if (options.updateReady === true && canUpdate && canUpdateConnectorFromHere(source)) {
    return { row: 16, words: head, tone: "attention", action: action("update_connector", UPDATE_LABEL, true), needsOwner: true, genericStart: true, sentence: { text: head, slot: null }, problem: true };
  }
  const text = options.updateReady === true ? `${head} ${ASK_TO_UPDATE}` : options.updateReady === false ? `${head} ${NO_UPDATE_READY}` : head;
  return { row: 16, words: text, tone: "plain", action: null, needsOwner: false, genericStart: true, sentence: { text, slot: null }, problem: true };
}

function canUpdateConnectorFromHere(source: RefConnectorSummary): boolean {
  return !source.revoked_at && source.status !== "revoked" && source.source_visibility !== "setup_failed";
}

/** The newest run stopped on a reason only an update fixes: the page then reads whether one is ready, and passes it as `updateReady`. */
export function stopNeedsUpdate(source: Pick<RefConnectorSummary, "last_run">): boolean {
  const run = source.last_run;
  if (!run || run.status !== "failed") return false;
  return resolveSyncCause({ reason: run.failure_reason ?? run.terminal_reason, connector_error: run.connector_error }, "").stop?.needsUpdate === true;
}

/**
 * A schedule is armed and this stop's entry lets it promise the retry: a run the schedule started, a stop retried
 * whenever one is armed, or one the scheduler resumes whoever started it. The one rule every page reads; a page that
 * does not know what started the run passes nothing for `triggerKind` and so promises only the stops that need none.
 */
export function stopRetriesByItself(schedule: ArmableSchedule | null | undefined, triggerKind: string | null | undefined, stop: WordedStop, now: Date, final = false): boolean {
  return !stop.connectorTerminal && !final && scheduleIsArmed(schedule, now) && (stop.retryWhenArmed === true || stop.resumedByScheduler === true || startedBySchedule(triggerKind));
}

function wordedStopAnswer(source: RefConnectorSummary, run: RefConnectorRunSummary, stop: WordedStop, name: string, options: SourceStatusOptions): MatchedStatus {
  const { now } = options;
  if (stop.needsUpdate) return needsUpdateAnswer(source, stop, name, options);
  // A bounded stop (DataConnect could not save) is tried again by the scheduler a few times, whoever started it; once the
  // last try has failed none is coming and the page says so.
  const final = stop.bounded === true && (source.saving_chain_spent === true || savingStopStep(source.saving_resume_tries ?? 0)?.final === true);
  const retryByItself = stopRetriesByItself(source.schedule, run.trigger_kind, stop, now, final);
  // No count: the run's stored figure is not this sync's own total, and beside the page's list total it reads as a contradiction.
  const stopped = stopSentence(stop, name, { copied: null, final, retryByItself, savingLimitMs: source.saving_stalled_after_ms, fileExport: source.source_kind === "manual" });
  // With no retry coming and the sync button taken away by the server's refusal, the row ends on what the server said.
  const refusal = retryByItself ? null : manualStartWithheldWords(source, options, name);
  const sentence = refusal ? `${stopped} ${refusal}` : stopped;
  // The button stays beside a retry that is coming, for a stop DataConnect's own tries can end; otherwise it follows `offersSyncAgain`.
  // With nothing coming (the last try failed, or no schedule is armed) the step is the person's, and Home counts the source.
  const syncAgain = (offersSyncAgain(stop, retryByItself) || (stop.bounded === true && stop.button)) && canStartSync(source) ? action("sync_now", stop.connectorTerminal ? RETRY_AFTER_FAILURE_LABEL : syncAgainLabel(), stop.bounded === true && !retryByItself) : null;
  // While a try is coming the stop is DataConnect's to fix, not a problem to show; the last failed try is a fault for Home.
  const problem = stop.bounded === true && retryByItself ? false : stop.failure;
  // The stop's own entry says which button is preferred (none, for a stop only an update or the runtime fixes). That is
  // a suggestion: the page's generic "Sync now" stays whenever the server admits one.
  return saysSyncStopped({ row: retryByItself ? 12 : 16, words: sentence, tone: "plain", action: syncAgain, genericStart: true, sentence: { text: sentence, slot: null }, problem }, isUnknownStop(stop) ? "unexplained" : "explained");
}

/**
 * The newest run was the last automatic try of a chain of saving stops, and DataConnect closing cut it short. The
 * server says so as its own fact (`saving_chain_spent`); this reads it before the run is worded as a plain interruption,
 * which would hide that saving stopped and nothing will try again.
 */
function spentChainAnswer(source: RefConnectorSummary, run: RefConnectorRunSummary, name: string, options: SourceStatusOptions): MatchedStatus | null {
  const cutShort = run.status === "abandoned" || run.terminal_reason === CUT_OFF_REASON;
  return source.saving_chain_spent === true && cutShort ? wordedStopAnswer(source, run, SPENT_SAVING_CHAIN_STOP, name, options) : null;
}

/** The source’s own syncs took DataConnect down: it waits before the next one, and after several for the person. */
function crashedAnswer(source: RefConnectorSummary, name: string, options: SourceStatusOptions): MatchedStatus | null {
  const { schedule } = source;
  const hold = schedule?.hold;
  if (hold?.reason !== "crashed") return null;
  const waits = hold.start === "person";
  if (!(waits || schedule?.next_due_at)) return null;
  const now = options.now.getTime();
  const coming = Date.parse(schedule?.next_due_at ?? "") > now ? formatRelative(schedule?.next_due_at, now, personOf(options)) : "soon";
  const text = waits
    ? `DataConnect closed unexpectedly ${hold.crashes} times while ${name} was syncing, so ${name} is waiting for you.${refusalTail(source, options)}`
    : `DataConnect closed unexpectedly while ${name} was syncing. It will try again ${coming}.`;
  return { needsOwner: waits, row: waits ? 16 : 12, words: text, tone: waits ? "attention" : "plain", action: canStartSync(source) ? action("sync_now", syncAgainLabel(), waits) : null, genericStart: true, sentence: { text, slot: null }, problem: waits };
}

/** The source opens a browser and this computer has no private display for it. A good sync that the person started does not change that. */
function displayMissingAnswer(source: RefConnectorSummary): MatchedStatus | null {
  const run = source.last_run;
  const refused = (run?.failure_reason ?? run?.terminal_reason) === PRIVATE_DISPLAY_UNAVAILABLE;
  const { schedule } = source;
  if (!(refused || schedule?.hold?.reason === "display_missing")) return null;
  const canStart = canOfferSyncNow(source);
  // The server looked again and holds nothing back: there is a display by now, or the connector needs none. A server
  // older than the field, or a schedule that is off, says nothing about that.
  if (schedule?.enabled && schedule.hold === null) {
    const text = `${PRIVATE_DISPLAY_WAS_UNAVAILABLE_SENTENCE} ${TRY_AGAIN_AT_NEXT_CHECK}`;
    return { needsOwner: false, row: 12, words: text, tone: "plain", action: canStart ? action("sync_now", "Sync now", false) : null, sentence: { text, slot: null }, problem: false };
  }
  const text = canStart ? PRIVATE_DISPLAY_UNAVAILABLE_SENTENCE : PRIVATE_DISPLAY_UNAVAILABLE_NO_START_SENTENCE;
  return { needsOwner: true, row: 16, words: text, tone: "attention", action: canStart ? action("sync_now", "Sync now", true) : null, sentence: { text, slot: null }, problem: true };
}

/** A run the person stopped, or that DataConnect closing cut off: neither is a failure, and each has its own words. */
function endedRunAnswer(source: RefConnectorSummary, name: string, options: SourceStatusOptions): MatchedStatus | null {
  const run = source.last_run;
  if (!run || (run.status !== "cancelled" && run.status !== "abandoned")) {
    return null;
  }
  const spent = spentChainAnswer(source, run, name, options);
  if (spent) {
    return spent;
  }
  const { stop } = resolveSyncCause({ reason: run.failure_reason ?? run.terminal_reason, connector_error: run.connector_error }, name, { viewerIsRunOwner: options.viewerIsRunOwner ?? source.viewer_is_run_owner ?? false });
  const answer = stop ? wordedStopAnswer(source, run, stop, name, options) : null;
  return answer && source.schedule?.hold?.reason === "asked_cut" ? { ...answer, needsOwner: true, tone: "attention" } : answer;
}

/** The server's refusal as a trailing sentence, or nothing: for a row that ends on a stop with no sync to offer. */
function refusalTail(source: RefConnectorSummary, options: SourceStatusOptions): string {
  const refusal = manualStartWithheldWords(source, options, serviceNameOf(source, options));
  return refusal ? ` ${refusal}` : "";
}

function failedRunAnswer(source: RefConnectorSummary, options: SourceStatusOptions, name: string, any = false): MatchedStatus | null {
  const run = source.last_run;
  if (!run) {
    return null;
  }
  const failed = run.status === "failed";
  const spent = failed ? spentChainAnswer(source, run, name, options) : null;
  if (spent) {
    return spent;
  }
  // A run that finished with gaps has no failure, but each gap carries its own cause.
  const gaps = Array.isArray(run.known_gaps) ? run.known_gaps : [];
  if (!failed && gaps.length === 0) {
    return null;
  }
  const neverSynced = source.source_binding_kind === "static_secret" && !lastSuccessfulSync(source) && sourceRecordCount(source).count === 0;
  const reported = failed
    ? resolveSyncCause({ reason: run.failure_reason ?? run.terminal_reason, connector_error: run.connector_error }, name, { viewerIsRunOwner: options.viewerIsRunOwner ?? source.viewer_is_run_owner ?? false, credentialKind: source.credential_kind })
    : resolveSyncCause({ connector_error: gaps }, name, { credentialKind: source.credential_kind });
  const cause = neverSynced ? refusedDetails(reported) : reported;
  if (failed && cause.signInPageUnexpected) {
    const text = signInPageNeedsYou(name);
    return { needsOwner: true, row: 16, words: text, tone: "attention", action: null,
      sentence: { text, slot: null }, problem: true };
  }
  if (failed && cause.stop) {
    return wordedStopAnswer(source, run, cause.stop, name, options);
  }
  if (failed && !cause.known) {
    const needsOwner = source.source_work === "needs_owner";
    // The third failed scheduled check: the schedule is still armed, so the row says what happened
    // instead of promising another check. With no successful sync there is no time to name.
    const armed = scheduleArmed(source, options.now);
    const thirdFailure = armed && (source.scheduled_failure_streak ?? 0) >= 3;
    const lastSynced = lastSuccessfulSync(source);
    const synced = lastSynced !== null && !Number.isNaN(Date.parse(lastSynced));
    const sentence = thirdFailure && synced
      ? `${name} has not synced since ${formatLocalTime(lastSynced, { language: options.language ?? DEFAULT_LANGUAGE, now: options.now.getTime(), zone: options.zone ?? options.offset ?? 0 })}. The last 3 checks did not finish.`
      : thirdFailure
        ? `${name} has not synced yet. The last 3 checks did not finish.`
        : `${cause.sentence}${armed ? ` ${TRY_AGAIN_AT_NEXT_CHECK}` : refusalTail(source, options)}`;
    return saysSyncStopped({ needsOwner, row: 16, words: sentence, tone: "plain", action: canStartSync(source) ? action("sync_now", RETRY_AFTER_FAILURE_LABEL, needsOwner) : null, sentence: { text: sentence, slot: null }, problem: true }, cause.known ? "explained" : "unexplained");
  }
  // `action`: a known cause that leaves the person something to do or check is said, whatever the server's own state is.
  if (!(failed && (any || cause.action !== null) || cause.needsPerson || cause.unavailable)) {
    return null;
  }
  // A connection that has never completed a run was never signed in, so a rejected
  // credential is wrong details to check, not a sign-in to redo.
  const neverCompleted = neverSynced && source.source_binding_kind === "static_secret" && (cause.credentialRejected === true || cause.newSignInAsked === true);
  const wrongDetails = neverCompleted ? rejectedCredentialWords(name, source.credential_kind, cause.credentialRejected === true) : null;
  const sentence = wrongDetails ? wrongDetails.sentence : cause.sentence;
  // When the service is unavailable or has asked us to slow down, a retry is optional.
  const retryOptional = cause.slowDown || cause.unavailable;
  // A slow-down has no authored action of its own.
  const label = wrongDetails ? wrongDetails.action : cause.action ?? (cause.slowDown ? RETRY_AFTER_FAILURE_LABEL : null);
  if (!cause.needsPerson && automaticRetry(source)) {
    return retryingStatus(source, options, name, false, cause.known ? sentence : undefined);
  }
  // A stop that is fixed by a sync and has none to offer, because the server refused one, says what the server said.
  const shown = cause.needsPerson ? sentence : `${sentence}${refusalTail(source, options)}`;
  const offered = label && (repairsSignIn(cause) ? canActOnSource(source) : canStartSync(source)) ? action(repairsSignIn(cause) ? "repair_sign_in" : "sync_now", label, !retryOptional) : null;
  const answered = atTheServiceAnswer(source, options, cause, shown, offered);
  return { needsOwner: cause.needsPerson || (failed && canStartSync(source) && !retryOptional) ? true : undefined, row: 16, words: answered.text, tone: repairsSignIn(cause) ? "attention" : "plain", action: answered.action, sentence: { text: answered.text, slot: null }, problem: true };
}

export type SourceGapClass = "needs_person" | "automatic_retry" | "not_retried" | "informational";
type SourceGapReport = NonNullable<RefConnectorSummary["collection_report"]>[number];

/** One classification for finished-run rows, sync lists, and the current source line.
 * Classification says what can retry; only a separately confirmed, armed schedule promises that it will.
 */
export function classifySourceGap({ gap, report, name, viewerIsRunOwner = false, credentialKind, runError }: {
  gap?: KnownGap;
  /** The run's own connector error. The gap for a failed run repeats its message but not its retry flag. */
  runError?: unknown;
  report?: SourceGapReport;
  name: string;
  viewerIsRunOwner?: boolean;
  credentialKind?: string | null;
}): { kind: SourceGapClass; cause: SyncCause | null } {
  if (gap && classifyKnownGaps([gap]).coverageGaps.length === 0) return { kind: "informational", cause: null };
  const retriable = gap?.kind === "run_failed" && (runError as { retryable?: unknown } | null | undefined)?.retryable === true;
  const cause = gap ? resolveSyncCause({ connector_error: retriable ? runError : [gap] }, name, { viewerIsRunOwner, credentialKind }) : null;
  if (cause?.needsPerson) return { kind: "needs_person", cause };
  if (gap?.reason === SET_ASIDE_GAP_REASON || gap?.recovery_hint?.action === "not_retriable" ||
      report?.detail_gap_retry === "exhausted" || report?.coverage_condition === "terminal_gap" ||
      report?.forward_disposition === "terminal") return { kind: "not_retried", cause };
  if ((report?.coverage_condition === "retryable_gap" && report.detail_gap_retry === "pending") ||
      (gap?.kind === "detail_gap" && gap.recovery_hint?.retryable === true)) return { kind: "automatic_retry", cause };
  if (!gap && report && !GAP_CONDITIONS.includes(report.coverage_condition) && report.coverage_condition !== "unavailable" &&
      !(report.coverage_condition === "unknown" && !report.coverage_reported_collected) &&
      !(report.pending_detail_gaps > 0) && !(report.set_aside_items && report.set_aside_items > 0)) {
    return { kind: "informational", cause: null };
  }
  return { kind: "not_retried", cause };
}

export function sourceGapClasses(knownGaps: unknown, name: string) {
  return normalizeKnownGaps(knownGaps).map(gap => ({ stream: gap.stream ?? null, kind: classifySourceGap({ gap, name }).kind }));
}

export function nonRetriedHistoryGap(missing: readonly { stream: string | null }[] | undefined, latest: ReturnType<typeof sourceGapClasses> = []): boolean {
  if (latest.some(gap => gap.kind === "not_retried" && !latest.some(other => other.stream === gap.stream && other.kind === "needs_person"))) return true;
  return missing?.some(gap => !latest.some(other => other.stream === gap.stream)) ?? false;
}

export const FINISHED_PARTIAL_SYNC = "Finished · some records not copied";

function serviceNameOf(source: RefConnectorSummary, options: SourceStatusOptions): string {
  return options.serviceName ?? dataSourceServiceName({ display_name: source.connector_display_name }, source.connector_id);
}

/**
 * The main-line sentences for what did not copy: a kind with none of it ("Not copied: your attachments."), and a kind
 * with more than 1 in 100 missing ("About 1,200 of your 11,400 attachments are not copied yet."). Nothing else
 * reaches the main line; the rest is in the Details fold (`gapDetailSentences`).
 */
function notCopiedSentences(source: RefConnectorSummary, options: SourceStatusOptions): string[] {
  const { whole, share } = mainLineKinds(source);
  const service = { displayName: serviceNameOf(source, options) };
  const words = { streams: options.streams, serviceName: service.displayName };
  return [
    ...(whole.length > 0 ? [`Not copied: ${joinList(whole.map(kind => sourceRecordLabelInSentence(kind, options.streams, service)), options.language ?? DEFAULT_LANGUAGE)}.`] : []),
    ...share.map(item => shareSentence(item, words)),
  ];
}

/**
 * The recognized cause the partial sync's gaps name, if any. When the newest sync finished, a gap's cause joins the line
 * only if it is a step or a wait for the person ("asked for a new sign-in", "asked to slow down", "was not available").
 * A whole-run cause (a timeout, a restart) is stop language, which a finished sync never uses; the gap is named by `Not copied`.
 */
function partialCause(source: RefConnectorSummary, name: string): SyncCause | null {
  const kinds = allGapKinds(source);
  const gaps = (Array.isArray(source.last_run?.known_gaps) ? source.last_run?.known_gaps ?? [] : [])
    .filter(gap => typeof gap === "object" && gap !== null && "stream" in gap && kinds.includes(String((gap as { stream: unknown }).stream)));
  const cause = gaps.length > 0 ? resolveSyncCause({ connector_error: gaps }, name, { credentialKind: source.credential_kind }) : null;
  if (cause?.known !== true) return null;
  return newestSyncFinished(source) && !(cause.needsPerson || cause.slowDown || cause.unavailable) ? null : cause;
}

/** Some record kinds did not come at the last sync: which ones, why when known, and what happens next. */
function didNotComeRow(source: RefConnectorSummary, options: SourceStatusOptions, name: string): MatchedStatus | null {
  const known = partialCause(source, name);
  // A sign-in the person must redo names every kind that did not come, whatever its size. Otherwise only a kind
  // with none of it, or a real share missing, reaches the main line.
  const asksForPerson = known?.needsPerson === true && repairsSignIn(known);
  const service = { displayName: serviceNameOf(source, options) };
  const lines = asksForPerson
    ? allGapKinds(source).length > 0 ? [`Not copied: ${joinList(allGapKinds(source).map(kind => sourceRecordLabelInSentence(kind, options.streams, service)), options.language ?? DEFAULT_LANGUAGE)}.`] : []
    : notCopiedSentences(source, options);
  if (lines.length === 0) {
    return null;
  }
  const head = lines.join(" ");
  const words = known ? `${head} ${known.sentence}` : head;
  if (asksForPerson && known) {
    return { needsOwner: true, row: 16, words, tone: "attention", action: canActOnSource(source) ? action("repair_sign_in", known.action ?? "Sign in again", true) : null, sentence: { text: words, slot: null }, problem: true };
  }
  if (automaticRetry(source)) {
    return retryingStatus(source, options, name, false, known?.sentence);
  }
  const offered = retryAfterFailure(source, !known?.slowDown);
  // With no sync to offer because the server refused one, the line says what the server said.
  const answered = atTheServiceAnswer(source, options, known, offered ? words : `${words}${refusalTail(source, options)}`, offered);
  return { row: 16, words: answered.text, tone: "plain", action: answered.action, sentence: { text: answered.text, slot: null }, problem: true };
}

function olderItemsStatus(source: RefConnectorSummary, options: SourceStatusOptions, name: string): MatchedStatus | null {
  if (!canStartSync(source) || source.last_run?.status === "failed") {
    return null;
  }
  const gaps = (source.collection_report ?? []).filter(report => GAP_CONDITIONS.includes(report.coverage_condition)).map(report => ({ report, kind: classifySourceGap({ report, name }).kind }));
  const exhausted = gaps.filter(item => item.kind === "not_retried" && item.report.detail_gap_retry === "exhausted").map(item => item.report);
  if (exhausted.length > 0) {
    const maintainerAction = source.rendered_verdict?.required_actions.find(item => item.kind === "code_fix");
    if (maintainerAction && (
      maintainerAction.affects.length === 0 ||
      maintainerAction.affects.some(stream => !exhausted.some(entry => entry.stream === stream))
    )) {
      return null;
    }
    const service = { displayName: serviceNameOf(source, options) };
    const nouns = exhausted.map(({ stream }) => {
      const label = options.streams?.find(entry => entry.name === stream)?.display?.label;
      const noun = label?.trim().replace(POSSESSIVE_LABEL_PREFIX, "") ?? "";
      return midSentenceKind(noun, service) ?? "";
    });
    const noun = nouns.every(Boolean) ? joinList([...new Set(nouns)], options.language ?? DEFAULT_LANGUAGE) : "items";
    const words = `Some older ${noun} could not be copied.`;
    return {
      row: 16, words, tone: "plain", problem: true,
      action: { ...action("sync_now", RETRY_AFTER_FAILURE_LABEL, true), retryOlderItems: true },
      sentence: { text: words, slot: null },
    };
  }
  if (gaps.length > 0 && gaps.every(entry => entry.kind === "automatic_retry")) {
    const lateness = source.connection_health.lateness?.state;
    if (lastSuccessfulSync(source) && lateness !== "late" && lateness !== "overdue" && automaticRetry(source, options.now)) {
      return retryingStatus(source, options, name, true);
    }
  }
  return null;
}

/**
 * A newest sync that finished, with some items still missing but too few for the main line, and nothing the person
 * can do about them: no run failed, no sign-in or wait is asked for, no older-items retry is offered. Its line says
 * only when it last synced; the items are in Details once.
 */
function smallUnattendedBacklog(source: RefConnectorSummary, name: string): boolean {
  if (!newestSyncFinished(source) || allGapKinds(source).length === 0) return false;
  const { whole, share } = mainLineKinds(source);
  if (whole.length > 0 || share.length > 0) return false;
  if ((source.collection_report ?? []).some(entry => entry.detail_gap_retry === "exhausted")) return false;
  if (source.rendered_verdict?.required_actions.some(item => item.audience === "owner")) return false;
  const cause = partialCause(source, name);
  return !(cause?.needsPerson || cause?.slowDown || cause?.unavailable);
}

function lastSyncedStatus(source: RefConnectorSummary, options: SourceStatusOptions): MatchedStatus {
  const synced = formatWhen(lastSuccessfulSync(source), options);
  const text = synced ? `Last synced ${synced}.` : "Synced.";
  return { row: 20, words: text.slice(0, -1), tone: "plain", action: null, sentence: { text, slot: null }, problem: false };
}

/** The verdict codes that say records are missing: the server's own word for a source that is not fine. */
const RECORDS_MISSING_CODES: ReadonlySet<string> = new Set(["missing_optional_data", "records_stuck", "missing_data", "cannot_collect"]);

/** How a source with its schedule off is doing: the answer any other source with these syncs and records would get. */
function withoutSwitchedOffSchedule(source: RefConnectorSummary, options: SourceStatusOptions, code: string | undefined): MatchedStatus {
  const verdict = source.rendered_verdict;
  const answer = matchSourceStatus({
    ...source,
    owner_state: { ...source.owner_state!, resolver: code && RECORDS_MISSING_CODES.has(code) ? "system_degraded" : "healthy" },
    rendered_verdict: verdict && { ...verdict, required_actions: verdict.required_actions.filter((item) => item.kind !== "reattach_schedule") },
  }, options);
  return newestSyncFinished(source) && answer.stop ? finishedAnswer(source, options, answer) : answer;
}

function matchSourceStatus(source: RefConnectorSummary, options: SourceStatusOptions): MatchedStatus {
  const name = serviceNameOf(source, options);
  const projection = projectSourceActionability(source);
  const lifecycle = lifecycleRow(source, projection, options);
  // A problem that is already named has its own step. A removed, disconnected or paused source is not expected to read.
  if (lifecycle && (lifecycle.problem || [1, 3, 4, 10].includes(lifecycle.row))) return lifecycle;
  const readsItself = source.source_kind === "local_device" && source.owner_state?.resolver !== "owner_paused";
  const reading = readsItself ? source.local_device_progress?.reading_stopped : undefined;
  // A failed sync that names what the person must do has a better step than "look there".
  const failure = reading && source.last_run?.status === "failed" ? failedRunAnswer(source, options, name) : null;
  if (failure?.needsOwner) return { ...failure, action: failure.action ?? action("view_device", "View this device", false) };
  if (reading) {
    const machine = reading.device_name ?? source.local_device_progress?.device_name ?? "the computer that holds this data";
    const when = formatWhen(reading.since, options);
    const text = `DataConnect isn’t reading new history from ${name} on ${machine}.${when ? ` It stopped ${when}.` : ""}`;
    const step = reading.reason === "skipped" || reading.reason === "blocked"
      ? "Earlier uploads from it are stuck. Open the device for the steps."
      : `Open DataConnect on ${machine} and look for a message about ${name}.`;
    return { row: 25, words: when ? `Not reading new history · stopped ${when}` : "Not reading new history", tone: "attention", problem: true, needsOwner: true,
      action: action("view_device", "View this device", false), sentence: { text: `${text} ${step}`, slot: null } };
  }
  if (lifecycle) return lifecycle;

  const resolver = source.owner_state?.resolver;
  const code = verdictCode(source);
  const when = formatWhen(lastSuccessfulSync(source), options);
  const withWhen = (prefix: string) => when ? `${prefix} · last synced ${when}` : prefix;

  if (resolver === "owner_paused") {
    // A schedule that is off while the connection is active is the person's choice to sync by hand, not a pause
    // (row 10 is Paused). It says how often the source syncs, never how it is doing: ask that without it.
    const answer = withoutSwitchedOffSchedule(source, options, code);
    if (answer.problem || (source.last_run && !newestSyncFinished(source))) return answer;
    const text = `${MANUAL_SCHEDULE_WORDS}.${when ? ` Last synced ${when}.` : ""}`;
    return { row: 20, words: withWhen(MANUAL_SCHEDULE_WORDS), tone: "plain", action: syncAction(source), sentence: { text, slot: null }, problem: false };
  }
  // Only the runtime's explicit ordinary-schedule fact can make this
  // promise. Keep lifecycle, real owner actions and manual-start admission
  // separate; a blocked back-off alone still promises no automatic check.
  const dailySlot = source.schedule?.scheduler_backoff?.daily_slot;
  if (dailySlot && source.schedule?.enabled === true && source.schedule.effective_mode === "automatic" &&
      !source.schedule.ineligibility_reason && !source.schedule.active_run_id &&
      resolver !== "needs_owner") {
    const exhausted = dailySlot.state === "exhausted";
    const text = exhausted
      ? "Syncs have stopped until you start one."
      : dailySlot.interval_seconds <= 86400
        ? "After repeated failures, DataConnect will try once a day."
        : dailySlot.interval_seconds === 604800
          ? "After repeated failures, DataConnect will try once a week."
          : "After repeated failures, DataConnect will try on your usual schedule.";
    return { row: 16, words: text, tone: "attention", action: syncAction(source), sentence: { text, slot: null }, problem: true,
      needsOwner: exhausted ? true : undefined };
  }
  const hold = source.schedule?.hold;
  if (hold?.start === "person" && (hold.reason === "asked" || hold.reason === "sign_in_repair")) {
    // A hold may outlive the run that asked. Keep a specific repair when the latest run still names it.
    const repair = failedRunAnswer(source, options, name);
    if (repair?.action?.kind === "repair_sign_in") return repair;
    const text = `${name} is waiting for you to sign in.`;
    return { row: 16, words: text, tone: "attention", needsOwner: true, problem: true,
      action: canStartSync(source) ? action("sync_now", syncAgainLabel(), true) : null, sentence: { text, slot: null } };
  }
  const ended = crashedAnswer(source, name, options) ?? displayMissingAnswer(source) ?? endedRunAnswer(source, name, options);
  if (ended) {
    return ended;
  }
  if (resolver === "blocked_maintainer") {
    if (onlyUnmeasuredCompleteness(source)) {
      return { row: 13, words: `Synced${when ? ` ${when}` : ""}`, tone: "plain", action: null , sentence: { text: `Synced${when ? ` ${when}` : ""}.`, slot: null }, problem: false };
    }
    // The server blames the program for every failed run it cannot classify.
    // When the run's own cause is a step for the person, something to check or an unavailable
    // service, say that; only an unclassified cause keeps the maintainers.
    const known = failedRunAnswer(source, options, name);
    if (known) {
      return known;
    }
    const olderItems = olderItemsStatus(source, options, name);
    if (olderItems?.action?.retryOlderItems) {
      return olderItems;
    }
    if (source.last_run?.status === "failed" && automaticRetry(source)) {
      return retryingStatus(source, options, name);
    }
    const stopped = unknownSyncStop();
    return saysSyncStopped({ row: 13, words: stopped, tone: "plain", action: source.last_run?.status !== "failed" && source.rendered_verdict?.required_actions.some(item => item.audience !== "owner") ? null : retryAfterFailure(source), sentence: { text: stopped, slot: null }, problem: true }, "unexplained");
  }
  if (source.last_run?.status === "failed") {
    return failedRunAnswer(source, options, name, true)!;
  }
  // A sign-in the person must redo outranks a generic cooldown.
  const gap = didNotComeRow(source, options, name);
  if (gap?.needsOwner) {
    return gap;
  }
  const olderItems = olderItemsStatus(source, options, name);
  if (olderItems) {
    return olderItems;
  }
  if (automaticRetry(source)) {
    // The partial sync's recognized cause, when it has one, is the answer; a gap-less retry is the generic one.
    if (!gap && smallUnattendedBacklog(source, name)) return lastSyncedStatus(source, options);
    return gap ?? retryingStatus(source, options, name);
  }
  if (resolver === "system_degraded" && code === "needs_refresh") {
    // Nothing stopped: the last copy is old.
    return refreshRow(source, name, when, options);
  }
  if (resolver === "system_degraded") {
    // The run may name a cause even when the server did not.
    if (code !== "missing_optional_data" && code !== "records_stuck") {
      const known = failedRunAnswer(source, options, name);
      if (known) {
        return known;
      }
    }
    // A recognized partial cause (for example a slow-down) outranks the generic degraded words and their filled retry.
    if (gap && partialCause(source, name)) {
      return gap;
    }
    if ((code === "missing_optional_data" || code === "records_stuck") && !gap && smallUnattendedBacklog(source, name)) {
      return lastSyncedStatus(source, options);
    }
    let base = unknownSyncStop();
    const unexplained = code !== "missing_optional_data" && code !== "records_stuck";
    if (code === "missing_optional_data") {
      base = SOME_OPTIONAL_MISSING;
    } else if (code === "records_stuck") {
      base = SOME_NOT_SAVED;
    }
    // Records stuck on the person's computer are theirs to send: the row carries the step the server names.
    const uploadStep = code === "records_stuck" && ownerAction(source)?.surface?.kind === "local_device";
    const retry = unexplained && !source.rendered_verdict?.required_actions.some(item => item.audience !== "owner") && canStartSync(source) ? action("sync_now", "Try again", true) : null;
    const degraded = { row: code === "missing_optional_data" ? 14 : code === "records_stuck" ? 15 : 16, words: unexplained ? base : withWhen(base), tone: "plain", action: uploadStep ? action("server_cta", DEVICE_STEPS_LABEL, true) : retry , sentence: { text: unexplained ? base : `${base}.${when ? ` Last synced ${when}.` : ""}`, slot: null }, problem: true, ...(unexplained ? {} : { seeLastSync: true as const }) } as const;
    return unexplained ? saysSyncStopped({ ...degraded }, "unexplained") : { ...degraded };
  }
  if (resolver === "refresh_due") {
    return refreshRow(source, name, when, options);
  }
  if (gap) {
    return gap;
  }
  if (resolver === "healthy") {
    if (options.pendingDetails || source.connection_health.detail_gap_backlog?.pending || source.collection_report?.some(entry=>entry.pending_detail_gaps>0)) {
      // Items still waiting are in the Details fold, once; the line says only when it last synced.
      const text=when ? `Last synced ${when}.` : "Synced.";
      return {row:20,words:text.slice(0,-1),tone:"plain",action:null,sentence:{text,slot:null},problem:false};
    }
    if (code === "import_complete") {
      return { row: 18, words: when ? `Imported ${when}` : "Imported", tone: "plain", action: null , sentence: { text: `${when ? `Imported ${when}` : "Imported"}. This was a one-time import; it does not sync on its own.`, slot: null }, problem: false };
    }
    // "Up to date" needs all four facts. A healthy answer alone does not prove
    // the data is current: a source that is late on its schedule is also healthy.
    if (
      code === "healthy" &&
      source.owner_state?.posture === "observed" &&
      source.connection_health.lateness?.state === "on_time"
    ) {
      return { row: 19, words: when ? `Up to date · synced ${when}` : "Up to date", tone: "plain", action: null , sentence: { text: `Up to date.${when ? ` Synced ${when}.` : ""}`, slot: null }, problem: false };
    }
    return { row: 20, words: when ? `Synced ${when}` : "Synced", tone: "plain", action: null , sentence: { text: source.local_device_progress?.records_pending === 0 && source.owner_state?.resolver === "needs_owner" ? "No records are waiting to be sent." : `Synced${when ? ` ${when}` : ""}.${source.connection_health.lateness?.state === "late" || source.connection_health.lateness?.state === "overdue" ? " The next sync is late." : ""}`, slot: null }, problem: false };
  }
  if (resolver === "not_measured") {
    if (sourceHasSynced(source)) return { row: 21, words: when ? `Synced ${when}` : "Synced", tone: "plain", action: null , sentence: { text: `Synced${when ? ` ${when}` : ""}.`, slot: null }, problem: false };
    return { row: 22, words: source.source_kind === "manual" ? "Nothing imported yet" : "Not synced yet", tone: "plain", action: syncAction(source) , sentence: { text: source.source_kind === "manual" && !lastSuccessfulSync(source) ? "Nothing imported yet. Add an export to copy your records." : `${(source.source_kind === "manual" ? "Nothing imported yet" : "Not synced yet") .replace(FINAL_STOP, "")}.`, slot: null }, problem: false };
  }

  const fallback = fallbackPillRow(source, options);
  if (fallback) {
    if (!source.owner_state && fallback.row !== 23) return { ...fallback, row: 23 };
    return fallback;
  }
  if (!source.owner_state && (source.status || source.source_visibility)) {
    return unknownState(source);
  }
  return { row: 24, words: STATE_UNKNOWN, tone: "faint", action: null, seeLastSync: true, sentence: { text: `${STATE_UNKNOWN}.`, slot: null }, problem: false };
}

/** Shared by Home’s count and rows, Data sources, and the source’s own page. */
function sourceNeedsYou(status: Pick<MatchedStatus, "needsOwner" | "action">): boolean {
  return status.needsOwner ?? actionIsRequired(status.action);
}

/** The group and the Home count for a source that is missing something, however lately it synced. */
export const NOT_FULLY_UP_TO_DATE = "Not fully up to date";
/** Said when the last sync was cut off by DataConnect closing and the page offers no step to finish it. */
export const CUT_OFF_BY_CLOSE = "Stopped when DataConnect closed. What it had copied is kept.";
/** The terminal reason a run carries when DataConnect closed while it was running. */
export const CUT_OFF_REASON = "orphaned_started_run";
/** The last run was cut off by the app closing: the cause is known, so "doesn't know why" must not appear. */
function cutOffByClose(source: RefConnectorSummary): boolean { return source.last_run?.terminal_reason === CUT_OFF_REASON; }
/**
 * The one sentence for a run cut off by DataConnect closing. The page names a next step only when it offers one:
 * a button, or a file import for a manual source. Shared by the source page and the first-sync page.
 */
export function cutOffWords(offersStep: boolean, manual: boolean): string {
  if (manual) return "Import the file again to copy the rest.";
  return offersStep ? "Sync again to copy the rest." : CUT_OFF_BY_CLOSE;
}
/** A problem that points at the last sync needs one to open. Without it there is another step, or no problem yet. */
function withAStep(source: RefConnectorSummary, matched: MatchedStatus): MatchedStatus {
  if (!matched.seeLastSync || !matched.problem || source.last_run?.run_id) return matched;
  if (!source.last_run && !sourceHasSynced(source)) {
    if (verdictCode(source) === "cannot_collect") {
      // Stronger than "not synced yet": keep what it says, and add only the step.
      const { seeLastSync, ...said } = matched;
      void seeLastSync; // there is no sync to see
      return { ...said, action: matched.action ?? syncAction(source) };
    }
    const words = source.source_kind === "manual" ? "Nothing imported yet" : "Not synced yet";
    return { row: 23, words, tone: "plain", action: syncAction(source), sentence: { text: `${words}.`, slot: null }, problem: false };
  }
  return source.source_kind === "local_device" && !matched.action ? { ...matched, action: syncAction(source) } : matched;
}

export function sourceAnswer(source: RefConnectorSummary, options: SourceStatusOptions): SourceAnswer {
  const settled = (value: RefConnectorSummary): MatchedStatus => {
    const matchedStatus = matchSourceStatus(options.scheduleConfirmed === false ? { ...value, schedule: null } : value, options);
    // The one place that decides whether a row may speak for the whole run: not when the newest sync finished. The row says
    // whether it does (`saysSyncStopped`) before any wording is chosen, so a new branch or new words cannot get past this.
    return newestSyncFinished(value) && matchedStatus.stop ? finishedAnswer(value, options, matchedStatus) : matchedStatus;
  };
  const matched = withAStep(source, settled(source));
  const { needsOwner, stop, keepsOwnerStep, ...rest } = matched;
  void keepsOwnerStep; // presentation-only: it never reaches the answer
  // Whether a manual start works is the server's answer alone (`manual_start`): whatever the newest run was, while it
  // refuses no control that starts a sync is shown (a "Sync now" or a first-sync retry the server would turn down is worse than none); a repair is not a sync and stays.
  const serverSync = rest.action?.kind === "server_cta" && SERVER_ACTIONS_THAT_SYNC.has(primaryRequiredAction(source.rendered_verdict)?.kind ?? "");
  const action = manualStartWithheld(source) && rest.action && (serverSync || STARTS_ORDINARY_SYNC.has(rest.action.kind)) ? null : rest.action;
  // No answer from the server withholds the button, not the fact that the step is the person's: whether the person is needed is read as if a start were admitted.
  const needs = manualStartUnknown(source) ? settled({ ...source, manual_start: { admitted: true } }) : { needsOwner, action };
  const answer = { ...rest, action, needsYou: sourceNeedsYou({ needsOwner: needs.needsOwner, action: needs.action }) };
  if (!cutOffByClose(source) || stop !== "unexplained") return withNextTry(source, options, answer);
  // The cause is known. Name the step only when the page offers it: a sync button, or a file import for a manual source.
  const text = cutOffWords(Boolean(answer.action), source.source_kind === "manual");
  return { ...answer, words: text, sentence: { text, slot: null } };
}

/** A source with nothing wrong that waits before its next try says when that try is. */
function withNextTry(source: RefConnectorSummary, options: SourceStatusOptions, answer: SourceAnswer): SourceAnswer {
  const health = source.connection_health;
  const coming = health.state === "cooling_off" ? comingAt(health.next_attempt_at, options) : "";
  if (!coming || answer.problem || (answer.row !== 19 && answer.row !== 20)) return answer;
  return { ...answer, words: `${answer.words} · tries again${coming}`, sentence: { ...answer.sentence, text: `${answer.sentence.text} ${tryAgainOnItsOwn(coming)}` } };
}
/** The reason the data source gave for its newest failed sync when DataConnect has no words for it: shown only in the source page's folded details. */
export function unrecognisedStopReason(source: Pick<RefConnectorSummary, "last_run">): string | null {
  const run = source.last_run;
  if (run?.status !== "failed") return null;
  return resolveSyncCause({ reason: run.failure_reason ?? run.terminal_reason, connector_error: run.connector_error }, "").reasonGiven ?? null;
}
export function sourceStatusWords(source: RefConnectorSummary, options: SourceStatusOptions): SourceStatusWords {
  const status: SourceStatusWords & Partial<Pick<SourceAnswer, "sentence" | "problem">> = { ...sourceAnswer(source, options) };
  delete status.sentence;
  delete status.problem;
  return status;
}
/** " in 20 minutes" for a try still ahead; nothing for one that is due or has no time. */
function comingAt(at: string | null | undefined, options: SourceStatusOptions): string {
  return at && Date.parse(at) > options.now.getTime() + 45_000 ? ` ${formatRelative(at, options.now.getTime(), personOf(options))}` : "";
}

function backoffSentence(source: RefConnectorSummary, options: SourceStatusOptions, name: string, cause?: string): string {
  const backoff = source.schedule?.scheduler_backoff;
  const coming = comingAt(backoff?.next_run_at, options);
  if (cause) return `${cause} ${tryAgainOnItsOwn(coming)}`;
  return backoff?.reason_class === "source_pressure" || backoff?.consecutive_failures === 0 ? slowDownSentence(name, coming) : `The last sync did not finish. ${tryAgainOnItsOwn(coming)}`;
}

export function slowDownCause(name: string): string {
  return `${name} asked DataConnect to slow down.`;
}

/** Describes a source slowdown when another attempt is pending. */
export function slowDownSentence(name: string, when = ""): string {
  return `${slowDownCause(name)} ${tryAgainOnItsOwn(when)}`;
}

/** Said beside the retry when the service asked for fewer requests and no sync is coming by itself. */
export const WAIT_THEN_TRY_AGAIN = "Wait a while, then try again.";

/**
 * A limit or an outage at the service: with a schedule armed the next sync comes by itself, and the line says so. After
 * a limit the row then offers no retry, which would ask more of a service that asked for less; with nothing coming it
 * says to wait. Every other cause is returned as it was.
 */
function atTheServiceAnswer(source: RefConnectorSummary, options: SourceStatusOptions, cause: SyncCause | null, text: string, offered: SourceStatusAction | null): { text: string; action: SourceStatusAction | null } {
  if (!cause || cause.needsPerson || !(cause.slowDown || cause.unavailable)) return { text, action: offered };
  if (options.scheduleConfirmed !== false && scheduleArmed(source, options.now)) {
    return { text: `${text} ${tryAgainOnItsOwn()}`, action: cause.slowDown ? null : offered };
  }
  return { text: cause.slowDown && offered && !manualStartWithheld(source) ? `${text} ${WAIT_THEN_TRY_AGAIN}` : text, action: offered };
}
export interface SourceStateSentenceOptions extends SourceStatusOptions {
  name: string;
  deviceName?: string;
  unsentRecords?: number;
  pendingDetails?: boolean;
}
export function sourceStateSentence(source: RefConnectorSummary, options: SourceStateSentenceOptions): SourceStateSentence {
  const progress = source.local_device_progress;
  const enriched = options.deviceName || options.unsentRecords !== undefined ? {...source,local_device_progress:{last_heartbeat_at:null,last_heartbeat_status:null,last_ingest_at:null,source_count:0,...progress,device_name:progress?.device_name ?? options.deviceName,records_pending:progress?.records_pending ?? options.unsentRecords ?? null}} : source;
  const answer = sourceAnswer(enriched, options);
  return answer.sentence;
}

/** Copy for the verdict and next action after adding a data source. */
export const firstSyncWords = {
  /** Said where a retry is not offered because the server could not say whether a start would work. */
  startUnknown: "DataConnect can’t tell yet whether a sync can start.",
  ready: (name: string | null) => name ? `${name} records were copied.` : "Records were copied.",
  partial: (name: string | null) => name ? `Some ${name} records were copied.` : "Some records were copied.",
  nothingCopied: (name: string | null) => name ? `Nothing was copied from ${name}.` : "Nothing was copied.",
  incomplete: (name: string | null) => name ? `Some ${name} records may be missing.` : "Some records may be missing.",
  signInStep: "Step 1 of 2: Sign in",
  copying: (name: string | null) => name ? `Syncing ${name}.` : "Syncing.",
  queued: (name: string | null) => name ? `Getting ready to sync ${name}.` : "Getting ready to sync.",
  noneConfirmedBeforeStop: "No records were confirmed before the sync stopped.",
  leave: "You can leave this page. DataConnect will keep syncing.",
  leaveOnThisComputer: "You can leave this page. Keep your computer awake and DataConnect running.",
  runningFor: (duration: string) => `Running for ${duration}.`,
  soFar: "So far",
  signedIn: "You’re signed in.",
  finishSignIn: (name: string | null) => name ? `Finish signing in to ${name}` : "Finish signing in",
  enterDetails: (name: string | null) => name ? `Enter your ${name} sign-in details` : "Enter your sign-in details",
  empty: (name: string | null) => name ? `DataConnect checked ${name} and found no records. If you expected some, check that this is the account you meant.` : "DataConnect checked and found no records. If you expected some, check that this is the account you meant.",
  unverifiedZero: "The sync finished with no records. DataConnect can’t tell whether there was nothing to copy or something went wrong.",
  unverifiedNoCount: "The sync finished without saying how many records arrived, so DataConnect can’t tell whether anything did.",
  noneConfirmed: (name: string | null) => name ? `DataConnect couldn’t confirm that any ${name} records were saved.` : "DataConnect couldn’t confirm that any records were saved.",
  rejectedKey: (name: string | null) => name ? `${name} didn’t accept the key.` : "The service didn’t accept the key.",
  rejectedSignIn: (name: string | null) => name ? `${name} didn’t accept the sign-in.` : "The service didn’t accept the sign-in.",
  checkKey: "Check that all of the key was copied and that it has not expired.",
  checkSignIn: "Check the username and password.",
  checkAndTryAgain: "Check and try again",
  pausedNote: `Nothing syncs until you resume it. ${recordsKept(DEFAULT_LANGUAGE)}`,
  disconnectedNote: `Nothing syncs until you set it up again. ${recordsKept(DEFAULT_LANGUAGE)}`,
  unavailable: (name: string | null) => name ? `We couldn’t show the ${name} result right now.` : "We couldn’t show the result right now.",
  unavailableNote: "Your data source may still have synced.",
  browserFailed: (name: string | null) => name ? `Couldn’t open the sign-in page for ${name}.` : "Couldn’t open the sign-in page.",
  copyFailed: (name: string | null) => name ? `Couldn’t sync ${name}.` : "Couldn’t sync.",
  paused: (name: string | null) => name ? `${name} is paused.` : "Syncing is paused.",
  disconnected: (name: string | null) => name ? `${name} was disconnected.` : "This data source was disconnected.",
  serviceUnavailable: (name: string | null) => name ? `${name} didn’t respond.` : "The service didn’t respond.",
  tryOnSchedule: (name: string | null) => name ? `DataConnect will try again when it next checks ${name}.` : "DataConnect will try again at the next scheduled sync.",
  openRecords: "Open records",
  viewSource: "View data source",
  checkAgain: "Check again",
  checkResult: "Check result",
  retryFailed: "Couldn’t start the sync. Try again.",
  startAgain: "Start again",
  addAnother: "Add another data source",
  dataSources: "Go to Data sources",
  copied: "Copied",
  missing: "Still missing",
  /** What the connector never copies, as opposed to what this sync still owes. */
  notIncluded: "Not included",
  unknownType: "Some records",
  countMissing: (count: number) => `DataConnect couldn’t copy ${recordCountLabel(count)}.`,
  countRejected: (count: number) => `DataConnect couldn’t save ${recordCountLabel(count)}.`,
  unknownGap: "DataConnect couldn’t copy these records.",
  unknownGaps: "Some records may be missing. DataConnect couldn’t tell which ones.",
  continueSignIn: "Continue sign-in",
  enterSignInDetails: "Enter sign-in details",
  signInAgain: "Sign in again",
  enterKeyAgain: "Enter the key again",
  importComplete: "Import complete.",
  importAgain: "Import another file",
  emptyImport: "No records were found in this file.",
  chooseDifferentFile: "Choose a different file",
  onlyWhileRunning: `It can do that only while your computer is awake and DataConnect is running. ${START_AFTER_RESTART}`,
  importUpdate: "To add more, import another export. Older and newer exports both work.",
  resume: "Resume sync",
  setUpAgain: "Set up again",
  stopCopying: "Stop sync",
  stoppedSetup: "You stopped setup.",
  openUpdates: "Open Data source updates",
  stopQuestion: (name: string | null) => name ? `Stop syncing ${name}?` : "Stop the sync?",
  copyingProgress: "Syncing",
  importing: (name: string | null) => name ? `Importing ${name}.` : "Importing.",
  importQueued: (name: string | null) => name ? `Getting ready to import ${name}.` : "Getting ready to import.",
  importingProgress: "Importing",
  leaveImport: "You can leave this page. DataConnect will keep importing.",
  queuedProgress: "Getting ready",
  browserBusy: "DataConnect was busy with another sign-in.",
  connectApp: "Connect an app",
  /** While a sync goes on: what arrived can be used already. */
  askNow: (app: string) => `You can ask ${app} about these records now. The rest will follow.`,
  oneAppToAsk: "the app you connected",
  appsToAsk: "your apps",
  connectToAskNow: "No app can read these records yet. Connect one to ask about them while the rest arrives.",
  tryAsking: "Try asking",
  unknownStop: "DataConnect doesn’t know why it stopped.",
} as const;

/**
 * Words the refusal of details a static-secret connection has only just been given: it never completed a run, so it was
 * never signed in, and the action returns to that filled form. Only a refusal the service reported says it "didn't accept"
 * them. After a completed run the words are `resolveSyncCause`'s.
 */
export function rejectedCredentialWords(
  name: string | null,
  credentialKind: string | null | undefined,
  rejected = false,
): { sentence: string; action: string } {
  const isSignIn = credentialKind === "username_password";
  if (rejected) {
    return { sentence: isSignIn ? firstSyncWords.rejectedSignIn(name) : firstSyncWords.rejectedKey(name), action: firstSyncWords.checkAndTryAgain };
  }
  return { sentence: `${name ?? "The service"} couldn’t sign in with ${isSignIn ? "the username and password" : "the saved sign-in details"}.`, action: firstSyncWords.checkAndTryAgain };
}
export function sourcesNeedsLabel(count: number | null): string {
  return count === null ? NEEDS_YOU : `${NEEDS_YOU} · ${formatCount(count, DEFAULT_LANGUAGE)}`;
}
