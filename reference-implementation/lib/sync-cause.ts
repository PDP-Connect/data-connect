// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
/** needsPerson: the owner must act (sign in, finish a check); a retry cannot happen by itself. Separate from the button label, which depends on the kind of source. */
/** The one label for running a sync again after a failure, on every page that offers it. */
export const RETRY_AFTER_FAILURE_LABEL = "Try again";

const REJECTED_SIGN_IN = /\b(auth_failed|invalid_credentials|authentication_failed|login_failed|credential_rejected|credential_invalid|credentials_invalid|stored_credential_rejected)\b/;

export interface SyncCauseEvidence { reason?: string | null; error?: string | null; connector_error?: unknown }

/** When a known sign-in entry field was never shown, not a rejected credential. */
export const SIGN_IN_PAGE_UNEXPECTED = "sign_in_page_unexpected";
export const SIGN_IN_PAGE_UNEXPECTED_HEADING = "The last sync couldn't finish. Your records are kept.";
export const SIGN_IN_PAGE_BROWSER_UNAVAILABLE = "There is no visible browser to continue this sync.";
export function signInPageNeedsYou(name: string): string {
  return `${name} needs you to get past a page.`;
}
export function isSignInPageUnexpected(code: unknown, message: unknown): boolean {
  if (typeof message !== "string" || message.length > 16_384) return false;
  const usaa = code === "usaa_session_failed" || ((code === undefined || code === null) && /^usaa_session_failed:\s/i.test(message));
  // First USAA sign-in input only; an arbitrary missing field (including a
  // later password, challenge or record field) does not prove no credentials were tried.
  return usaa && /page\.waitForSelector:\s*Timeout\s+\d+\s*ms exceeded/i.test(message) &&
    /waiting for locator\(\s*input\[name=["']memberId["']\]/i.test(message);
}

export interface SyncCause { /** A sync that stopped with its own worded entry: its words depend on who started it and what was copied, see stopSentence. */ stop?: WordedStop; sentence: string; action: "Sign in again" | "Try again" | null; known: boolean; needsPerson: boolean; signInPageUnexpected?: true; /** The service itself did not answer (retryable). Not a fault in DataConnect's program. */ unavailable?: boolean; /** The service refused the saved credential. */ credentialRejected?: boolean; /** The service asked DataConnect to slow down: waiting is the remedy, not another try now. */ slowDown?: boolean }
/** Said after a failure when the next scheduled check will run the sync again. One wording for every page. */
export const TRY_AGAIN_AT_NEXT_CHECK = "DataConnect will try again at the next check.";
/** Said when a failed or paused sync retries by itself; `coming` is an optional " in 20 minutes". One wording for the backed-off row and the busy-sync words. */
export function tryAgainOnItsOwn(coming = ""): string {
  return `DataConnect will try again on its own${coming}.`;
}

/**
 * The stop reasons of a save DataConnect could not finish: storage stopped finishing writes, and saves kept failing
 * after the attempt bound. The scheduler resumes a sync that stopped for one of these, whoever started it, a bounded
 * number of times. The old busy stop (`ingest_endpoint_saturated`, written before these two existed) is not here: no
 * run records it any more, and a stored one is never counted or resumed. It keeps its words only.
 */
export const SAVING_STOP_REASONS: readonly string[] = ["ingest_storage_stalled", "ingest_retries_exhausted"];

/**
 * The pause before each automatic try after a saving stop: the first resume, the second, the third. After the third
 * fails the chain is spent and nothing resumes it again. The page shows the same count, from the same function.
 */
export const SAVING_RESUME_DELAYS_MS: readonly number[] = [30_000, 120_000, 600_000];

/** Where a stopped run stands in its chain of saving stops. */
export interface SavingStopStep {
  /** Automatic tries already made after the first stop (0 for a stop of a run the schedule or a person started). */
  retriesUsed: number;
  /** The last automatic try failed: nothing resumes it again and the page says so. */
  final: boolean;
  /** The pause before the next automatic try, or null once the chain is spent. */
  nextDelayMs: number | null;
}

/**
 * The step a source stands at after its newest run stopped for a saving reason. `tries` is the ordinal that run carries
 * as an automatic resume (`saving_resume_try`: 1, 2, 3), or 0 when it is not one: a run a person or the schedule
 * started begins a new chain with a fresh budget. The ordinal is written by the scheduler on the run it starts, so it
 * is provenance, not a count of rows: manual runs cannot spend it, and it survives a restart because it is stored.
 */
export function savingStopStep(tries: number): SavingStopStep | null {
  if (!Number.isSafeInteger(tries) || tries < 0) return null;
  const final = tries >= SAVING_RESUME_DELAYS_MS.length;
  return { retriesUsed: Math.min(tries, SAVING_RESUME_DELAYS_MS.length), final, nextDelayMs: final ? null : SAVING_RESUME_DELAYS_MS[tries] ?? null };
}

/** How long a save may stall before a sync stops, said the way a person reads it: "20 minutes", "1 minute", "90 seconds". */
export function savingLimitWords(limitMs: number | null | undefined): string {
  const ms = typeof limitMs === "number" && Number.isFinite(limitMs) && limitMs > 0 ? limitMs : DEFAULT_SAVING_LIMIT_MS;
  if (ms % 60_000 === 0) {
    const minutes = ms / 60_000;
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const seconds = Math.max(1, Math.round(ms / 1000));
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

/** The limit in effect when nothing says otherwise: the same 20 minutes the server stops a stalled save at. */
export const DEFAULT_SAVING_LIMIT_MS = 1_200_000;

/** What the words of a stopped sync depend on. */
export interface StopFacts {
  /** The source is a file export (source kind "manual"): its words never promise a retry or a sync again. */
  fileExport?: boolean;
  /** Records the server saved before the sync stopped, when known. */
  copied: number | null;
  /** A scheduled check will run again by itself. A sync the person started does not. */
  retryByItself: boolean;
  /** The stop's own automatic tries are spent (see `savingStopStep`). Only a stop with `bounded` reads it. */
  final?: boolean;
  /** How long a save may stall before a sync stops, in effect on this server; the default when absent. */
  savingLimitMs?: number | null;
}

/**
 * One worded entry for a sync that stopped. The parts are shared and never rewritten per code:
 * KEPT is "Copied at least N records." (nothing when N is 0), RETRY is "DataConnect will try again on its own."
 * and is said only while a schedule is armed. Without it the button says "Sync again".
 */
export interface WordedStop {
  /** The first sentence. `savingLimitMs` is the stall limit in effect, for the stops that name it. */
  head: (name: string, retryByItself: boolean, savingLimitMs?: number | null) => string;
  /** The whole sentence for a file export, which cannot sync again on its own; it already says what was kept. */
  exportHead?: string;
  /** Supporting copy that does not quote the connector. */
  detail?: (name: string) => string;
  /** The connector-reported terminal reason is excluded by the scheduler classifier. */
  connectorTerminal?: true;
  /** The one-line form for a list of syncs. */
  list: (retryByItself: boolean) => string;
  /** The short outcome label of a row that spells out the sentence below it. The row's own outcome word when absent. */
  label?: (retryByItself: boolean) => string;
  /** Says how many records were kept. */
  kept: boolean;
  /** Says it will try again on its own while a schedule is armed. */
  retry: boolean;
  /** Offers the button to sync again (only while no retry is coming, when `retry` is set). */
  button: boolean;
  /** The sync did not fail: it was stopped or cut off. Never drawn as a problem. */
  failure: boolean;
  /** A newer version of the source's connector may fix it, so the page offers the update when one is really available. */
  updateMayFix?: true;
  /** The scheduler resumes the sync whoever started it, a person included (see `getSavingStop`). The old busy stop keeps the flag for its wording only: no saving chain counts it. */
  resumedByScheduler?: true;
  /**
   * The resumes are counted and end (see `savingStopStep`): the words say so once they are spent, and the stop is not
   * drawn as a problem while one is still coming.
   */
  bounded?: true;
  /** What it says once the automatic tries are spent, after the first sentence. */
  spent?: (name: string) => string;
}

/**
 * KEPT: a floor of what was copied before the sync stopped. The status pages pass no figure (`copied: null`):
 * "Copied at least N" beside a list total reads as a contradiction, and no stored figure is this sync's exact total.
 */
export function keptSentence(copied: number | null): string | null {
  return recordCount(copied) !== null && copied !== null && copied > 0 ? `Copied at least ${copied.toLocaleString("en-US")} record${copied === 1 ? "" : "s"}.` : null;
}

/** The sentence for a stopped sync: head, then KEPT, then RETRY. */
export function stopSentence(stop: WordedStop, name: string, { copied, final = false, retryByItself, savingLimitMs, fileExport }: StopFacts): string {
  if (fileExport && stop.exportHead) return stop.exportHead;
  const spent = stop.bounded && final && stop.spent ? stop.spent(name) : null;
  return [stop.head(name, retryByItself, savingLimitMs), stop.detail?.(name) ?? null, stop.kept ? keptSentence(copied) : null, stop.retry && retryByItself && !final ? tryAgainOnItsOwn() : null, spent].filter((part) => part !== null).join(" ");
}

/** The button after a stop, when it is offered. One label on every page; it says nothing about a count. */
export const SYNC_AGAIN_LABEL = "Sync again";
export function syncAgainLabel(): string {
  return SYNC_AGAIN_LABEL;
}

/** Whether the page offers the button: not while the schedule is about to try again on its own. */
export function offersSyncAgain(stop: WordedStop, retryByItself: boolean): boolean {
  return stop.button && !(stop.retry && retryByItself);
}

/** The words for a stopped sync when its cause is not recorded in a form the table knows. */
export const STOPPED_SYNC = "This sync was stopped.";
/** Every run reason that means the run was cancelled on purpose, by the owner or by DataConnect. */
export const STOPPED_REASONS: readonly string[] = ["owner_cancelled", "owner_cancel_forced", "system_cancelled"];

/** What the page says once DataConnect's own automatic tries after a saving stop are spent. */
function spentWords(): string {
  return `DataConnect tried again ${SAVING_RESUME_DELAYS_MS.length} times and still could not save.`;
}

const STOPS = {
  busy: { head: (_name, retryByItself) => `This sync ${retryByItself ? "paused" : "stopped"} because DataConnect was busy saving other data.`, list: (retryByItself) => `${retryByItself ? "Paused" : "Stopped"}: DataConnect was busy.`, label: (retryByItself) => retryByItself ? "Paused" : "Stopped", kept: true, retry: true, button: true, failure: true, resumedByScheduler: true },
  /**
   * A write held DataConnect's storage past its limit, or the saving wait ran past 20 minutes. DataConnect's fault, never the
   * source's: the scheduler tries again by itself, a bounded number of times, and `spent` says so when the last one failed.
   */
  storageStalled: { head: (name, _retryByItself, savingLimitMs) => `This sync stopped because DataConnect could not save for ${savingLimitWords(savingLimitMs)}. That is a fault in DataConnect, not in ${name}.`, list: (retryByItself) => retryByItself ? "Stopped: DataConnect could not save. Trying again." : "Stopped: DataConnect could not save.", label: () => "Stopped", kept: true, retry: true, button: true, failure: true, resumedByScheduler: true, bounded: true, spent: () => spentWords() },
  /** A save that kept failing for another reason, after the runtime's attempt bound. The same promise and the same bound. */
  savingFailed: { head: (name) => `This sync stopped because DataConnect could not save what it copied, after several tries. That is a fault in DataConnect, not in ${name}.`, list: (retryByItself) => retryByItself ? "Stopped: DataConnect could not save. Trying again." : "Stopped: DataConnect could not save.", label: () => "Stopped", kept: true, retry: true, button: true, failure: true, resumedByScheduler: true, bounded: true, spent: () => spentWords() },
  closed: { head: () => "DataConnect closed while this sync was running.", exportHead: "DataConnect closed while this export was being copied. What it copied is kept.", list: () => "Interrupted: DataConnect closed.", label: () => "Interrupted", kept: true, retry: true, button: true, failure: false },
  saveFault: { head: (name) => `This sync stopped because of a fault in DataConnect, not in ${name}.`, list: () => "Stopped: a fault in DataConnect.", label: () => "Stopped", kept: true, retry: true, button: true, failure: true },
  /** The same fault with nothing promised: the scheduler does not retry it by itself. */
  faultNoRetry: { head: (name) => `This sync stopped because of a fault in DataConnect, not in ${name}.`, list: () => "Stopped: a fault in DataConnect.", label: () => "Stopped", kept: true, retry: false, button: true, failure: true },
  startFault: { head: (name) => `This sync could not start because of a fault in DataConnect, not in ${name}.`, list: () => "Did not start: a fault in DataConnect.", label: () => "Did not start", kept: false, retry: true, button: true, failure: true },
  /** The connector's own status carries the cause, which only the technical details show. */
  unknown: { head: (name) => unknownSyncStop(name), list: () => unknownSyncStop(""), kept: false, retry: true, button: true, failure: true },
  connectorReported: {
    head: () => "The last sync couldn’t finish. Your records are kept.",
    detail: (name) => `DataConnect ran into a problem while copying from ${name || "the source"}. What it recorded is under Technical details.`,
    connectorTerminal: true,
    list: () => "Stopped: couldn’t finish copying.",
    kept: false,
    retry: false,
    button: true,
    failure: true,
  },
  /** The person pressed Stop, and the viewer is the run's owner: only the run's owner can stop it. */
  stoppedByYou: { head: () => "You stopped this sync.", list: () => "Stopped by you.", kept: true, retry: false, button: true, failure: false },
  /** Anyone else reading the history, or a stop no person asked for. */
  stopped: { head: () => STOPPED_SYNC, list: () => "Stopped.", kept: true, retry: false, button: true, failure: false },
  /** The connector names a version or capability this DataConnect does not have. No retry helps; an update may. */
  needsNewerVersion: { head: (name) => `${name} can't sync with this version of DataConnect.`, list: () => "Can't sync here.", kept: false, retry: false, button: false, failure: true, updateMayFix: true },
  /** The connector's own declaration is faulty. No retry helps; an update of the connector may. */
  faultyConnector: { head: (name) => `${name}'s connector has a fault that stops it syncing.`, list: () => "Can't sync here.", kept: false, retry: false, button: false, failure: true, updateMayFix: true },
} satisfies Record<string, WordedStop>;

/**
 * The words for a source whose chain of saving stops ended on a run DataConnect's closing cut short (see `getSavingStop`):
 * that run says "interrupted", but what the person needs is that saving stopped and the tries are spent. The same entry
 * as a save that kept failing, so the sentence, the button and the problem flag cannot drift from it.
 */
export const SPENT_SAVING_CHAIN_STOP: WordedStop = STOPS.savingFailed;

/** Failure codes with their own entry. The two the connector reports itself are matched last: its own error may name a cause the table words better. */
const CONNECTOR_REPORTED_CODES = ["connector_reported_failed", "connector_reported_cancelled"];
/**
 * Codes a source's own message can also contain ("authentication_error" in an upstream API's reply, a stale "session_expired"
 * beside a Stop). They are DataConnect's only when the runtime recorded them as the typed `evidence.reason`, and then they
 * win over any text; they are never matched in a connector's message, code or cause text.
 */
const TYPED_ONLY_CODES = ["authentication_error", "permission_error", "owner_cancelled", "owner_cancel_forced", "system_cancelled", "interaction_handler_invalid_response", "runtime_error"];
const STOP_CODES: Record<string, WordedStop> = {
  ingest_endpoint_saturated: STOPS.busy,
  ingest_storage_stalled: STOPS.storageStalled,
  ingest_retries_exhausted: STOPS.savingFailed,
  controller_terminated_before_run_finished: STOPS.closed,
  ingest_envelope_contract_violation: STOPS.saveFault,
  ingest_response_invalid: STOPS.saveFault,
  // DataConnect's own access was refused: the scheduler renews it and tries again by itself (#1053), so the sentence promises
  // a retry only when a schedule is armed. A check inside DataConnect that disagreed is never retried, so it promises nothing.
  authentication_error: STOPS.saveFault,
  permission_error: STOPS.faultNoRetry,
  // The part of DataConnect that relays a sign-in answer to the connector got an answer it could not read: DataConnect's own fault.
  interaction_handler_invalid_response: STOPS.faultNoRetry,
  // A runtime error with no more specific cause recorded: no plain sentence is honest, so it says it does not know why.
  runtime_error: STOPS.unknown,
  scheduler_dispatch_wedged: STOPS.startFault,
  store_unreadable: STOPS.startFault,
  connector_reported_failed: STOPS.unknown,
  connector_reported_cancelled: STOPS.unknown,
  // The two stop codes are worded per viewer in `resolveSyncCause`.
  owner_cancelled: STOPS.stoppedByYou,
  owner_cancel_forced: STOPS.stoppedByYou,
  // DataConnect cancelled the run itself (for example a browser view it could not restore). Never "You".
  system_cancelled: STOPS.stopped,
  // The default for a refusal with no typed side, as on a run recorded before the side was written.
  protocol_capability_unsupported: STOPS.needsNewerVersion,
  connector_declaration_faulty: STOPS.faultyConnector,
};

/** Who is reading. Only the run's owner can stop a run, so a Stop is "yours" only when the viewer is known to be that owner. */
export interface SyncCauseViewer {
  /** True only when the caller knows the viewer owns the run. Absent means neutral words, as for an admin reading a member's history. */
  viewerIsRunOwner?: boolean;
}

/** "You started it" is for the run's owner; anyone else, and any caller that does not know, reads the neutral line. */
export function startedByHandWords(viewerIsRunOwner: boolean | undefined): string {
  return viewerIsRunOwner === true ? "You started it" : "Started by hand";
}

function stopCause(stop: WordedStop, name: string): SyncCause {
  return { stop, sentence: stopSentence(stop, name, { copied: null, retryByItself: false }), action: null, known: true, needsPerson: false };
}

/** Only a run the schedule started (or its own retry) comes back by itself. A manual run, any other trigger and a run with no recorded trigger promise nothing. */
export function startedBySchedule(trigger: string | null | undefined): boolean {
  return trigger === "scheduled" || trigger === "retry";
}

/** The run is the source's newest, it stopped in a way DataConnect's own tries can end, and the last of them has failed. */
export function savingTriesSpentForRun(
  source: { lastRunId?: string | null; savingResumeTries?: number | null } | undefined,
  runId: string | null | undefined,
  stop?: WordedStop
): boolean {
  return stop?.bounded === true && Boolean(runId) && source?.lastRunId === runId && savingStopStep(source?.savingResumeTries ?? 0)?.final === true;
}

/**
 * Whether a run's row may say "DataConnect will try again on its own": the source has a schedule armed, this run is
 * the source's newest, and either the schedule started it or its cause is one the scheduler resumes whoever started it
 * (a busy stop). An older run never promises a retry because a schedule is armed today.
 */
export function retryPendingForRun(
  source: { retryArmed?: boolean; lastRunId?: string | null; savingResumeTries?: number | null } | undefined,
  runId: string | null | undefined,
  trigger: string | null | undefined,
  stop?: WordedStop
): boolean {
  // A bounded stop whose automatic tries are spent has none coming, whoever started it.
  if (savingTriesSpentForRun(source, runId, stop)) return false;
  return source?.retryArmed === true && Boolean(runId) && source.lastRunId === runId && (startedBySchedule(trigger) || stop?.resumedByScheduler === true);
}

/** A stored record count: a non-negative safe integer, or nothing. Anything else is not evidence of a count. */
export function recordCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function unknownSyncStop(_name: string): string {
  return "The last sync stopped and DataConnect doesn’t know why. Your records are kept.";
}

function recordOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>> : undefined;
}

/**
 * Whether DataConnect will retry this run: the gated answer stored on the run's gap. A connector's own
 * retryable claim never counts; the scheduler does not retry on it either.
 */
export function runFailureRetryability(gaps: unknown): boolean | null {
  if (!Array.isArray(gaps)) {
    return null;
  }
  const gap = gaps.map(recordOf).find((entry) => entry?.kind === "run_failed");
  const retryable = recordOf(gap?.recovery_hint)?.retryable;
  return typeof retryable === "boolean" ? retryable : null;
}

/** Stored evidence only. Raw text selects an authored sentence; it is never displayed. */
export function resolveSyncCause(evidence: SyncCauseEvidence, name: string, { viewerIsRunOwner = false }: SyncCauseViewer = {}): SyncCause {
  const values: string[] = [evidence.reason ?? "", evidence.error ?? ""];
  function visit(value: unknown, depth: number) {
    if (depth > 4 || !value) return;
    if (typeof value === "string") { values.push(value); try { visit(JSON.parse(value), depth+1); } catch { /* plain server message */ } }
    else if (Array.isArray(value)) for (const item of value) visit(item,depth+1);
    else if (typeof value === "object") for (const key of ["code","reason","message","cause","cause_chain"]) visit((value as Record<string,unknown>)[key],depth+1);
  }
  visit(evidence.connector_error,0);
  const text = values.join("\n").toLowerCase();
  // A recognized typed reason decides alone, before any free text: the runtime's own record outranks what a connector said.
  const typedReason = (evidence.reason ?? "").trim().toLowerCase();
  const typedStop = Object.hasOwn(STOP_CODES, typedReason) && !CONNECTOR_REPORTED_CODES.includes(typedReason) ? STOP_CODES[typedReason] : undefined;
  if (typedStop) return stopCause(typedStop === STOPS.stoppedByYou && !viewerIsRunOwner ? STOPS.stopped : typedStop, name);
  const connector = recordOf(evidence.connector_error);
  if (typedReason === SIGN_IN_PAGE_UNEXPECTED || (!REJECTED_SIGN_IN.test(typedReason) && (
      isSignInPageUnexpected(connector?.code, connector?.message ?? evidence.connector_error) ||
      isSignInPageUnexpected(connector?.code, evidence.error) ||
      isSignInPageUnexpected(connector?.code, evidence.reason)))) {
    return { sentence: `${name} showed a page DataConnect didn't expect, so it never got to sign in. Your saved sign-in was not tried.`,
      action: null, known: true, needsPerson: true, signInPageUnexpected: true };
  }
  if (/(?:^|[^a-z])(?:[a-z]+_)*session_(?:expired|inactive|required|failed)(?:$|[^a-z])|(?:session|sign-in) (?:is |was )?(?:no longer|not) active/.test(text)) return { sentence: `${name} asked for a new sign-in.`, action: "Sign in again", known: true, needsPerson: true };
  if (REJECTED_SIGN_IN.test(text)) {
    return { sentence: `${name} didn't accept the sign-in.`, action: "Sign in again", known: true, needsPerson: true, credentialRejected: true };
  }
  if (/\b(auth_blocked|login_blocked|access_denied)\b/.test(text)) return { sentence: `${name} didn't let DataConnect sign in.`, action: "Sign in again", known: true, needsPerson: true };
  if (/\b(interaction_timeout|assistance_timeout|assistance_timed_out|login_timeout)\b/.test(text)) return { sentence: "The sign-in wasn't finished.", action: "Try again", known: true, needsPerson: true };
  if (/\bupstream_unavailable\b/.test(text)) return { sentence: `${name} was not available.`, action: "Try again", known: true, needsPerson: false, unavailable: true };
  if (/\b(?:rate_limited|upstream_pressure)\b/.test(text)) return { sentence: `${name} asked DataConnect to slow down.`, action: null, known: true, needsPerson: false, slowDown: true };
  if (/\bstatic_secret_credential_unavailable\b/.test(text)) return { sentence: `DataConnect could not find the saved sign-in details for ${name}.`, action: "Sign in again", known: true, needsPerson: true };
  if (/\b(?:surface_start_failed|headed_browser_unavailable)\b|browsertype\.launch/.test(text)) return { sentence: "DataConnect could not start its browser.", action: null, known: true, needsPerson: false };
  for (const [code, stop] of Object.entries(STOP_CODES)) if (!CONNECTOR_REPORTED_CODES.includes(code) && !TYPED_ONLY_CODES.includes(code) && new RegExp(`\\b${code}\\b`).test(text)) return stopCause(stop === STOPS.stoppedByYou && !viewerIsRunOwner ? STOPS.stopped : stop, name);
  if (/\bingest_http_error\b/.test(text)) return { sentence: "DataConnect could not save the copies because its storage refused them.", action: null, known: true, needsPerson: false };
  if (/\bconnector_protocol_violation\b/.test(text)) return { sentence: `DataConnect could not use the copy from ${name}.`, action: null, known: true, needsPerson: false };
  if (/\b(?:econnrefused|econnreset|enotfound|eai_again|etimedout)\b/.test(text)) return { sentence: `DataConnect could not reach everything it needed to sync ${name}.`, action: null, known: true, needsPerson: false };
  if (/\bconnector_exit_without_done\b/.test(text)) return { sentence: "The sync stopped before it reported a result.", action: null, known: true, needsPerson: false };
  if (/\bstream_collection_failed\b/.test(text)) return { sentence: `DataConnect could not copy some records from ${name}.`, action: "Try again", known: true, needsPerson: false };
  if (/\bvenmo_login_incomplete_after_submit\b/.test(text)) return { sentence: "The sign-in wasn't finished.", action: "Try again", known: true, needsPerson: true };
  if (/\b(?:launch_failed|implementation_changed_before_launch)\b/.test(text)) return { sentence: "DataConnect could not start this sync.", action: null, known: true, needsPerson: false };
  if (/\bcontroller_restarted\b/.test(text)) return { sentence: "DataConnect restarted before the sync finished.", action: null, known: true, needsPerson: false };
  if (/\bqueued_before_upgrade\b/.test(text)) return { sentence: "DataConnect was updated while this sync was waiting, so it did not run.", action: "Try again", known: true, needsPerson: false };
  if (/\brun_timed_out\b/.test(text)) return { sentence: "DataConnect stopped the sync because it took too long.", action: null, known: true, needsPerson: false };
  // A connector error arrives as an object from the run summary, or as its bare message when the run carried no code.
  const connectorMessage = typeof evidence.connector_error === "string" ? evidence.connector_error : recordOf(evidence.connector_error)?.message;
  if (typedReason === "connector_reported_failed" && typeof connectorMessage === "string" && connectorMessage.trim()) {
    return stopCause(STOPS.connectorReported, name);
  }
  for (const code of CONNECTOR_REPORTED_CODES) if (new RegExp(`\\b${code}\\b`).test(text)) return stopCause(STOP_CODES[code]!, name);
  return { sentence: unknownSyncStop(name), action: "Try again", known: false, needsPerson: false };
}

/** True for the entry a stop with no recognised cause is worded with. A fact about the stop, not about its words. */
export function isUnknownStop(stop: WordedStop): boolean {
  return stop === STOPS.unknown;
}

export function copiedRecords(count: number): string {
  return count === 0 ? "Nothing to copy" : `copied ${count.toLocaleString("en-US")} record${count === 1 ? "" : "s"}`;
}

/** The one thing to check after an empty first sync. */
export const EMPTY_FIRST_SYNC_CHECK = "Check that the account has something to copy, then try again.";
