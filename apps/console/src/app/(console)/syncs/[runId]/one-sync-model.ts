// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { countWords } from "@pdpp/display/plain-words";
import { humanizeFieldLabel } from "@pdpp/display";
import { clockLabel, dayAtTime, sentenceDayLabel, personDay, type PersonZone } from "../../history/day-cut.ts";
import { sourcePresentationName } from "../../lib/connection-display-name.ts";
import type { SyncEntry } from "../../lib/ref-client.ts";
import { historyKindName, type HistorySource } from "../../history/source-names.ts";
import type { CurrentRunAssistance } from "../../lib/run-assistance.ts";
import { classifySourceGap, CUT_OFF_BY_CLOSE, type SourceGapClass } from "../../lib/source-status-words.ts";
import { normalizeKnownGaps, SET_ASIDE_GAP_REASON } from "../../lib/run-gaps.ts";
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
  missing: { name: string; canRetry: boolean; stream?: string | null }[];
  /** Raw own-run evidence plus a confirmed retry schedule on the same exact latest run. */
  knownGaps?: unknown;
  retryArmed?: boolean;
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
  return { id: "practice-sync", name: "Northwind", connector: "northwind", connection: "practice-source-4", at: new Date(now-60_000).toISOString(), started: new Date(now-180_000).toISOString(), completed: ["syncing","needs-you"].includes(state) ? null : new Date(now-60_000).toISOString(), outcome: outcomes[state] ?? "finished", evidence:state==="expired-sign-in"?{reason:"connector_reported_failed",connector_error:{code:"session_expired"}}:state==="connector-reason"?{reason:"connector_reported_failed",connector_error:{code:"connector_timeout",message:"The service did not return a result."}}:undefined, cause: state === "auth-failed" ? "auth_failed" : state === "blocked" ? "auth_blocked" : state === "unfinished" ? "assistance_timed_out" : null, rawError: null, trigger: "scheduled", total: ["nothing","could-not-start"].includes(state) ? 0 : state==="recopied"?58_000:14, kinds: ["finished","missing","nothing"].includes(state) ? state === "nothing" ? [] : [{kind: "messages",count: 14}] : null, missing: state === "missing" ? [{ name: "Attachments", canRetry: true }] : [], assistance: null, retryHref: "/data-sources/practice-source-4" };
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

/** A run says what happened once, in its headline: a failure its cause, a cut-off run the cut-off sentence. The source's current line is shown only when it says something else. */
export function currentStateAddsToFailure(outcome: OneSyncModel["outcome"], causeSentence: string, currentState: string): boolean {
  if ((outcome === "syncing" || outcome === "finished") && SAYS_SYNCING_OR_SYNCED.test(currentState)) return false;
  const saidAbove = outcome === "failed" ? causeSentence : outcome === "interrupted" ? CUT_OFF_BY_CLOSE : null;
  return !(saidAbove && currentState.includes(saidAbove));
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
  type Row = { kind: string | null; name: string; count: number; gap?: SourceGapClass; reason?: string; action?: string; canRetry?: boolean; setAside?: string[] };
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
    const { kind: type, cause } = classifySourceGap({ gap, name: serviceName, viewerIsRunOwner: m.viewerIsRunOwner ?? false });
    if (type === "informational") continue;
    const name = kind ? m.kindNames?.[kind] ?? recordKindName(kind) : "records";
    const prior = items.get(kind);
    const chosen = !prior?.gap || classOrder[type] > classOrder[prior.gap];
    const setAside = gap.reason === SET_ASIDE_GAP_REASON ? [...prior?.setAside ?? [], name] : prior?.setAside ?? [];
    items.set(kind, {
      ...prior, kind, name, count: prior?.count ?? 0, setAside,
      ...(chosen ? {
        gap: type,
        ...(cause?.known ? { reason: cause.sentence } : {}),
        ...(cause?.action ? { action: cause.action } : {}),
        canRetry: gap.recovery_hint?.retryable === true,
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
    items.set(kind, { ...prior, kind, name: item.name, count: prior?.count ?? 0, gap, canRetry: item.canRetry });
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
