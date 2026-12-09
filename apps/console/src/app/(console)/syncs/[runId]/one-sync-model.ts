// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { humanizeFieldLabel } from "@pdpp/display";
import { clockLabel, dayAtTime, sentenceDayLabel, personDay, type PersonZone } from "../../history/day-cut.ts";
import { sourcePresentationName } from "../../lib/connection-display-name.ts";
import type { SyncEntry } from "../../lib/ref-client.ts";
import { historyKindName, type HistorySource } from "../../history/source-names.ts";
import type { CurrentRunAssistance } from "../../lib/run-assistance.ts";
import { CUT_OFF_BY_CLOSE } from "../../lib/source-status-words.ts";
import { copiedRecords } from "../../lib/sync-cause.ts";
import { recordCountLabel } from "../../lib/record-count-label.ts";
export interface OneSyncModel {
  id: string; name: string; connector: string; connection: string | null;
  at: string | null; started: string | null; completed: string | null;
  outcome: SyncEntry["outcome"] | "needs_you";
  currentSource?: import("../../history/source-names.ts").HistorySource;
  evidence?: import("../../lib/sync-cause.ts").SyncCauseEvidence;
  kindNames?: Record<string,string>;
  cause: string | null; rawError: string | null; trigger: string | null;
  total: number | null; kinds: { kind: string; count: number }[] | null;
  missing: { name: string; canRetry: boolean }[];
  /** One plain-word label (or null) per item DataConnect set aside in this run. */
  setAside?: (string | null)[];
  assistance: CurrentRunAssistance | null; retryHref: string | null;
  updateSignInHref?: string | null;
  /** False when someone else's connection ran: the page then says "This sync was stopped", not "You stopped this". */
  viewerIsRunOwner?: boolean;
}
/** The sync's source and clock are separate; a missing source lookup never borrows a sibling's account. */
export function oneSyncHeading(model: Pick<OneSyncModel, "at" | "currentSource" | "name" | "connector" | "connection">, zone: PersonZone, language: string, now = Date.now()) {
  const source = model.currentSource?.presentation ?? sourcePresentationName({
    id: model.connection ?? "", serviceId: model.connector, service: model.name,
  });
  const time = model.at && Number.isFinite(Date.parse(model.at))
    ? dayAtTime(sentenceDayLabel(personDay(model.at, zone), zone, language, now), clockLabel(model.at, zone))
    : null;
  return { ...source, time };
}

export function durationWords(started: string | null, completed: string | null): string | null {
  if (!(started && completed)) { return null; }
  const minutes = Math.max(0,Math.round((Date.parse(completed)-Date.parse(started))/60_000));
  if (minutes < 1) { return "a few seconds"; }
  if (minutes < 60) { return `${minutes} minute${minutes === 1 ? "" : "s"}`; }
  const hours = Math.floor(minutes/60); const rest = minutes%60;
  return `${hours} hour${hours === 1 ? "" : "s"}${rest ? ` ${rest} minute${rest === 1 ? "" : "s"}` : ""}`;
}
export function recordKindName(kind: string): string { return humanizeFieldLabel(kind); }
export function oneSyncPractice(state: string, now = Date.now()): OneSyncModel {
  const outcomes: Record<string,OneSyncModel["outcome"]> = { "could-not-start": "could_not_start", stopped: "stopped", interrupted: "interrupted", syncing: "syncing", "needs-you": "needs_you", "auth-failed": "failed", blocked: "failed", unfinished: "failed", failed: "failed", "expired-sign-in":"failed", "connector-reason":"failed" };
  return { id: "practice-sync", name: "Northwind", connector: "northwind", connection: "practice-source-4", at: new Date(now-60_000).toISOString(), started: new Date(now-180_000).toISOString(), completed: ["syncing","needs-you"].includes(state) ? null : new Date(now-60_000).toISOString(), outcome: outcomes[state] ?? "finished", evidence:state==="expired-sign-in"?{reason:"connector_reported_failed",connector_error:{code:"session_expired"}}:state==="connector-reason"?{reason:"connector_reported_failed",connector_error:{code:"connector_timeout",message:"The service did not return a result."}}:undefined, cause: state === "auth-failed" ? "auth_failed" : state === "blocked" ? "auth_blocked" : state === "unfinished" ? "assistance_timed_out" : null, rawError: null, trigger: "scheduled", total: ["nothing","could-not-start"].includes(state) ? 0 : state==="recopied"?58_000:14, kinds: ["finished","missing","nothing"].includes(state) ? state === "nothing" ? [] : [{kind: "messages",count: 14}] : null, missing: state === "missing" ? [{ name: "Attachments", canRetry: true }] : [], assistance: null, retryHref: "/data-sources/practice-source-4" };
}

/** One name per kind of record, the same one the data source's own page uses. */
export function oneSyncKindNames(sources: HistorySource[], connection: string | null, kinds: string[]): Record<string,string> {
  return Object.fromEntries(kinds.map(kind=>[kind,historyKindName(sources,connection,kind)]));
}

/** The whole source's stored total while syncing, not progress in this run. */
export function storedSourceCountSentence(model: OneSyncModel): string | null {
  const total = model.currentSource?.storedTotal;
  return model.outcome === "syncing" && total != null ? `${recordCountLabel(total)} in ${model.name}.` : null;
}

const SAYS_SYNCING_OR_SYNCED = /^(?:Now: )?(?:Syncing|Synced)\b/;

/** A run says what happened once, in its headline: a failure its cause, a cut-off run the cut-off sentence. The source's current line is shown only when it says something else. */
export function currentStateAddsToFailure(outcome: OneSyncModel["outcome"], causeSentence: string, currentState: string): boolean {
  if ((outcome === "syncing" || outcome === "finished") && SAYS_SYNCING_OR_SYNCED.test(currentState)) return false;
  const saidAbove = outcome === "failed" ? causeSentence : outcome === "interrupted" ? CUT_OFF_BY_CLOSE : null;
  return !(saidAbove && currentState.includes(saidAbove));
}

/** What a run copied, as a clause. A cut-off run's count is only what was reported before the cut, so it is a floor. */
export function runCountPhrase(outcome: OneSyncModel["outcome"], count: number): string {
  if (outcome !== "interrupted" || count === 0) return copiedRecords(count);
  return `copied at least ${count.toLocaleString("en-US")} record${count === 1 ? "" : "s"}`;
}
/** Null when there is nothing true to say: a cut-off run that reported no count did not find "nothing to copy". */
export function runCountSentence(outcome: OneSyncModel["outcome"], count: number): string | null {
  if (count === 0) return outcome === "interrupted" ? null : "Nothing to copy.";
  return `${runCountPhrase(outcome, count).replace(/^c/, "C")}.`;
}
