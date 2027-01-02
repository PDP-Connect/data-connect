// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { countWords } from "@pdpp/display/plain-words";
import { needsYouOf } from "@pdpp/display/standing-words";
import { humanizeFieldLabel } from "@pdpp/display";
import { dayAtTime, sentenceDayLabel, personDay, personTime, type PersonZone } from "../../history/day-cut.ts";
import { sourcePresentationName } from "../../lib/connection-display-name.ts";
import type { SyncEntry } from "../../lib/ref-client.ts";
import { historyKindName, type HistorySource } from "../../history/source-names.ts";
import type { CurrentRunAssistance } from "../../lib/run-assistance.ts";
import { classifySourceGap, CUT_OFF_BY_CLOSE, SYNCING_NOW, WAITING_FOR_SAVE, type SourceGapClass, UNKNOWN_CAUSE } from "../../lib/source-status-words.ts";
import { normalizeKnownGaps, SET_ASIDE_GAP_REASON } from "../../lib/run-gaps.ts";
import type { RunProgress } from "../../lib/run-progress.ts";
import { isUnknownStop, historyCauseWords } from "../../lib/sync-cause.ts";
import { isOwnerRecordKind } from "../../lib/source-record-label.ts";
export interface OneSyncModel {
  id: string; name: string; connector: string; connection: string | null;
  at: string | null; started: string | null; completed: string | null;
  outcome: SyncEntry["outcome"] | "needs_you";
  currentSource?: import("../../history/source-names.ts").HistorySource;
  evidence?: import("../../lib/sync-cause.ts").SyncCauseEvidence;
  kindNames?: Record<string,string>;
  cause: string | null; rawError: string | null; trigger: string | null;
  total: number | null; kinds: { kind: string; count: number }[] | null;
  /** The server's whole-run rejection total. Unknown on old runs and in practice. */
  permanentlyRejected?: number | null;
  /** `reason`: the plain cause DataConnect knows for this kind not copying, or null when it does not know. */
  missing: { name: string; canRetry: boolean; stream?: string | null; reason?: string | null }[];
  /** Raw own-run evidence plus a confirmed retry schedule on the same exact latest run. */
  knownGaps?: unknown;
  retryArmed?: boolean;
  /** One plain-word label (or null) per item DataConnect set aside in this run. */
  setAside?: (string | null)[];
  /** How far a running sync is, when its connector reports numbers. */
  progress?: RunProgress | null;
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
  // The line stands alone under the title, so it starts with a capital like every other line there.
  const time = model.at && Number.isFinite(Date.parse(model.at))
    ? sentenceCase(dayAtTime(sentenceDayLabel(personDay(model.at, zone), zone, language, now), personTime(model.at, zone, language)))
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

/**
 * Who asked for a sync that never started, in words that do not call it started; null when the run does not say. `but`
 * is the same fact with the failure joined to it, for when no cause sentence says that DataConnect could not start it.
 */
function askedBy(trigger: string | null, viewerIsRunOwner: boolean): { alone: string; but: string } | null {
  if (trigger === "manual") {
    return viewerIsRunOwner
      ? { alone: "You asked for this sync.", but: "You asked for this sync, but DataConnect could not start it." }
      : { alone: "This sync was asked for by hand.", but: "This sync was asked for by hand, but DataConnect could not start it." };
  }
  if (trigger === "scheduled") return { alone: "DataConnect scheduled this sync.", but: "This sync was scheduled, but DataConnect could not start it." };
  if (trigger === "retry") return { alone: "DataConnect tried this sync again after a failure.", but: "DataConnect tried this sync again after a failure, but could not start it." };
  return null;
}

export interface OneSyncSentenceFacts {
  outcome: OneSyncModel["outcome"];
  trigger: string | null;
  viewerIsRunOwner: boolean;
  /** How long it ran, in words, when both ends are known. */
  took: string | null;
  finishedWithGaps: boolean;
  copiedCount?: number | null;
  /** What a finished sync says in place of "finished" when the server rejected records, or null. */
  rejectionWarning?: string | null;
  /** The cause as `resolveSyncCause` read it. */
  cause: { sentence: string; known: boolean; stoppedByYou?: true; stopHead: string | null };
  /** The words for a sync that waits for the person, when the source has them. */
  waiting: string | null;
  /** "3 minutes ago", for a sync still running. */
  startedAgo: string | null;
  /** The shared running sentence with this page's clock, and whether this same run is saving. */
  running?: { sentence: string; waitingForSave: boolean };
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
      if (f.rejectionWarning) return `${starter ? `${starter} and it finished` : `${it} finished`}. ${f.rejectionWarning}`;
      return then(f.finishedWithGaps ? `${it} finished. ${f.copiedCount === 0 ? "Nothing was copied." : "Some records weren’t copied."}` : `${it} finished.${f.took ? ` It took ${f.took}.` : ""}`);
    case "syncing":
      if (f.running?.waitingForSave) return WAITING_FOR_SAVE;
      // Keep the newer attribution when known without repeating the elapsed time or changing the status words.
      if (starter) return `${starter}${f.startedAgo ? ` ${f.startedAgo}` : ""}. ${SYNCING_NOW}`;
      return f.running?.sentence ?? `${SYNCING_NOW}${f.startedAgo ? ` Started ${f.startedAgo}.` : ""}`;
    case "needs_you":
      return then(f.waiting ?? `${needsYouOf(it)} to finish signing in.`);
    case "could_not_start": {
      // "Could not start" is said once: by the cause when its own ruled sentence says it, otherwise by the starter's sentence.
      const asked = askedBy(f.trigger, f.viewerIsRunOwner);
      const causeSaysIt = f.cause.known && /could not start/.test(f.cause.sentence);
      if (causeSaysIt) return asked ? `${asked.alone} ${f.cause.sentence}` : f.cause.sentence;
      return `${asked ? asked.but : COULD_NOT_START_SYNC} ${f.cause.known ? f.cause.sentence : UNKNOWN_CAUSE}`;
    }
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
      return then(f.cause.known ? `${it} could not finish: ${f.cause.sentence}` : `${it} could not finish. ${UNKNOWN_CAUSE}`);
  }
}

/**
 * Why one kind did not copy: the cause the run recorded for it, said as recorded. A kind with no recorded cause says
 * DataConnect does not know why, on a stopped sync too: the saved history drops per-kind causes, and a kind may have
 * been rate-limited or skipped before the person stopped the run.
 */
export function missingRowReason(reason: string | null | undefined): string {
  return reason ?? UNKNOWN_CAUSE;
}

/**
 * What a "Not copied this time" row says under its name: what was set aside, else the cause recorded for this kind,
 * unless the sync's own sentence (`said`) already gave it. A kind with no recorded cause says DataConnect does not know
 * why, except on a failed sync: its sentence above is the one place the run's cause is said. On a stopped sync a named
 * kind keeps the cause recorded for it before the stop; only the aggregate "records" row (no kind) carries no second
 * reason, because the sentence above already says what happened to the run as a whole.
 */
export function notCopiedRowSecond(outcome: OneSyncModel["outcome"], row: { kind?: string | null | undefined; reason?: string | null | undefined }, setAside: string | null, said: string | null): string | undefined {
  if (setAside !== null) return setAside;
  if (outcome === "stopped" && !row.kind) return undefined;
  if (row.reason) return row.reason === said ? undefined : row.reason;
  return outcome === "failed" ? undefined : missingRowReason(row.reason);
}

export function durationWords(started: string | null, completed: string | null, language = "en-US"): string | null {
  if (!(started && completed)) { return null; }
  const minutes = Math.max(0,Math.round((Date.parse(completed)-Date.parse(started))/60_000));
  if (minutes < 1) { return "a few seconds"; }
  if (minutes < 60) { return countWords(minutes, { one: "minute", other: "minutes" }, language); }
  const hours = Math.floor(minutes/60); const rest = minutes%60;
  return `${countWords(hours, { one: "hour", other: "hours" }, language)}${rest ? ` ${countWords(rest, { one: "minute", other: "minutes" }, language)}` : ""}`;
}
export function recordKindName(kind: string): string { return humanizeFieldLabel(kind); }
export function oneSyncPractice(state: string, now = Date.now()): OneSyncModel {
  const outcomes: Record<string,OneSyncModel["outcome"]> = { "could-not-start": "could_not_start", stopped: "stopped", interrupted: "interrupted", syncing: "syncing", "needs-you": "needs_you", "auth-failed": "failed", blocked: "failed", unfinished: "failed", failed: "failed", "expired-sign-in":"failed", "connector-reason":"failed" };
  return { id: "practice-sync", name: "Northwind", connector: "northwind", connection: "practice-source-4", at: new Date(now-60_000).toISOString(), started: new Date(now-180_000).toISOString(), completed: ["syncing","needs-you"].includes(state) ? null : new Date(now-60_000).toISOString(), outcome: outcomes[state] ?? "finished", evidence:state==="expired-sign-in"?{reason:"connector_reported_failed",connector_error:{code:"session_expired"}}:state==="connector-reason"?{reason:"connector_reported_failed",connector_error:{code:"connector_timeout",message:"The service did not return a result."}}:undefined, cause: state === "auth-failed" ? "auth_failed" : state === "blocked" ? "auth_blocked" : state === "unfinished" ? "assistance_timed_out" : null, rawError: null, trigger: "scheduled", total: ["nothing","could-not-start"].includes(state) ? 0 : state==="recopied"?58_000:14, kinds: ["finished","missing","nothing"].includes(state) ? state === "nothing" ? [] : [{kind: "messages",count: 14}] : null, missing: state === "missing" ? [{ name: "Attachments", canRetry: true }] : [], progress: state === "syncing" ? { count: 240, total: 1300, minutesLeft: 18 } : null, assistance: null, retryHref: "/data-sources/practice-source-4" };
}

/** One name per kind of record, the same one the data source's own page uses. */
export function oneSyncKindNames(sources: HistorySource[], connection: string | null, kinds: string[]): Record<string,string> {
  return Object.fromEntries(kinds.map(kind=>[kind,historyKindName(sources,connection,kind)]));
}

/** The whole source's stored total while syncing, not progress in this run. */
export function storedSourceCountSentence(model: OneSyncModel, language = "en-US"): string | null {
  const total = model.currentSource?.storedTotal;
  return model.outcome === "syncing" && total != null ? `${countWords(total, { one: "record", other: "records" }, language)} in ${model.name}.` : null;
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
  const saidAbove = outcome === "failed" || outcome === "stopped" || outcome === "interrupted" || outcome === "syncing" ? said : null;
  if (!saidAbove) return line;
  if (line === saidAbove) return null;
  if (sameRun && line.startsWith(saidAbove)) {
    const rest = line.slice(saidAbove.length).trim();
    return rest || null;
  }
  return line;
}

/** What a run copied, as a clause. A cut-off run's count is only what was reported before the cut, so it is a floor. */
export function runCountPhrase(outcome: OneSyncModel["outcome"], count: number, language = "en-US"): string {
  if (count === 0) return "Nothing to copy";
  const records = countWords(count, { one: "record", other: "records" }, language);
  return outcome === "interrupted" ? `copied at least ${records}` : `copied ${records}`;
}
/** Null when there is nothing true to say: a cut-off run that reported no count did not find "nothing to copy". */
export function runCountSentence(outcome: OneSyncModel["outcome"], count: number, language = "en-US"): string | null {
  if (count === 0) return outcome === "interrupted" ? null : "Nothing to copy.";
  return `${runCountPhrase(outcome, count, language).replace(/^c/, "C")}.`;
}

const classOrder: Record<SourceGapClass, number> = { needs_person: 3, not_retried: 2, automatic_retry: 1, informational: 0 };
export function oneSyncSections(m: OneSyncModel) {
  type Row = { kind: string | null; name: string; count: number; gap?: SourceGapClass; reason?: string; action?: string; canRetry?: boolean; canRetryOnLaterSync?: boolean; setAside?: string[] };
  const items = new Map<string | null, Row>();
  const names = new Map<string, string>();
  for (const item of m.kinds ?? []) {
    if (!(item.count > 0 && isOwnerRecordKind(item.kind, m.currentSource?.kinds))) continue;
    const name = m.kindNames?.[item.kind] ?? recordKindName(item.kind);
    names.set(name, item.kind);
    const prior = items.get(item.kind);
    items.set(item.kind, { kind: item.kind, name, count: (prior?.count ?? 0) + item.count });
  }
  const byName = (name: string) => names.get(name) ?? (name === "records" ? null : `label:${name}`);
  const rawStreams = new Set<string | null>();
  const serviceName = m.currentSource?.serviceName ?? m.name;
  for (const gap of normalizeKnownGaps(m.knownGaps)) {
    const kind = gap.stream ?? null;
    rawStreams.add(kind);
    const { kind: type, cause } = classifySourceGap({ gap, name: serviceName, viewerIsRunOwner: m.viewerIsRunOwner ?? false, credentialKind: m.currentSource?.credentialKind, runError: m.evidence?.connector_error });
    if (type === "informational") continue;
    const name = kind ? m.kindNames?.[kind] ?? recordKindName(kind) : "records";
    const prior = items.get(kind);
    const chosen = !prior?.gap || classOrder[type] > classOrder[prior.gap];
    const setAside = gap.reason === SET_ASIDE_GAP_REASON ? [...prior?.setAside ?? [], name] : prior?.setAside ?? [];
    items.set(kind, {
      ...prior, kind, name, count: prior?.count ?? 0, setAside,
      ...(chosen ? {
        gap: type,
        // A stop with no words of its own is the whole run's ("The last sync stopped…"): never a reason for one kind.
        ...(cause?.known && !(cause.stop && isUnknownStop(cause.stop)) ? { reason: historyCauseWords(cause).fact } : {}),
        ...(cause?.action ? { action: cause.action } : {}),
        canRetry: gap.recovery_hint?.retryable === true,
        // The runtime holds the checkpoint for a skipped stream without a continuation.
        // A transient skip can be copied on a later run that includes the stream.
        // A missing connector hint is stored with the action "unknown".
        canRetryOnLaterSync: gap.kind === "skip_result" && kind !== null &&
          (gap.recovery_hint?.action ?? "unknown") === "unknown" && gap.recovery_hint?.retryable !== true &&
          (gap.reason === "rate_limited" || gap.reason === "upstream_pressure"),
      } : {}),
    });
  }
  for (const item of m.missing) {
    const kind = item.stream === undefined ? byName(item.name) : item.stream;
    if (rawStreams.has(kind)) continue;
    const current = m.currentSource?.lastRunId === m.id ? m.currentSource.latestGapClasses?.filter(gap => gap.stream === kind) ?? [] : [];
    const gap = current.some(value => value.kind === "needs_person") ? "needs_person"
      : current.some(value => value.kind === "not_retried") ? "not_retried"
      : current.some(value => value.kind === "automatic_retry") ? "automatic_retry"
      : current.length ? "informational" : "not_retried";
    if (gap === "informational") continue;
    const prior = items.get(kind);
    items.set(kind, { ...prior, kind, name: item.name, count: prior?.count ?? 0, gap, canRetry: item.canRetry, ...(item.reason ? { reason: item.reason } : {}) });
  }
  const rows = Array.from(items.values());
  return {
    needsYou: rows.filter(row => row.gap === "needs_person"),
    brought: rows.filter(row => row.gap !== "needs_person" && row.count > 0),
    stillToCome: rows.filter(row => row.count === 0 && row.gap === "automatic_retry"),
    notCopied: rows.filter(row => row.count === 0 && row.gap === "not_retried"),
    incomplete: rows.some(row => row.gap === "not_retried"),
  };
}

/**
 * The saved-record count as its own fact beside the sync's sentence. A failed sync keeps the count it saved before it
 * stopped; with none saved it says nothing, since "nothing to copy" would be a claim about the source.
 */
export function runCountFact(outcome: OneSyncModel["outcome"], total: number | null, language = "en-US"): string | null {
  if (total === null) return null;
  if (outcome === "finished" || outcome === "stopped" || outcome === "interrupted") return runCountSentence(outcome, total, language);
  return total > 0 ? runCountSentence(outcome, total, language) : null;
}
