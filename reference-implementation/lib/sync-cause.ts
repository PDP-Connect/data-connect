// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
/** needsPerson: the owner must act (sign in, finish a check); a retry cannot happen by itself. Separate from the button label, which depends on the kind of source. */
/** The one label for running a sync again after a failure, on every page that offers it. */
export const RETRY_AFTER_FAILURE_LABEL = "Try again";

const REJECTED_SIGN_IN = /\b(auth_failed|invalid_credentials|authentication_failed|login_failed|credential_rejected|credential_invalid|credentials_invalid|stored_credential_rejected)\b/;

export interface SyncCauseEvidence { reason?: string | null; error?: string | null; connector_error?: unknown }
export interface SyncCause { /** The sync stopped because the server was busy saving other data. Its words depend on who started it and what was copied: see busySyncSentence. */ busy?: true; sentence: string; action: "Sign in again" | "Try again" | null; known: boolean; needsPerson: boolean; /** The service itself did not answer (retryable). Not a fault in DataConnect's program. */ unavailable?: boolean; /** The service refused the saved credential. */ credentialRejected?: boolean; /** The service asked DataConnect to slow down: waiting is the remedy, not another try now. */ slowDown?: boolean }
/** Said after a failure when the next scheduled check will run the sync again. One wording for every page. */
export const TRY_AGAIN_AT_NEXT_CHECK = "DataConnect will try again at the next check.";
/** Said when a failed or paused sync retries by itself; `coming` is an optional " in 20 minutes". One wording for the backed-off row and the busy-sync words. */
export function tryAgainOnItsOwn(coming = ""): string {
  return `DataConnect will try again on its own${coming}.`;
}

export interface BusySyncFacts {
  /** Records the server saved before the sync stopped, when known. */
  copied: number | null;
  /** A scheduled check will run again by itself. A sync the person started does not. */
  retryByItself: boolean;
}

/** A sync that stopped because DataConnect was busy saving other data. It names no update, no other person and no other person's source. */
export function busySyncSentence({ copied, retryByItself }: BusySyncFacts): string {
  const head = `This sync ${retryByItself ? "paused" : "stopped"} because DataConnect was busy saving other data.`;
  const saved = copied !== null && copied > 0 ? `Copied at least ${copied.toLocaleString("en-US")} record${copied === 1 ? "" : "s"}.` : null;
  return [head, saved, retryByItself ? tryAgainOnItsOwn() : null].filter((part) => part !== null).join(" ");
}

/** The button after a busy sync the person started. */
export function busySyncAgainLabel(copied: number | null): string {
  return copied !== null && copied > 0 ? "Sync again to copy the rest." : "Sync again";
}

/** The one-line form for a list of syncs. */
export function busySyncListLine(retryByItself: boolean): string {
  return `${retryByItself ? "Paused" : "Stopped"}: DataConnect was busy.`;
}

/** A sync the person pressed. Every other trigger, and an unknown one, is the schedule's. */
export function startedByPerson(trigger: string | null | undefined): boolean {
  return trigger === "manual";
}

export function unknownSyncStop(_name: string): string {
  return "The last sync stopped and DataConnect doesn’t know why. Your records are kept.";
}

/** Stored evidence only. Raw text selects an authored sentence; it is never displayed. */
export function resolveSyncCause(evidence: SyncCauseEvidence, name: string): SyncCause {
  const values: string[] = [evidence.reason ?? "", evidence.error ?? ""];
  function visit(value: unknown, depth: number) {
    if (depth > 4 || !value) return;
    if (typeof value === "string") { values.push(value); try { visit(JSON.parse(value), depth+1); } catch { /* plain server message */ } }
    else if (Array.isArray(value)) for (const item of value) visit(item,depth+1);
    else if (typeof value === "object") for (const key of ["code","reason","message","cause","cause_chain"]) visit((value as Record<string,unknown>)[key],depth+1);
  }
  visit(evidence.connector_error,0);
  const text = values.join("\n").toLowerCase();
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
  if (/\bingest_endpoint_saturated\b/.test(text)) return { busy: true, sentence: busySyncSentence({ copied: null, retryByItself: false }), action: null, known: true, needsPerson: false };
  if (/\bingest_http_error\b/.test(text)) return { sentence: "DataConnect could not save the copies because its storage refused them.", action: null, known: true, needsPerson: false };
  if (/\bconnector_protocol_violation\b/.test(text)) return { sentence: `DataConnect could not use the copy from ${name}.`, action: null, known: true, needsPerson: false };
  if (/\b(?:econnrefused|econnreset|enotfound|eai_again|etimedout)\b/.test(text)) return { sentence: `DataConnect could not reach everything it needed to sync ${name}.`, action: null, known: true, needsPerson: false };
  if (/\bconnector_exit_without_done\b/.test(text)) return { sentence: "The sync stopped before it reported a result.", action: null, known: true, needsPerson: false };
  if (/\bstream_collection_failed\b/.test(text)) return { sentence: `DataConnect could not copy some records from ${name}.`, action: "Try again", known: true, needsPerson: false };
  if (/\bvenmo_login_incomplete_after_submit\b/.test(text)) return { sentence: "The sign-in wasn't finished.", action: "Try again", known: true, needsPerson: true };
  if (/\blaunch_failed\b/.test(text)) return { sentence: "DataConnect could not start this sync.", action: null, known: true, needsPerson: false };
  if (/\bcontroller_restarted\b/.test(text)) return { sentence: "DataConnect restarted before the sync finished.", action: null, known: true, needsPerson: false };
  if (/\bqueued_before_upgrade\b/.test(text)) return { sentence: "DataConnect was updated while this sync was waiting, so it did not run.", action: "Try again", known: true, needsPerson: false };
  if (/\brun_timed_out\b/.test(text)) return { sentence: "DataConnect stopped the sync because it took too long.", action: null, known: true, needsPerson: false };
  return { sentence: unknownSyncStop(name), action: "Try again", known: false, needsPerson: false };
}

export function copiedRecords(count: number): string {
  return count === 0 ? "Nothing to copy" : `copied ${count.toLocaleString("en-US")} record${count === 1 ? "" : "s"}`;
}

/** The one thing to check after an empty first sync. */
export const EMPTY_FIRST_SYNC_CHECK = "Check that the account has something to copy, then try again.";
