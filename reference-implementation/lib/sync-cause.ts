// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { INGEST_STORAGE_FULL, isStorageFullCode, STORAGE_FULL_WORDS } from "./storage-full.ts";
import { isSlowedDownReason, isSourceUnavailableReason } from "../runtime/recovery-reason-codes.ts";
/** needsPerson: the owner must act (sign in, finish a check); a retry cannot happen by itself. Separate from the button label, which depends on the kind of source. */
/** The one label for running a sync again after a failure, on every page that offers it. */
export const RETRY_AFTER_FAILURE_LABEL = "Try again";

export interface ArmableSchedule {
  readonly effective_mode?: string | null;
  readonly enabled?: boolean;
  readonly human_attention_needed?: boolean;
  readonly ineligibility_reason?: string | null;
  readonly next_due_at?: string | null;
  readonly scheduler_backoff?: {
    readonly next_run_at?: string | null;
    readonly recommended_health_state?: string | null;
  } | null;
}

/** When the schedule will next try on its own, if it can. */
export function automaticRetryAt(schedule: ArmableSchedule | null | undefined, now: Date): string | null {
  if (schedule?.enabled !== true || schedule.effective_mode !== "automatic" || schedule.human_attention_needed ||
      schedule.ineligibility_reason || schedule.scheduler_backoff?.recommended_health_state === "blocked") {
    return null;
  }
  const next = schedule.scheduler_backoff?.next_run_at ?? schedule.next_due_at;
  return next && Date.parse(next) > now.getTime() ? next : null;
}

const REJECTED_SIGN_IN = /\b(auth_failed|invalid_credentials|authentication_failed|login_failed|credential_rejected|credential_invalid|credentials_invalid|stored_credential_rejected)\b/;

/**
 * A reported code with its source's own prefix words ("jellyfin_auth_failed"): the whole identifier is the code, and the
 * code ends where the identifier ends. `\b` cannot do this because "_" is a word character. It is tested only against
 * an identifier (see `reportedIdentifier`), so "oauth_failed" and "auth_failed_x" stay unmatched.
 */
const prefixedCode = (codes: string) => new RegExp(`^(?:[a-z0-9]+_)*(?:${codes})$`);
/** `http_401` is the same fact: the service answered that the request carries no sign-in it accepts. */
const REJECTED_SIGN_IN_CODE = prefixedCode("http_401|auth_failed|invalid_credentials|authentication_failed|login_failed|credential_rejected|credential_invalid|credentials_invalid|stored_credential_rejected");
/** The source could not tell a refused sign-in from a check it wants the person to finish: either way the person signs in again. */
const SIGN_IN_OR_CHALLENGE_CODE = prefixedCode("source_auth_or_challenge");
/** The source names an ended or missing session: the step it asks for is a new sign-in, whatever its hint says. */
const SESSION_ENDED_CODE = /(?:^|_)session_(?:expired|inactive|required|failed)$/;
/** A bounded identifier safe to show and to match: lowercase letters, digits and underscores. */
const SAFE_IDENTIFIER = /^[a-z0-9_]{1,80}$/;
/** A connector's reported code alone can establish a failed sign-in. Ignore free text and server errors. */
export function isSignInFailureCode(code: unknown): boolean {
  if (typeof code !== "string" || !SAFE_IDENTIFIER.test(code)) return false;
  return code === "authentication_error" || REJECTED_SIGN_IN_CODE.test(code) ||
    SIGN_IN_OR_CHALLENGE_CODE.test(code) || SESSION_ENDED_CODE.test(code);
}

/** The form connectors throw with a detail behind the code: "reddit_auth_failed: 401 on /me". The code stands first and ends at the colon. */
const LEADING_IDENTIFIER = /^([a-z0-9_]{1,80}): /;
/**
 * The connection itself failed, before any service answered: the system's own codes (Node and Chromium), and the one
 * text `fetch` gives every such failure when a connector passes on no code. A bare "timeout" is not here: a page that
 * was slow to show a field says that too.
 */
const NOT_REACHED = /\b(?:econnrefused|econnreset|enotfound|eai_again|etimedout|enetunreach|ehostunreach|und_err_connect_timeout|err_(?:name_not_resolved|internet_disconnected|network_changed|address_unreachable|connection_(?:refused|reset|timed_out|closed)))\b|(?:^|: )fetch failed(?=$|:| [[(])/m;
/** The closed `DONE.error.recovery_hint` vocabulary of the collection profile. `unknown` says nothing, so it counts as no hint. */
const RECOVERY_ACTIONS = ["retry_by_runtime", "retry_on_connector_upgrade", "refresh_credentials", "manual_action_required", "update_selector", "upstream_unblock", "not_retriable"];

/** The two claims that ask for the person: a new key or sign-in, or a step at the source. */
export type DisplayRecoveryHint = "refresh_credentials" | "manual_action_required";

/** Preserve only the claims that ask for the person, for display; never a runtime recovery decision. */
export function displayRecoveryHint(value: unknown): DisplayRecoveryHint | undefined {
  const action = typeof value === "string" ? value : value && typeof value === "object" && !Array.isArray(value) ? (value as { action?: unknown }).action : undefined;
  return action === "refresh_credentials" || action === "manual_action_required" ? action : undefined;
}

/** Presentation belongs to the cause row. The current sentence is composed
 * here; history never has to interpret its wording. */
export interface CauseWords { fact: string; currentFact?: string; advice?: string }
function currentCauseWords(words: CauseWords): string {
  return [words.currentFact ?? words.fact, words.advice].filter(Boolean).join(" ");
}
function ordinaryCause(words: CauseWords, result: Omit<SyncCause, "sentence" | "history">): SyncCause {
  return { ...result, sentence: currentCauseWords(words), history: words };
}

export interface SyncCauseEvidence { reason?: string | null; error?: string | null; connector_error?: unknown }

/** When a known sign-in entry field was never shown, not a rejected credential. */
export const SIGN_IN_PAGE_UNEXPECTED = "sign_in_page_unexpected";
export const SIGN_IN_PAGE_UNEXPECTED_HEADING = "The last sync couldn’t finish. Your records are kept.";
export const SIGN_IN_PAGE_BROWSER_UNAVAILABLE = "There is no visible browser to continue this sync.";
export function signInPageNeedsYou(name: string): string {
  return `${name} needs you to get past a page.`;
}
const MAINTENANCE_PAGE = /\b(?:maintenance page|(?:down for|undergoing) (?:scheduled )?maintenance)\b/iu;

export function isSignInPageUnexpected(code: unknown, message: unknown): boolean {
  if (typeof message !== "string" || message.length > 16_384) return false;
  if (MAINTENANCE_PAGE.test(message) || NOT_REACHED.test(message)) return false;
  const usaa = code === "usaa_session_failed" || ((code === undefined || code === null) && /^usaa_session_failed:\s/i.test(message));
  // First USAA sign-in input only; an arbitrary missing field (including a
  // later password, challenge or record field) does not prove no credentials were tried.
  return usaa && /page\.waitForSelector:\s*Timeout\s+\d+\s*ms exceeded/i.test(message) &&
    /waiting for locator\(\s*["'`]?input\[name=["']memberId["']\]/i.test(message);
}

export interface SyncCause { /** Ordinary history presentation; absent for unchanged specialized causes. */ history?: CauseWords; /** The viewer, who owns the run, stopped it: pages say "You stopped it", never a neutral "was stopped". */ stoppedByYou?: true; /** A known sign-in entry field was never shown: not a rejected credential, and the saved sign-in was not tried. */ signInPageUnexpected?: true; /** The data source gave a reason and DataConnect has no words for it. */ unrecognised?: true; /** That reason as a bounded identifier, when the connector's `code` is one (a message is never shown, even one that looks like an identifier). The only form shown, in the folded details; free text is never shown. */ reasonGiven?: string; /** A sync that stopped with its own worded entry: its words depend on who started it and what was copied, see stopSentence. */ stop?: WordedStop; sentence: string; action: "Sign in again" | "Enter the key again" | "Try again" | null; known: boolean; needsPerson: boolean; /** The service itself did not answer (retryable). Not a fault in DataConnect's program. */ unavailable?: boolean; /** The service refused the saved credential. */ credentialRejected?: boolean; /** It refused the credential and the source says a retry may do: `refusedDetails` decides whether the retry or the details come first. */ refusedButRetryable?: true; /** The service asked for a new sign-in and gave no more specific reason. */ newSignInAsked?: true; /** The service asked DataConnect to slow down: waiting is the remedy, not another try now. */ slowDown?: boolean }
/** Said after a failure when the next scheduled check will run the sync again. One wording for every page. */
export const TRY_AGAIN_AT_NEXT_CHECK = "DataConnect will try again at the next check.";
/** Said when a failed or paused sync retries by itself; `coming` is an optional " in 20 minutes". One wording for the backed-off row and the busy-sync words. */
export function tryAgainOnItsOwn(coming = ""): string {
  return `DataConnect will try again on its own${coming}.`;
}

/** A background sync needs a browser, and this Linux computer has no private display to show it on. No browser was started. */
export const PRIVATE_DISPLAY_UNAVAILABLE = "private_display_unavailable";
const DISPLAY_FACT = "This source opens a browser.";
const INSTALL_PRIVATE_DISPLAY = "Install Xvfb to sync it in the background";
const DISPLAY_WORDS: CauseWords = {
  fact: "This background sync could not open its browser.",
  currentFact: DISPLAY_FACT,
  advice: `${INSTALL_PRIVATE_DISPLAY}, or choose Sync now.`,
};
export const PRIVATE_DISPLAY_UNAVAILABLE_SENTENCE = currentCauseWords(DISPLAY_WORDS);
/** The same where the page offers no "Sync now". */
export const PRIVATE_DISPLAY_UNAVAILABLE_NO_START_SENTENCE = currentCauseWords({ ...DISPLAY_WORDS, advice: `${INSTALL_PRIVATE_DISPLAY}.` });
/** Said of the last sync once nothing holds the source any more: the next check starts it. */
export const PRIVATE_DISPLAY_WAS_UNAVAILABLE_SENTENCE = "The last background sync could not open its browser.";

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
  /** Authored historical head/list, or null when the existing no-retry words already state the fact. */
  history?: { head: (name: string) => string; list: string } | null | undefined;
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
  /** The retry is promised whenever a schedule is armed, whoever started the run (the site's block is lifted by waiting, not by who pressed Sync). Other stops promise it only for a run the schedule started. */
  retryWhenArmed?: boolean;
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
  /** Only an update of the data source fixes it: the words and the one control depend on whether an update is ready and on who may apply it. */
  needsUpdate?: true;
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
  busy: { history: null, head: (_name, retryByItself) => `This sync ${retryByItself ? "paused" : "stopped"} because DataConnect was busy saving other data.`, list: (retryByItself) => `${retryByItself ? "Paused" : "Stopped"}: DataConnect was busy.`, label: (retryByItself) => retryByItself ? "Paused" : "Stopped", kept: true, retry: true, button: true, failure: true, resumedByScheduler: true },
  /**
   * A write held DataConnect's storage past its limit, or the saving wait ran past 20 minutes. DataConnect's fault, never the
   * source's: the scheduler tries again by itself, a bounded number of times, and `spent` says so when the last one failed.
   */
  storageFull: { history: null, head: () => STORAGE_FULL_WORDS, list: () => "Stopped: no free disk space.", label: () => "Stopped", kept: true, retry: false, button: true, failure: true },
  storageStalled: { history: null, head: (name, _retryByItself, savingLimitMs) => `This sync stopped because DataConnect could not save for ${savingLimitWords(savingLimitMs)}. That is a fault in DataConnect, not in ${name}.`, list: (retryByItself) => retryByItself ? "Stopped: DataConnect could not save. Trying again." : "Stopped: DataConnect could not save.", label: () => "Stopped", kept: true, retry: true, button: true, failure: true, resumedByScheduler: true, bounded: true, spent: () => spentWords() },
  /** A save that kept failing for another reason, after the runtime's attempt bound. The same promise and the same bound. */
  savingFailed: { history: null, head: (name) => `This sync stopped because DataConnect could not save what it copied, after several tries. That is a fault in DataConnect, not in ${name}.`, list: (retryByItself) => retryByItself ? "Stopped: DataConnect could not save. Trying again." : "Stopped: DataConnect could not save.", label: () => "Stopped", kept: true, retry: true, button: true, failure: true, resumedByScheduler: true, bounded: true, spent: () => spentWords() },
  closed: { history: null, head: () => "DataConnect closed while this sync was running.", exportHead: "DataConnect closed while this export was being copied. What it copied is kept.", list: () => "Interrupted: DataConnect closed.", label: () => "Interrupted", kept: true, retry: true, button: true, failure: false },
  saveFault: { history: null, head: (name) => `This sync stopped because of a fault in DataConnect, not in ${name}.`, list: () => "Stopped: a fault in DataConnect.", label: () => "Stopped", kept: true, retry: true, button: true, failure: true },
  /** The same fault with nothing promised: the scheduler does not retry it by itself. */
  faultNoRetry: { history: null, head: (name) => `This sync stopped because of a fault in DataConnect, not in ${name}.`, list: () => "Stopped: a fault in DataConnect.", label: () => "Stopped", kept: true, retry: false, button: true, failure: true },
  startFault: { history: null, head: (name) => `This sync could not start because of a fault in DataConnect, not in ${name}.`, list: () => "Did not start: a fault in DataConnect.", label: () => "Did not start", kept: false, retry: true, button: true, failure: true },
  /** The connector's own status carries the cause, which only the technical details show. */
  unknown: { history: {head: () => "This sync stopped. DataConnect couldn’t tell why.", list: "This sync stopped. DataConnect couldn’t tell why."}, head: () => unknownSyncStop(), list: () => unknownSyncStop(), kept: false, retry: true, button: true, failure: true },
  /** The data source gave a reason and DataConnect has no words for it. Not the same as no reason at all. The scheduler does not retry a reason the connector reported itself, so no retry is promised. */
  unrecognised: { history: null, head: () => UNRECOGNISED_REASON_STOP, list: () => UNRECOGNISED_REASON_STOP, connectorTerminal: true, kept: false, retry: false, button: true, failure: true },
  /** DataConnect restarted while the sync waited for the person: the person starts it again. */
  restartedWhileWaiting: { history: {head: name => `DataConnect restarted while ${name} was waiting for you.`, list: "Interrupted: DataConnect restarted."}, head: (name) => currentCauseWords({ fact: `DataConnect restarted while ${name} was waiting for you.`, advice: "Sync again to get a new request." }), list: () => "Interrupted: DataConnect restarted.", label: () => "Interrupted", kept: false, retry: false, button: true, failure: false },
  /** The data source says the site blocked the sync (recovery_hint upstream_unblock). A retry may work, so it says so only while one is armed. */
  blocked: { history: null, head: (name) => `${name} blocked this sync.`, list: () => "Blocked by the site.", kept: false, retry: true, retryWhenArmed: true, button: true, failure: true },
  /** The data source says the site changed and its selectors no longer read it (recovery_hint update_selector). */
  siteChanged: { history: {head: name => `${name} changed its site, and this data source could not read it then.`, list: "Could not read the site."}, head: (name) => `${name} changed its site, and this data source can’t read it yet.`, list: () => "Can’t read the site.", kept: false, retry: false, button: false, failure: true, needsUpdate: true },
  /** The app details that a sign-in needs are not saved in Settings. The sign-in itself is good, so no page asks for a new one. */
  appSettingsMissing: { history: undefined, head: (name) => `${name} needs its app details. Enter them in Settings, under Sign-in apps for data sources, then sync again. You do not have to connect it again.`, list: () => "Needs its app details.", kept: false, retry: false, button: true, failure: true },
  /** The data source says it needs a newer connector (recovery_hint retry_on_connector_upgrade). */
  needsConnectorUpdate: { history: {head: () => "This data source needed an update before it could sync again.", list: "Needed an update."}, head: () => "This data source needs an update before it can sync again.", list: () => "Needs an update.", kept: false, retry: false, button: false, failure: true, needsUpdate: true },
  /** The data source says trying again will not help (recovery_hint not_retriable). Nothing to retry and nothing for the person to do. */
  notRetriable: { history: {head: name => `${name} said this sync could not succeed by trying again.`, list: "The source said trying again would not help."}, head: (name) => `${name} said this sync can’t succeed by trying again.`, detail: () => "Nothing for you to do.", list: () => "Trying again won’t help.", kept: false, retry: false, button: false, failure: true },
  /** The data source says DataConnect retries it (recovery_hint retry_by_runtime). The retry is promised only while one is armed; the person is offered no sync of their own, since the source said the runtime retries. */
  retryByRuntime: { history: null, head: (name) => `${name} asked DataConnect to try again later.`, list: () => "Asked to try again later.", kept: false, retry: true, retryWhenArmed: true, button: false, failure: true },
  /** The person pressed Stop, and the viewer is the run's owner: only the run's owner can stop it. */
  stoppedByYou: { history: null, head: () => "You stopped this sync.", list: () => "Stopped by you.", kept: true, retry: false, button: true, failure: false },
  /** Anyone else reading the history, or a stop no person asked for. */
  stopped: { history: null, head: () => STOPPED_SYNC, list: () => "Stopped.", kept: true, retry: false, button: true, failure: false },
  /** The connector names a version or capability this DataConnect does not have. No retry helps; an update may. */
  needsNewerVersion: { history: {head: name => `${name} could not sync with that version of DataConnect.`, list: "Could not sync here."}, head: (name) => `${name} can’t sync with this version of DataConnect.`, list: () => "Can’t sync here.", kept: false, retry: false, button: false, failure: true, updateMayFix: true, needsUpdate: true },
  /** The connector's own declaration is faulty. No retry helps; an update of the connector may. */
  faultyConnector: { history: {head: name => `${name}’s connector had a fault that stopped it syncing.`, list: "Could not sync here."}, head: (name) => `${name}’s connector has a fault that stops it syncing.`, list: () => "Can’t sync here.", kept: false, retry: false, button: false, failure: true, updateMayFix: true },
} satisfies Record<string, WordedStop & { history: WordedStop["history"] }>;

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
const TYPED_ONLY_CODES = [INGEST_STORAGE_FULL, "authentication_error", "permission_error", "owner_cancelled", "owner_cancel_forced", "system_cancelled", "interaction_handler_invalid_response", "runtime_error", "controller_terminated_while_awaiting_owner_interaction"];
const STOP_CODES: Record<string, WordedStop> = {
  ingest_endpoint_saturated: STOPS.busy,
  ingest_storage_stalled: STOPS.storageStalled,
  ingest_retries_exhausted: STOPS.savingFailed,
  [INGEST_STORAGE_FULL]: STOPS.storageFull,
  controller_terminated_before_run_finished: STOPS.closed,
  controller_terminated_while_awaiting_owner_interaction: STOPS.restartedWhileWaiting,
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
  // The installed connector version asks for something this DataConnect does not supply. Only another version starts.
  unsupported_required_binding: STOPS.needsConnectorUpdate,
  provider_app_settings_missing: STOPS.appSettingsMissing,
};

/** What the page knows about the source and its reader. Only the run's owner can stop a run, so a Stop is "yours" only when the viewer is known to be that owner. */
export interface SyncCauseContext {
  /** The kind of the secret the source saved (the row's `credential_kind`). Absent means a sign-in: no page names a key it does not know of. */
  credentialKind?: string | null;
  /** True only when the caller knows the viewer owns the run. Absent means neutral words, as for an admin reading a member's history. */
  viewerIsRunOwner?: boolean;
}

/** "You started it" is for the run's owner; anyone else, and any caller that does not know, reads the neutral line. */
export function startedByHandWords(viewerIsRunOwner: boolean | undefined): string {
  return viewerIsRunOwner === true ? "You started it" : "Started by hand";
}

export function historyStopHead(stop: WordedStop, name: string, savingLimitMs?: number | null): string {
  return stop.history?.head(name) ?? stop.head(name, false, savingLimitMs);
}
/** `retryByItself` only for the source's newest run with a retry armed (`retryPendingForRun`): an older run promises nothing. */
export function historyStopList(stop: WordedStop, retryByItself = false): string {
  return stop.history?.list ?? stop.list(retryByItself);
}

function stopCause(stop: WordedStop, name: string): SyncCause {
  return { stop, ...(stop.history !== undefined && { history: { fact: historyStopHead(stop, name) } }), sentence: stopSentence(stop, name, { copied: null, retryByItself: false }), action: null, known: true, needsPerson: false, ...(stop === STOPS.stoppedByYou ? { stoppedByYou: true as const } : {}) };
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
  /** A stop that is retried whenever a schedule is armed (`retryWhenArmed`) promises it whoever started the run. */
  stop?: WordedStop
): boolean {
  // A bounded stop whose automatic tries are spent has none coming, whoever started it.
  if (savingTriesSpentForRun(source, runId, stop)) return false;
  return source?.retryArmed === true && Boolean(runId) && source.lastRunId === runId && (startedBySchedule(trigger) || stop?.resumedByScheduler === true || stop?.retryWhenArmed === true);
}

/** A stored record count: a non-negative safe integer, or nothing. Anything else is not evidence of a count. */
export function recordCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const STOPPED_WITHOUT_KNOWN_CAUSE = "The last sync stopped. DataConnect couldn’t tell why.";

/** An absent and an unrecognised reason say the same thing to the person. */
export function unknownSyncStop(): string {
  return STOPPED_WITHOUT_KNOWN_CAUSE;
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

/** For a stop where the data source gave a reason DataConnect has no words for. The reason itself is shown in the folded details. */
export const UNRECOGNISED_REASON_STOP = STOPPED_WITHOUT_KNOWN_CAUSE;

/** The `recovery_hint` actions a connector's error (or the gaps passed as its error) declares, from the closed vocabulary: a bare string or `{ action }`. */
function recoveryActionsOf(value: unknown, depth = 0): string[] {
  if (depth > 4 || !value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap((item) => recoveryActionsOf(item, depth + 1));
  const hint = (value as Record<string, unknown>).recovery_hint;
  const action = typeof hint === "string" ? hint : hint && typeof hint === "object" ? (hint as { action?: unknown }).action : undefined;
  return typeof action === "string" && RECOVERY_ACTIONS.includes(action) ? [action] : [];
}

/**
 * The one identifier a connector's own error names, or null: its `code`, else its `message` when the whole message is
 * itself an identifier or starts with one and a colon. Prose that merely contains one ("previous error was x_auth_failed") is not an identifier. An error
 * the connector marks retryable names nothing here, because a retry is the remedy, not the person.
 */
function reportedIdentifier(connectorError: unknown, codeOnly = false): string | null {
  let error = connectorError;
  if (typeof error === "string") { try { error = JSON.parse(error); } catch { return null; } }
  if (!error || typeof error !== "object" || Array.isArray(error)) return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  for (const candidate of codeOnly ? [code] : [code, message]) {
    if (typeof candidate === "string" && SAFE_IDENTIFIER.test(candidate.trim())) return candidate.trim();
  }
  return codeOnly || typeof message !== "string" ? null : LEADING_IDENTIFIER.exec(message.trim())?.[1] ?? null;
}

/** Whether the connector's own error says a retry is the remedy. */
function reportsRetryable(connectorError: unknown): boolean {
  let error = connectorError;
  if (typeof error === "string") { try { error = JSON.parse(error); } catch { return false; } }
  return Boolean(error) && typeof error === "object" && !Array.isArray(error) && (error as { retryable?: unknown }).retryable === true;
}

/**
 * A run's connector error as one object, from the flat `connector_error_*` fields its terminal event and its status carry.
 * Every page reads it this way: the bare message hides the identifier it names, and dropping the retry flag lets the
 * message's words ask for a sign-in that a page holding the flag does not.
 */
export function flatConnectorError(data: object | null | undefined): Record<string, unknown> | undefined {
  const fields = (data ?? {}) as Record<string, unknown>;
  const code = typeof fields.connector_error_code === "string" && fields.connector_error_code ? fields.connector_error_code : null;
  const message = typeof fields.connector_error_message === "string" && fields.connector_error_message ? fields.connector_error_message : null;
  const hint = displayRecoveryHint(fields.connector_error_recovery_hint);
  const retryable = typeof fields.connector_error_retryable === "boolean" ? fields.connector_error_retryable : undefined;
  if (!(code || message || hint) && retryable === undefined) return undefined;
  return { code, message, ...(retryable === undefined ? {} : { retryable }), ...(hint ? { recovery_hint: hint } : {}) };
}

/** The terminal event and status can each carry part of the same reported error. */
export function runConnectorError(event: object | null | undefined, status: object | null | undefined): Record<string, unknown> | undefined {
  const first = flatConnectorError(event);
  const second = flatConnectorError(status);
  if (!first || !second) return first ?? second;
  return { ...second, ...first, code: first.code ?? second.code, message: first.message ?? second.message };
}

/** The one rule for what a source saved: a username and password is a sign-in, any other saved secret is a key. */
export function isSavedKey(credentialKind: string | null | undefined): boolean {
  return Boolean(credentialKind) && credentialKind !== "username_password";
}

/** The person's step is the source's saved key or sign-in, so the action goes to its repair and no sync can end the stop. */
export function repairsSignIn(cause: Pick<SyncCause, "action">): boolean {
  return cause.action === "Sign in again" || cause.action === "Enter the key again";
}

/**
 * The cause of a stop, in the words and with the step every page shows. A saved key cannot be "signed in" with again, so
 * however a source refuses one, the sentence and the step name the key.
 */
export function resolveSyncCause(evidence: SyncCauseEvidence, name: string, context: SyncCauseContext = {}): SyncCause {
  const cause = causeOf(evidence, name, context);
  if (cause.action !== "Sign in again" || !isSavedKey(context.credentialKind)) return cause;
  const refused = cause.credentialRejected === true || cause.newSignInAsked === true;
  return { ...cause, action: "Enter the key again", ...(refused ? { credentialRejected: true, sentence: `${name} didn’t accept the key.` } : {}) };
}

/** Stored evidence only. Raw text selects an authored sentence; it is never displayed. */
function causeOf(
  evidence: SyncCauseEvidence,
  name: string,
  { viewerIsRunOwner = false }: SyncCauseContext,
  fromGap = false
): SyncCause {
  const values: string[] = [evidence.reason ?? "", evidence.error ?? ""];
  function visit(value: unknown, depth: number) {
    if (depth > 4 || !value) return;
    if (typeof value === "string") { values.push(value); try { visit(JSON.parse(value), depth+1); } catch { /* plain server message */ } }
    else if (Array.isArray(value)) for (const item of value) visit(item,depth+1);
    else if (typeof value === "object") for (const key of ["code","reason","message","cause","cause_chain"]) visit((value as Record<string,unknown>)[key],depth+1);
  }
  visit(evidence.connector_error,0);
  // Whether the data source itself said anything: its own error, never DataConnect's typed reason, which says only that the source reported a failure.
  let gaveReason = false;
  function noteGiven(value: unknown, depth: number) {
    if (depth > 4 || !value) return;
    if (typeof value === "string") { if (value.trim()) gaveReason = true; }
    else if (Array.isArray(value)) for (const item of value) noteGiven(item, depth+1);
    else if (typeof value === "object") for (const key of ["code","message"]) noteGiven((value as Record<string,unknown>)[key], depth+1);
  }
  noteGiven(evidence.connector_error,0);
  const reportedId = reportedIdentifier(evidence.connector_error);
  // Shown only when it is the connector's `code`. A message is free text even when it looks like an identifier, so it
  // may select an authored sentence below but is never displayed.
  const reasonGiven = reportedIdentifier(evidence.connector_error, true) ?? undefined;
  const text = values.join("\n").toLowerCase();
  // A recognized typed reason decides alone, before any free text: the runtime's own record outranks what a connector said.
  const typedReason = (evidence.reason ?? "").trim().toLowerCase();
  if (isStorageFullCode(evidence.reason)) return stopCause(STOPS.storageFull, name);
  const typedStop = Object.hasOwn(STOP_CODES, typedReason) && !CONNECTOR_REPORTED_CODES.includes(typedReason) ? STOP_CODES[typedReason] : undefined;
  if (typedStop && !(typedStop === STOPS.unknown && (recoveryActionsOf(evidence.connector_error).length > 0 || reportsRetryable(evidence.connector_error)))) return stopCause(typedStop === STOPS.stoppedByYou && !viewerIsRunOwner ? STOPS.stopped : typedStop, name);
  // An outage on one stream must not hide a step the owner can take on another.
  if (Array.isArray(evidence.connector_error)) {
    for (const gap of evidence.connector_error) {
      const entry = recordOf(gap);
      if (!entry) continue;
      const cause = causeOf({ connector_error: { ...entry, code: entry.code ?? entry.reason } }, name, { viewerIsRunOwner }, true);
      if (cause.needsPerson) return cause;
    }
  }
  // Connector hints are display claims; an explicit rejection code retains its existing result.
  const hints = recoveryActionsOf(evidence.connector_error).filter((hint) => !reasonGiven ||
    !((hint === "refresh_credentials" && REJECTED_SIGN_IN_CODE.test(reasonGiven)) || (hint === "manual_action_required" && SESSION_ENDED_CODE.test(reasonGiven))));
  // When the source already gave a retry policy, preserve it. Evidence of a
  // maintenance page can instead correct a guessed step at sign-in.
  const hasRetryPolicy = hints.includes("not_retriable") || hints.includes("retry_by_runtime");
  const signInCode = [typedReason, reportedId].find((code) =>
    code && (REJECTED_SIGN_IN_CODE.test(code) || SIGN_IN_OR_CHALLENGE_CODE.test(code) ||
      /(?:^|_)session_(?:expired|inactive|required)$/.test(code))
  );
  if (!hasRetryPolicy && !signInCode && (values.some(isSourceUnavailableReason) || MAINTENANCE_PAGE.test(text))) {
    return ordinaryCause({ fact: `${name} was not available.` }, { action: "Try again", known: true, needsPerson: false, unavailable: true });
  }
  // A connector's own ask can come from any refusal, a block or a rate limit included, so the words promise no more than a
  // try. In a gap list the runtime has checked the hint.
  if (hints.includes("refresh_credentials")) return { sentence: fromGap || Array.isArray(evidence.connector_error) || typedStop === STOPS.unknown ? `${name} asked for a new sign-in.` : `${name} didn’t let DataConnect in. Signing in again may help.`, action: "Sign in again", known: true, needsPerson: true, newSignInAsked: true };
  // The action is the source's to name and the hint does not name it, so this is a step for the person, not a sign-in.
  if (hints.includes("manual_action_required")) return { sentence: `${name} is waiting for you to finish a step.`, action: "Try again", known: true, needsPerson: true };
  // The hints with their own words: the words are shared, never per source. A retry is promised only where the stop's entry allows it.
  const hintStop = hints.includes("upstream_unblock") ? STOPS.blocked
    : hints.includes("update_selector") ? STOPS.siteChanged
    : hints.includes("retry_on_connector_upgrade") ? STOPS.needsConnectorUpdate
    : hints.includes("not_retriable") ? STOPS.notRetriable
    : hints.includes("retry_by_runtime") ? STOPS.retryByRuntime
    : undefined;
  if (hintStop) return stopCause(hintStop, name);
  const fromText = (): SyncCause => {
    const connector = recordOf(evidence.connector_error);
    if (typedReason === SIGN_IN_PAGE_UNEXPECTED || (!REJECTED_SIGN_IN.test(typedReason) && (
        isSignInPageUnexpected(connector?.code, connector?.message ?? evidence.connector_error) ||
        isSignInPageUnexpected(connector?.code, evidence.error) ||
        isSignInPageUnexpected(connector?.code, evidence.reason)))) {
      return { sentence: `${name} showed a page DataConnect didn’t expect, so it never got to sign in. Your saved sign-in was not tried.`,
        action: null, known: true, needsPerson: true, signInPageUnexpected: true };
    }
    // Typed recovery is the only authority when present: a declared hint, or the connector's own retryable flag. Text that
    // names a sign-in or a step for the person is a fallback for an error with neither, never a contradiction of them.
    const typedRecovery = hints.length > 0 || reportsRetryable(evidence.connector_error);
    const fallbackCode = typedRecovery ? null : signInCode ?? reportedId;
    if (fallbackCode && SIGN_IN_OR_CHALLENGE_CODE.test(fallbackCode)) return { sentence: `${name} asked for a new sign-in.`, action: "Sign in again", known: true, needsPerson: true, newSignInAsked: true };
    if (!typedRecovery && /(?:^|[^a-z])(?:[a-z]+_)*session_(?:expired|inactive|required|failed)(?:$|[^a-z])|(?:session|sign-in) (?:is |was )?(?:no longer|not) active/.test(text)) return { sentence: `${name} asked for a new sign-in.`, action: "Sign in again", known: true, needsPerson: true, newSignInAsked: true };
    if ((!typedRecovery && REJECTED_SIGN_IN.test(text)) || (fallbackCode && REJECTED_SIGN_IN_CODE.test(fallbackCode))) {
      return { sentence: `${name} didn’t accept the sign-in.`, action: "Sign in again", known: true, needsPerson: true, credentialRejected: true };
    }
    // The source refused the sign-in and says a retry may do. The retry stays the step; the person still learns what to check.
    if (hints.length === 0 && reportedId && REJECTED_SIGN_IN_CODE.test(reportedId)) {
      return { sentence: `${name} didn’t accept the sign-in this time. If it happens again, check the sign-in details you saved.`, action: "Try again", known: true, needsPerson: false, refusedButRetryable: true };
    }
    if (!typedRecovery && /\b(auth_blocked|login_blocked|access_denied)\b/.test(text)) return { sentence: `${name} didn’t let DataConnect sign in.`, action: "Sign in again", known: true, needsPerson: true };
    if (!typedRecovery && /\b(interaction_timeout|assistance_timeout|assistance_timed_out|login_timeout)\b/.test(text)) return { sentence: "The sign-in wasn’t finished.", action: "Try again", known: true, needsPerson: true };
    if ((text.match(/[a-z0-9_]+/g) ?? []).some(isSlowedDownReason)) return ordinaryCause({ fact: `${name} asked DataConnect to slow down.` }, { action: null, known: true, needsPerson: false, slowDown: true });
    if (!typedRecovery && /\bstatic_secret_credential_unavailable\b/.test(text)) return { sentence: `DataConnect could not find the saved sign-in details for ${name}.`, action: "Sign in again", known: true, needsPerson: true };
    if (new RegExp(`\\b${PRIVATE_DISPLAY_UNAVAILABLE}\\b`).test(text)) return ordinaryCause(DISPLAY_WORDS, { action: null, known: true, needsPerson: true });
    if (/\b(?:surface_start_failed|headed_browser_unavailable)\b|browsertype\.launch/.test(text)) return ordinaryCause({ fact: "DataConnect could not start its browser." }, { action: null, known: true, needsPerson: false });
    for (const [code, stop] of Object.entries(STOP_CODES)) if (!CONNECTOR_REPORTED_CODES.includes(code) && !TYPED_ONLY_CODES.includes(code) && new RegExp(`\\b${code}\\b`).test(text)) return stopCause(stop === STOPS.stoppedByYou && !viewerIsRunOwner ? STOPS.stopped : stop, name);
    if (/\bingest_http_error\b/.test(text)) return ordinaryCause({ fact: "DataConnect could not save the copies because its storage refused them." }, { action: null, known: true, needsPerson: false });
    if (/\bconnector_protocol_violation\b/.test(text)) return ordinaryCause({ fact: `DataConnect could not use the copy from ${name}.` }, { action: null, known: true, needsPerson: false });
    // Which address failed is not said: it can be the service's, one the person entered, or one the connector needs.
    if (NOT_REACHED.test(text)) return ordinaryCause({ fact: `DataConnect could not reach everything it needed to sync ${name}.`, advice: `Check the internet connection of the computer DataConnect runs on, and any server address you entered for ${name}.` }, { action: "Try again", known: true, needsPerson: false });
    if (/\bconnector_exit_without_done\b/.test(text)) return ordinaryCause({ fact: "The sync stopped before it reported a result." }, { action: null, known: true, needsPerson: false });
    if (/\bstream_collection_failed\b/.test(text)) return ordinaryCause({ fact: `DataConnect could not copy some records from ${name}.` }, { action: "Try again", known: true, needsPerson: false });
    if (!typedRecovery && /\bvenmo_login_incomplete_after_submit\b/.test(text)) return { sentence: "The sign-in wasn’t finished.", action: "Try again", known: true, needsPerson: true };
    if (/\b(?:launch_failed|implementation_changed_before_launch)\b/.test(text)) return ordinaryCause({ fact: "DataConnect could not start this sync." }, { action: null, known: true, needsPerson: false });
    if (/\bcontroller_restarted\b/.test(text)) return ordinaryCause({ fact: "DataConnect restarted before the sync finished." }, { action: null, known: true, needsPerson: false });
    if (/\bqueued_before_upgrade\b/.test(text)) return ordinaryCause({ fact: "DataConnect was updated while this sync was waiting, so it did not run." }, { action: "Try again", known: true, needsPerson: false });
    if (/\brun_timed_out\b/.test(text)) return ordinaryCause({ fact: "DataConnect stopped the sync because it took too long." }, { action: null, known: true, needsPerson: false });
    for (const code of CONNECTOR_REPORTED_CODES) if (new RegExp(`\\b${code}\\b`).test(text)) return { ...stopCause(gaveReason ? STOPS.unrecognised : STOP_CODES[code]!, name), ...(gaveReason ? { unrecognised: true as const } : {}), ...(gaveReason && reasonGiven ? { reasonGiven } : {}) };
    if (reportsRetryable(evidence.connector_error)) return ordinaryCause({ fact: `${name} said trying again may help.` }, { action: "Try again", known: true, needsPerson: false });
    return gaveReason
      ? ordinaryCause({ fact: UNRECOGNISED_REASON_STOP }, { action: "Try again", known: false, needsPerson: false, unrecognised: true, ...(reasonGiven ? { reasonGiven } : {}) })
      : ordinaryCause({ fact: "This sync stopped. DataConnect couldn’t tell why.", currentFact: unknownSyncStop() }, { action: "Try again", known: false, needsPerson: false });
  };
  return fromText();
}

/**
 * The cause as it reads for a source that has never finished a sync. Its sign-in has never worked, so a refusal is
 * wrong details to check, also when the source offers a retry: a retry sends the same details again.
 */
export function refusedDetails(cause: SyncCause): SyncCause {
  return cause.refusedButRetryable ? { ...cause, action: "Sign in again", needsPerson: true, credentialRejected: true } : cause;
}

/** True for the entry a stop with no recognised cause is worded with. A fact about the stop, not about its words. */
export function isUnknownStop(stop: WordedStop): boolean {
  return stop === STOPS.unknown || stop === STOPS.unrecognised;
}

export function copiedRecords(count: number): string {
  return count === 0 ? "Nothing to copy" : `copied ${count.toLocaleString("en-US")} record${count === 1 ? "" : "s"}`;
}

/** The one thing to check after an empty first sync. */
export const EMPTY_FIRST_SYNC_CHECK = "Check that the account has something to copy, then try again.";

/** Exact historical sentences only. This does not make the old text a
 * current diagnosis or change the shared resolver's decisions. */
const LEGACY_HISTORY_WORDS = new Map<string, CauseWords>([
  [PRIVATE_DISPLAY_UNAVAILABLE_SENTENCE, DISPLAY_WORDS],
  [PRIVATE_DISPLAY_UNAVAILABLE_NO_START_SENTENCE, DISPLAY_WORDS],
]);

export function historyCauseWords(cause: SyncCause, evidence: SyncCauseEvidence = {}): CauseWords {
  if (cause.history) return cause.history;
  if (!cause.known) for (const stored of [evidence.reason, evidence.error]) {
    const words = stored == null ? undefined : LEGACY_HISTORY_WORDS.get(stored);
    if (words) return words;
  }
  return { fact: cause.sentence };
}
export function resolveHistorySyncCause(evidence: SyncCauseEvidence, name: string, context: SyncCauseContext = {}): SyncCause {
  const cause = resolveSyncCause(evidence, name, context);
  // A generic unknown stop must not hide an exact old stored display reason.
  const legacy = !cause.known || (cause.stop && isUnknownStop(cause.stop))
    ? [evidence.reason, evidence.error].some(stored => stored != null && LEGACY_HISTORY_WORDS.has(stored)) : false;
  if (legacy) {
    const plain: SyncCause = { ...cause, known: true, sentence: DISPLAY_WORDS.fact };
    delete plain.stop;
    return plain;
  }
  return { ...cause, sentence: historyCauseWords(cause, evidence).fact };
}
