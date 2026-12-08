// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
/** needsPerson: the owner must act (sign in, finish a check); a retry cannot happen by itself. Separate from the button label, which depends on the kind of source. */
/** The one label for running a sync again after a failure, on every page that offers it. */
export const RETRY_AFTER_FAILURE_LABEL = "Try again";

const REJECTED_SIGN_IN = /\b(auth_failed|invalid_credentials|authentication_failed|login_failed|credential_rejected|credential_invalid|credentials_invalid|stored_credential_rejected)\b/;
const REPORTED_SIGN_IN = /^(?:[a-z0-9]+_)*(?:auth_failed|invalid_credentials|authentication_failed|login_failed|credential_rejected|credential_invalid|credentials_invalid|stored_credential_rejected)$/;
const REPORTED_CHALLENGE = /^(?:[a-z0-9]+_)*source_auth_or_challenge$/;
export const UNRECOGNISED_REASON_STOP = "The last sync stopped. DataConnect doesn’t recognise the reason this data source gave.";

export interface SyncCauseEvidence { reason?: string | null; error?: string | null; connector_error?: unknown }
export interface SyncCause { /** A sync that stopped with its own worded entry: its words depend on who started it and what was copied, see stopSentence. */ stop?: WordedStop; /** A source supplied evidence which has no authored explanation. */ unrecognised?: true; sentence: string; action: "Sign in again" | "Try again" | null; known: boolean; needsPerson: boolean; /** The service itself did not answer (retryable). Not a fault in DataConnect's program. */ unavailable?: boolean; /** The service refused the saved credential. */ credentialRejected?: boolean; /** The service asked DataConnect to slow down: waiting is the remedy, not another try now. */ slowDown?: boolean }
/** Said after a failure when the next scheduled check will run the sync again. One wording for every page. */
export const TRY_AGAIN_AT_NEXT_CHECK = "DataConnect will try again at the next check.";
/** Said when a failed or paused sync retries by itself; `coming` is an optional " in 20 minutes". One wording for the backed-off row and the busy-sync words. */
export function tryAgainOnItsOwn(coming = ""): string {
  return `DataConnect will try again on its own${coming}.`;
}

/** What the words of a stopped sync depend on. */
export interface StopFacts {
  /** The source is a file export (source kind "manual"): its words never promise a retry or a sync again. */
  fileExport?: boolean;
  /** Records the server saved before the sync stopped, when known. */
  copied: number | null;
  /** A scheduled check will run again by itself. A sync the person started does not. */
  retryByItself: boolean;
}

/**
 * One worded entry for a sync that stopped. The parts are shared and never rewritten per code:
 * KEPT is "Copied at least N records." (nothing when N is 0), RETRY is "DataConnect will try again on its own."
 * and is said only while a schedule is armed. Without it the button says "Sync again".
 */
export interface WordedStop {
  /** The first sentence. */
  head: (name: string, retryByItself: boolean) => string;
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
}

/** KEPT: what was copied before the sync stopped. */
export function keptSentence(copied: number | null): string | null {
  return recordCount(copied) !== null && copied !== null && copied > 0 ? `Copied at least ${copied.toLocaleString("en-US")} record${copied === 1 ? "" : "s"}.` : null;
}

/** The sentence for a stopped sync: head, then KEPT, then RETRY. */
export function stopSentence(stop: WordedStop, name: string, { copied, retryByItself, fileExport }: StopFacts): string {
  if (fileExport && stop.exportHead) return stop.exportHead;
  return [stop.head(name, retryByItself), stop.detail?.(name) ?? null, stop.kept ? keptSentence(copied) : null, stop.retry && retryByItself ? tryAgainOnItsOwn() : null].filter((part) => part !== null).join(" ");
}

/** The button after a stop, when it is offered: "Sync again to copy the rest." once something was kept. */
export function syncAgainLabel(copied: number | null): string {
  return copied !== null && copied > 0 ? "Sync again to copy the rest." : "Sync again";
}

/** Whether the page offers the button: not while the schedule is about to try again on its own. */
export function offersSyncAgain(stop: WordedStop, retryByItself: boolean): boolean {
  return stop.button && !(stop.retry && retryByItself);
}

/** The words for a stopped sync when its cause is not recorded in a form the table knows. */
export const STOPPED_SYNC = "This sync was stopped.";

const STOPS = {
  busy: { head: (_name, retryByItself) => `This sync ${retryByItself ? "paused" : "stopped"} because DataConnect was busy saving other data.`, list: (retryByItself) => `${retryByItself ? "Paused" : "Stopped"}: DataConnect was busy.`, label: (retryByItself) => retryByItself ? "Paused" : "Stopped", kept: true, retry: true, button: true, failure: true },
  closed: { head: () => "DataConnect closed while this sync was running.", exportHead: "DataConnect closed while this export was being copied. What it copied is kept.", list: () => "Interrupted: DataConnect closed.", label: () => "Interrupted", kept: true, retry: true, button: true, failure: false },
  saveFault: { head: (name) => `This sync stopped because of a fault in DataConnect, not in ${name}.`, list: () => "Stopped: a fault in DataConnect.", label: () => "Stopped", kept: true, retry: true, button: true, failure: true },
  /** The same fault with nothing promised: the scheduler does not retry it by itself. */
  faultNoRetry: { head: (name) => `This sync stopped because of a fault in DataConnect, not in ${name}.`, list: () => "Stopped: a fault in DataConnect.", label: () => "Stopped", kept: true, retry: false, button: true, failure: true },
  startFault: { head: (name) => `This sync could not start because of a fault in DataConnect, not in ${name}.`, list: () => "Did not start: a fault in DataConnect.", label: () => "Did not start", kept: false, retry: true, button: true, failure: true },
  /** A stop without evidence is distinct from a reason we cannot explain. */
  unknown: { head: (name) => unknownSyncStop(name), list: () => unknownSyncStop(""), kept: false, retry: true, button: true, failure: true },
  connectorReported: {
    head: () => UNRECOGNISED_REASON_STOP,
    connectorTerminal: true,
    list: () => UNRECOGNISED_REASON_STOP,
    kept: false,
    retry: false,
    button: true,
    failure: true,
  },
  restartedWhileWaiting: {
    head: () => "DataConnect restarted while this sync was waiting for you. Start it again.",
    list: () => "Interrupted: DataConnect restarted.",
    label: () => "Interrupted",
    kept: false,
    retry: false,
    button: true,
    failure: false,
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

/** Failure codes with their own entry. The two the connector reports itself are matched last: its own error may name a cause the table words better. */
const CONNECTOR_REPORTED_CODES = ["connector_reported_failed", "connector_reported_cancelled"];
/**
 * Codes a source's own message can also contain ("authentication_error" in an upstream API's reply, a stale "session_expired"
 * beside a Stop). They are DataConnect's only when the runtime recorded them as the typed `evidence.reason`, and then they
 * win over any text; they are never matched in a connector's message, code or cause text.
 */
const TYPED_ONLY_CODES = ["authentication_error", "permission_error", "owner_cancelled", "owner_cancel_forced", "system_cancelled", "interaction_handler_invalid_response", "runtime_error", "controller_terminated_while_awaiting_owner_interaction"];
const STOP_CODES: Record<string, WordedStop> = {
  ingest_endpoint_saturated: STOPS.busy,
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

/**
 * Whether a run's row may say "DataConnect will try again on its own": the source has a schedule armed, this run is
 * the source's newest, and the schedule started it. An older run never promises a retry because a schedule is armed today.
 */
export function retryPendingForRun(
  source: { retryArmed?: boolean; lastRunId?: string | null } | undefined,
  runId: string | null | undefined,
  trigger: string | null | undefined
): boolean {
  return source?.retryArmed === true && Boolean(runId) && source.lastRunId === runId && startedBySchedule(trigger);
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

function parsedConnectorError(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

function sourceGaveReason(value: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.some((item) => sourceGaveReason(item, depth + 1));
  const report = recordOf(value);
  return ["code", "message", "reason", "cause", "cause_chain"].some((field) => sourceGaveReason(report?.[field], depth + 1));
}

function reportedIdentifier(report: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const value = typeof report?.code === "string" && report.code.trim() ? report.code : report?.message;
  if (typeof value !== "string") return undefined;
  const identifier = value.trim();
  return /^[a-z0-9_]{1,80}$/.test(identifier) ? identifier : undefined;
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
  const connectorError = parsedConnectorError(evidence.connector_error);
  const report = recordOf(connectorError);
  const hint = typeof report?.recovery_hint === "string" ? report.recovery_hint : recordOf(report?.recovery_hint)?.action;
  if (hint === "refresh_credentials") return { sentence: `${name} asked for a new sign-in.`, action: "Sign in again", known: true, needsPerson: true };
  if (hint === "manual_action_required") return { sentence: `${name} is waiting for you to finish a step.`, action: "Try again", known: true, needsPerson: true };
  const shouldInferSignIn = report?.retryable !== true && !(typeof hint === "string" && hint !== "" && hint !== "unknown");
  const reportedId = shouldInferSignIn ? reportedIdentifier(report) : undefined;
  if (reportedId && REPORTED_CHALLENGE.test(reportedId)) return { sentence: `${name} asked for a new sign-in.`, action: "Sign in again", known: true, needsPerson: true };
  if (shouldInferSignIn && /(?:^|[^a-z])(?:[a-z]+_)*session_(?:expired|inactive|required|failed)(?:$|[^a-z])|(?:session|sign-in) (?:is |was )?(?:no longer|not) active/.test(text)) return { sentence: `${name} asked for a new sign-in.`, action: "Sign in again", known: true, needsPerson: true };
  if (shouldInferSignIn && (REJECTED_SIGN_IN.test(text) || (reportedId !== undefined && REPORTED_SIGN_IN.test(reportedId)))) {
    return { sentence: `${name} didn't accept the sign-in.`, action: "Sign in again", known: true, needsPerson: true, credentialRejected: true };
  }
  if (shouldInferSignIn && /\b(auth_blocked|login_blocked|access_denied)\b/.test(text)) return { sentence: `${name} didn't let DataConnect sign in.`, action: "Sign in again", known: true, needsPerson: true };
  if (shouldInferSignIn && /\b(interaction_timeout|assistance_timeout|assistance_timed_out|login_timeout)\b/.test(text)) return { sentence: "The sign-in wasn't finished.", action: "Try again", known: true, needsPerson: true };
  if (/\bupstream_unavailable\b/.test(text)) return { sentence: `${name} was not available.`, action: "Try again", known: true, needsPerson: false, unavailable: true };
  if (/\b(?:rate_limited|upstream_pressure)\b/.test(text)) return { sentence: `${name} asked DataConnect to slow down.`, action: null, known: true, needsPerson: false, slowDown: true };
  if (shouldInferSignIn && /\bstatic_secret_credential_unavailable\b/.test(text)) return { sentence: `DataConnect could not find the saved sign-in details for ${name}.`, action: "Sign in again", known: true, needsPerson: true };
  if (/\b(?:surface_start_failed|headed_browser_unavailable)\b|browsertype\.launch/.test(text)) return { sentence: "DataConnect could not start its browser.", action: null, known: true, needsPerson: false };
  for (const [code, stop] of Object.entries(STOP_CODES)) if (!CONNECTOR_REPORTED_CODES.includes(code) && !TYPED_ONLY_CODES.includes(code) && new RegExp(`\\b${code}\\b`).test(text)) return stopCause(stop === STOPS.stoppedByYou && !viewerIsRunOwner ? STOPS.stopped : stop, name);
  if (/\bingest_http_error\b/.test(text)) return { sentence: "DataConnect could not save the copies because its storage refused them.", action: null, known: true, needsPerson: false };
  if (/\bconnector_protocol_violation\b/.test(text)) return { sentence: `DataConnect could not use the copy from ${name}.`, action: null, known: true, needsPerson: false };
  if (/\b(?:econnrefused|econnreset|enotfound|eai_again|etimedout)\b/.test(text)) return { sentence: `DataConnect could not reach everything it needed to sync ${name}.`, action: null, known: true, needsPerson: false };
  if (/\bconnector_exit_without_done\b/.test(text)) return { sentence: "The sync stopped before it reported a result.", action: null, known: true, needsPerson: false };
  if (/\bstream_collection_failed\b/.test(text)) return { sentence: `DataConnect could not copy some records from ${name}.`, action: "Try again", known: true, needsPerson: false };
  if (shouldInferSignIn && /\bvenmo_login_incomplete_after_submit\b/.test(text)) return { sentence: "The sign-in wasn't finished.", action: "Try again", known: true, needsPerson: true };
  if (/\blaunch_failed\b/.test(text)) return { sentence: "DataConnect could not start this sync.", action: null, known: true, needsPerson: false };
  if (/\bcontroller_restarted\b/.test(text)) return { sentence: "DataConnect restarted before the sync finished.", action: null, known: true, needsPerson: false };
  if (/\bqueued_before_upgrade\b/.test(text)) return { sentence: "DataConnect was updated while this sync was waiting, so it did not run.", action: "Try again", known: true, needsPerson: false };
  if (/\brun_timed_out\b/.test(text)) return { sentence: "DataConnect stopped the sync because it took too long.", action: null, known: true, needsPerson: false };
  if (sourceGaveReason(connectorError)) {
    if (CONNECTOR_REPORTED_CODES.includes(typedReason)) {
      return { ...stopCause(STOPS.connectorReported, name), unrecognised: true };
    }
    return { sentence: UNRECOGNISED_REASON_STOP, action: "Try again", known: false, needsPerson: false, unrecognised: true };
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
