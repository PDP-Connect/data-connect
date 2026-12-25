// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { countsAsConnectedSource } from "@pdpp/display";
import { countForm } from "@pdpp/display/plain-words";
import { AUTOMATIC_SYNC_OFF } from "../lib/source-status-words.ts";
import type { RefConnectorSummary } from "../lib/ref-client.ts";
import { formatIntervalWords } from "./schedule-cadence-words.ts";

const MANUAL_SCHEDULE_LABEL = "Only when you choose Sync now";

/** What the schedule is doing when it is not simply running on its cadence: paused, turned off, or waiting for the person. */
export function scheduleStateSentence(source: RefConnectorSummary): string | null {
  if (source.status === "paused") return "Paused";
  if (source.owner_state?.resolver === "owner_paused") return AUTOMATIC_SYNC_OFF;
  if (source.owner_state?.resolver === "needs_owner" && source.rendered_verdict?.required_actions.find((action) => action.audience === "owner")?.surface?.kind === "browser_session") return "Needs you to sign in again";
  if (source.schedule?.hold?.start === "person") return "Waiting for you";
  return null;
}

export function scheduleSentence(source: RefConnectorSummary, now = Date.now(), deviceName?: string): string {
  const state = scheduleStateSentence(source);
  if (state) return state;
  if (source.source_kind === "local_device") return `Syncs when ${deviceName || "the computer with your data"} sends records`;
  const schedule = source.schedule;
  if (!schedule) return MANUAL_SCHEDULE_LABEL;
  if (!schedule.enabled || schedule.effective_mode === "paused") return AUTOMATIC_SYNC_OFF;
  if (schedule.ineligibility_reason) return MANUAL_SCHEDULE_LABEL;
  let sentence = formatIntervalWords(schedule.interval_seconds);
  if (schedule.next_due_at) {
    const hours = Math.round((Date.parse(schedule.next_due_at) - now) / 3_600_000);
    sentence += hours > 0 ? ` · next sync in about ${hours} ${countForm(hours, { one: "hour", other: "hours" })}` : " · next sync due soon";
  } else sentence = sentence.replace(/^Every /, "About every ");
  return sentence;
}
export function scheduleChoices(source: RefConnectorSummary) {
  if (source.source_kind === "local_device") return [];
  const recommended = source.refresh_policy?.recommended_interval_seconds ?? 0;
  const current = source.schedule?.interval_seconds;
  const seconds = [...new Set([3600, 21_600, 86_400, 604_800, ...(current ? [current] : []), ...(recommended ? [recommended] : [])])]
    .filter((value) => value >= recommended || value === current).sort((a, b) => a - b);
  return [...seconds.map((value) => ({ seconds: value, label: [formatIntervalWords(value), value === recommended ? "recommended" : null, value === current ? "now" : null].filter(Boolean).join(" · ") })), { seconds: null, label: MANUAL_SCHEDULE_LABEL }];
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
      schedule: index === 3 && state === "mixed" ? null : { enabled: !paused, effective_mode: paused ? "paused" : "automatic", interval_seconds: interval, jitter_seconds: 0, next_due_at: !paused && index < 2 ? new Date(Date.now() + (index === 0 ? 3 : 1) * 3_600_000).toISOString() : null },
      connection_health: { axes: { attention: "none", coverage: "complete", freshness: "fresh", outbox: "idle" }, badges: { stale: false, syncing: false }, last_success_at: null, lateness: { state: "on_time" }, next_action: null, next_attempt_at: null, reason_code: null, state: "healthy", unknown_reasons: [] }, manifest_version: null, next_action: null,
      streams: [], total_records: 0, freshness: {}, last_run: null, last_successful_run: null,
    } as unknown as RefConnectorSummary;
  });
}

export function pausedScheduleReason(source: RefConnectorSummary, deviceName?: string): string | null {
  if (!["Paused", AUTOMATIC_SYNC_OFF].includes(scheduleSentence(source))) return null;
  if (source.source_kind === "local_device") return `Resume syncing from ${deviceName || "the computer with your data"}.`;
  if (!source.schedule) return "Choose a sync frequency to resume automatic syncs.";
  return null;
}

/**
 * Why the server refuses a schedule change for this source, when trying again cannot help: it changes the schedule of
 * an active source only, and never turns on one that needs the person there. Null when none of these is the cause.
 */
export function scheduleRefusalReason(source: RefConnectorSummary, name: string, turnsOn: boolean): string | null {
  if (source.status === "draft") return `${name} is not set up yet. Finish setting it up, then choose how often it syncs.`;
  if (source.status === "revoked") return `${name} is disconnected. Set it up again, then choose how often it syncs.`;
  if (source.status === "paused") return `${name} is paused. Resume it on its own page, then choose how often it syncs.`;
  const policy = source.refresh_policy;
  if (turnsOn && (policy?.recommended_mode === "paused" || policy?.background_safe === false || (policy?.recommended_mode === "manual" && policy.background_safe !== true))) {
    return `${name} may need you to be there, so it can’t sync on its own. Use Sync now when you want new records.`;
  }
  return null;
}

/** The data sources Schedules lists and counts. An archived entry keeps records from a removed data source and has no schedule. */
export function scheduledSources(summaries: readonly RefConnectorSummary[]): RefConnectorSummary[] {
  return summaries.filter((source) => countsAsConnectedSource(source));
}

const dataSources = (count: number) => `${count} data ${countForm(count, { one: "source", other: "sources" })}`;
export function scheduleSummaryLine(total: number, scheduled: number, partial: boolean): string {
  return `${dataSources(total)} · ${scheduled} syncing on a schedule${partial ? " on this page" : ""}.`;
}
