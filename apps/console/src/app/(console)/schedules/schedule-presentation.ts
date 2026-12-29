// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { countsAsConnectedSource } from "@pdpp/display";
import { countForm } from "@pdpp/display/plain-words";
import type { RefConnectorSummary } from "../lib/ref-client.ts";
import { formatIntervalWords } from "./schedule-cadence-words.ts";
import { MANUAL_SCHEDULE_WORDS } from "../lib/source-status-words.ts";

/** What the schedule is doing when it is not simply running on its cadence: paused, or waiting for the person. */
export function scheduleStateSentence(source: RefConnectorSummary): string | null {
  if (source.status === "paused") return "Paused";
  if (source.owner_state?.resolver === "needs_owner" && source.rendered_verdict?.required_actions.find((action) => action.audience === "owner")?.surface?.kind === "browser_session") return "Needs you to sign in again";
  if (source.schedule?.hold?.start === "person") return "Waiting for you";
  return null;
}

export function scheduleSentence(source: RefConnectorSummary, now = Date.now(), deviceName?: string): string {
  const state = scheduleStateSentence(source);
  if (state) return state;
  if (source.source_kind === "local_device") return `Syncs when ${deviceName || "the computer with your data"} sends records`;
  const schedule = source.schedule;
  if (!schedule?.enabled || schedule.effective_mode === "paused" || schedule.ineligibility_reason) return MANUAL_SCHEDULE_WORDS;
  let sentence = formatIntervalWords(schedule.interval_seconds);
  if (schedule.next_due_at) {
    const hours = Math.round((Date.parse(schedule.next_due_at) - now) / 3_600_000);
    sentence += hours > 0 ? ` · next sync in about ${hours} ${countForm(hours, { one: "hour", other: "hours" })}` : " · next sync due soon";
  } else sentence = sentence.replace(/^Every /, "About every ");
  return sentence;
}
export function mayAskForSignIn(source: RefConnectorSummary): boolean {
  const policy = source.refresh_policy;
  return source.source_kind !== "local_device" && policy?.recommended_mode !== "paused" &&
    (policy?.background_safe === false || policy?.recommended_mode === "manual" ||
      Boolean(policy?.interaction_posture && policy.interaction_posture !== "none"));
}

export function scheduleChoices(source: RefConnectorSummary) {
  if (source.source_kind === "local_device" || source.refresh_policy?.recommended_mode === "paused") return [];
  const recommended = source.refresh_policy?.recommended_interval_seconds ?? 0;
  const current = source.schedule?.interval_seconds;
  const seconds = [...new Set([3600, 21_600, 86_400, 604_800, ...(current ? [current] : []), ...(recommended ? [recommended] : [])])]
    .filter((value) => value >= recommended || value === current).sort((a, b) => a - b);
  return [...seconds.map((value) => ({ seconds: value, label: [formatIntervalWords(value), value === recommended ? "recommended" : null, value === current ? "now" : null].filter(Boolean).join(" · ") })), { seconds: null, label: MANUAL_SCHEDULE_WORDS }];
}
export function buildSchedulePractice(state: string): RefConnectorSummary[] | null {
  if (state === "none") return [];
  if (!["mixed", "paused"].includes(state)) return null;
  return Array.from({ length: state === "paused" ? 32 : 6 }, (_, index) => {
    const interval = [86_400, 3600, 2700][index % 3]!;
    const paused = state === "paused" || index === 4;
    return {
      connection_id: `practice-${index}`, connector_id: "sample", connector_display_name: "Sample", display_name: ["Calendar", "Reading list", "Notes", "Recipes", "Bookmarks", "Work computer"][index % 6],
      source_kind: index === 5 && state === "mixed" ? "local_device" : "account",
      refresh_policy: { recommended_interval_seconds: index === 2 ? 21_600 : interval },
      status: paused ? "paused" : "active",
      schedule: index === 3 && state === "mixed" ? null : { enabled: true, effective_mode: "automatic", interval_seconds: interval, jitter_seconds: 0, next_due_at: !paused && index < 2 ? new Date(Date.now() + (index === 0 ? 3 : 1) * 3_600_000).toISOString() : null },
      connection_health: { axes: { attention: "none", coverage: "complete", freshness: "fresh", outbox: "idle" }, badges: { stale: false, syncing: false }, last_success_at: null, lateness: { state: "on_time" }, next_action: null, next_attempt_at: null, reason_code: null, state: "healthy", unknown_reasons: [] }, manifest_version: null, next_action: null,
      streams: [], total_records: 0, freshness: {}, last_run: null, last_successful_run: null,
    } as unknown as RefConnectorSummary;
  });
}

export function pausedScheduleReason(source: RefConnectorSummary, deviceName?: string): string | null {
  if (source.status !== "paused" || source.source_kind !== "local_device") return null;
  return `Resume syncing from ${deviceName || "the computer with your data"}.`;
}

/**
 * Why the server refuses a schedule change for this source, when trying again cannot help: it changes the schedule of
 * an active source only, and respects a pause in its settings. Null when none of these is the cause.
 */
export function scheduleRefusalReason(source: RefConnectorSummary, name: string, turnsOn: boolean): string | null {
  if (source.status === "draft") return `${name} is not set up yet. Finish setting it up, then choose how often it syncs.`;
  if (source.status === "revoked") return `${name} is removed. Bring it back on its page, then choose how often it syncs.`;
  if (source.status === "paused") return `${name} is paused. It won’t sync until you resume it.`;
  const policy = source.refresh_policy;
  if (turnsOn && policy?.recommended_mode === "paused") {
    return `${name} has automatic syncing paused.`;
  }
  return null;
}

/** The data sources Schedules lists and counts. An archived entry keeps records from a removed data source and has no schedule. */
export function scheduledSources(summaries: readonly RefConnectorSummary[]): RefConnectorSummary[] {
  return summaries.filter((source) => countsAsConnectedSource(source));
}

const dataSources = (count: number) => `${count} data ${countForm(count, { one: "source", other: "sources" })}`;
/** How many sources have a schedule that is on. One that cannot sync still has it, so the line never says they sync. */
export function syncingOnSchedule(summaries: readonly RefConnectorSummary[]): number {
  return summaries.filter((source) => source.source_kind !== "local_device" && source.status !== "paused" && source.status !== "revoked" && source.schedule?.enabled && !source.schedule.ineligibility_reason).length;
}
export function scheduleSummaryLine(total: number, scheduled: number, partial: boolean): string {
  // All of them on a schedule is one count, not the same count twice.
  if (!partial && total > 0 && scheduled === total) return `${dataSources(total)}, ${countForm(total, { one: "on", other: "all on" })} a schedule.`;
  return `${dataSources(total)} · ${scheduled} on a schedule${partial ? " on this page" : ""}.`;
}
