// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { humanizeFieldLabel } from "@pdpp/display";
import { clockLabel, sentenceDayLabel, personDay } from "../../history/day-cut.ts";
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
  /** `reason`: the plain cause DataConnect knows for this kind not copying, or null when it does not know. */
  missing: { name: string; canRetry: boolean; reason?: string | null }[];
  /** One plain-word label (or null) per item DataConnect set aside in this run. */
  setAside?: (string | null)[];
  assistance: CurrentRunAssistance | null; retryHref: string | null;
  updateSignInHref?: string | null;
  /** False when someone else's connection ran: the page then says "This sync was stopped", not "You stopped this". */
  viewerIsRunOwner?: boolean;
}
/** The sync's source and clock are separate; a missing source lookup never borrows a sibling's account. */
export function oneSyncHeading(model: Pick<OneSyncModel, "at" | "currentSource" | "name" | "connector" | "connection">, offset: number, language: string) {
  const source = model.currentSource?.presentation ?? sourcePresentationName({
    id: model.connection ?? "", serviceId: model.connector, service: model.name,
  });
  // The line stands alone under the title, so it starts with a capital like every other line there.
  const time = model.at && Number.isFinite(Date.parse(model.at))
    ? sentenceCase(`${sentenceDayLabel(personDay(model.at, offset), offset, language)} at ${clockLabel(model.at, offset)}`)
    : null;
  return { ...source, time };
}

function sentenceCase(words: string): string {
  return words.charAt(0).toLocaleUpperCase() + words.slice(1);
}

/** Who started the sync, as the start of its one sentence; null when the run does not say. */
function startedBy(trigger: string | null, viewerIsRunOwner: boolean): string | null {
  if (trigger === "manual") return viewerIsRunOwner ? "You started this sync" : "This sync was started by hand";
  if (trigger === "scheduled") return "DataConnect started this sync on schedule";
  if (trigger === "retry") return "DataConnect started this sync again after a failure";
  return null;
}

export interface OneSyncSentenceFacts {
  outcome: OneSyncModel["outcome"];
  trigger: string | null;
  viewerIsRunOwner: boolean;
  /** How long it ran, in words, when both ends are known. */
  took: string | null;
  finishedWithGaps: boolean;
  /** The cause as `resolveSyncCause` read it. */
  cause: { sentence: string; known: boolean; stoppedByYou?: true; stopHead: string | null };
  /** The words for a sync that waits for the person, when the source has them. */
  waiting: string | null;
  /** "3 minutes ago", for a sync still running. */
  startedAgo: string | null;
  /** The words for a stop the table has none of its own for: this sync was stopped. */
  genericStop: string;
}

/** The one sentence for a sync that never started; the sync's page and the day's rows both say it. */
export const COULD_NOT_START_SYNC = "DataConnect could not start this sync.";

/**
 * The one sentence under the page's title: who started the sync and how it ended, in the same order for every end
 * state. Said once: the cause rides in this sentence, never in a second line under it.
 */
export function oneSyncSentence(f: OneSyncSentenceFacts): string {
  const starter = startedBy(f.trigger, f.viewerIsRunOwner);
  // With a starter the ending speaks of "it"; without one, of "this sync".
  const it = starter ? "It" : "This sync";
  const then = (ending: string) => (starter ? `${starter}. ${ending}` : ending);
  switch (f.outcome) {
    case "finished":
      return then(`${it} finished${f.finishedWithGaps ? " with gaps" : ""}.${f.took ? ` It took ${f.took}.` : ""}`);
    case "syncing":
      return `Syncing now.${f.startedAgo ? ` Started ${f.startedAgo}.` : ""}`;
    case "needs_you":
      return then(f.waiting ?? `${it} needs you to finish signing in.`);
    case "could_not_start":
      return COULD_NOT_START_SYNC;
    case "interrupted":
      return then(CUT_OFF_BY_CLOSE);
    case "stopped": {
      if (f.cause.stoppedByYou) {
        return starter === "You started this sync" ? "You started this sync and stopped it before it finished." : then("You stopped it before it finished.");
      }
      const head = f.cause.stopHead && f.cause.stopHead !== f.genericStop ? f.cause.stopHead : null;
      return then(head ?? `${it} was stopped before it finished.`);
    }
    default:
      return then(f.cause.known ? `${it} could not finish: ${f.cause.sentence}` : `${it} could not finish. DataConnect doesn’t know why.`);
  }
}

/**
 * Why one kind did not copy: the cause the run recorded for it, said as recorded. Only a kind with no recorded cause on
 * a sync the person stopped is put down to the stop; any other kind with none says DataConnect does not know why.
 */
export function missingRowReason(outcome: OneSyncModel["outcome"], reason: string | null | undefined): string {
  return reason ?? (outcome === "stopped" ? "Not copied because the sync was stopped." : "DataConnect doesn’t know why.");
}

/** The same for records no kind is named for. */
export function missingRecordsSentence(outcome: OneSyncModel["outcome"], reason: string | null | undefined): string {
  if (reason) return `Some records were not copied. ${reason}`;
  return outcome === "stopped" ? "The rest was not copied because the sync was stopped." : "Some records were not copied. DataConnect doesn’t know why.";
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

/**
 * What the source says now, beyond what the sync's own sentence already says. `said` is the typed cause that sentence
 * carries (a failed run's cause, a stop's head, the cut-off sentence), never a guess from the composed text. When this
 * run is the source's newest, its present line opens with that same cause and goes on to say what happens next, so only
 * the part after the cause is new. For an older run the present line is another fact; it is dropped only when it is the
 * same sentence. Null when there is nothing to add.
 */
export function currentStateBeyond(
  outcome: OneSyncModel["outcome"],
  said: string | null,
  currentState: string,
  sameRun: boolean,
): string | null {
  const line = currentState.replace(/^Now: /, "").trim();
  if (!line) return null;
  if ((outcome === "syncing" || outcome === "finished") && SAYS_SYNCING_OR_SYNCED.test(line)) return null;
  const saidAbove = outcome === "failed" || outcome === "stopped" || outcome === "interrupted" ? said : null;
  if (!saidAbove) return line;
  if (line === saidAbove) return null;
  if (sameRun && line.startsWith(saidAbove)) {
    const rest = line.slice(saidAbove.length).trim();
    return rest || null;
  }
  return line;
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

/**
 * The saved-record count as its own fact beside the sync's sentence. A failed sync keeps the count it saved before it
 * stopped; with none saved it says nothing, since "nothing to copy" would be a claim about the source.
 */
export function runCountFact(outcome: OneSyncModel["outcome"], total: number | null): string | null {
  if (total === null) return null;
  if (outcome === "finished" || outcome === "stopped" || outcome === "interrupted") return runCountSentence(outcome, total);
  return total > 0 ? runCountSentence(outcome, total) : null;
}
