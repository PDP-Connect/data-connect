// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface SourceReadingDiagnostics {
  state: "complete" | "limited" | "skipped" | "incomplete";
  last_complete_read_at: string | null;
  last_progress_at: string | null;
  state_since: string;
}
export interface SourceReadingStop {
  since: string;
  reason: "limited" | "skipped" | "incomplete" | "blocked";
}
export const SOURCE_READING_STOP_MS = 24 * 60 * 60 * 1000;

function asTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Only typed, non-secret status and timestamps cross the diagnostics boundary. */
export function normalizeSourceReadingDiagnostics(value: unknown): SourceReadingDiagnostics | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const state = record.state;
  if (state !== "complete" && state !== "limited" && state !== "skipped" && state !== "incomplete") return null;
  const since = asTimestamp(record.state_since);
  if (!since) return null;
  return { state, state_since: since, last_complete_read_at: asTimestamp(record.last_complete_read_at), last_progress_at: asTimestamp(record.last_progress_at) };
}

/** A quiet upload queue says nothing about reading. Use only fresh source-specific check-ins;
 * older clients fall back to blocked + known stale ingest. Never infer an outage from age alone. */
export function deriveSourceReadingStop(input: {
  reading: unknown;
  lastHeartbeatAt: string | null;
  lastHeartbeatStatus: string | null;
  lastIngestAt: string | null;
}, nowIso: string): SourceReadingStop | null {
  const now = Date.parse(nowIso), checkIn = Date.parse(input.lastHeartbeatAt ?? "");
  if (!Number.isFinite(now) || !Number.isFinite(checkIn) || checkIn > now || now - checkIn > SOURCE_READING_STOP_MS) return null;
  const reading = normalizeSourceReadingDiagnostics(input.reading);
  if (reading?.state === "complete") return null;
  if (reading) {
    // Reject implausible future device clocks rather than using them to hide a stop.
    const observed = [reading.state_since, reading.last_complete_read_at, reading.last_progress_at]
      .map(value => Date.parse(value ?? ""));
    if (observed.some(value => Number.isFinite(value) && value > checkIn + 5 * 60 * 1000)) return null;
    // Records that still arrive are new history while reading waits for uploads, and until the first complete read:
    // a long first import that is cut off now and then still moves on.
    const ingest = reading.state === "skipped" || !reading.last_complete_read_at ? Date.parse(input.lastIngestAt ?? "") : Number.NaN;
    const activity = [...observed.slice(1), ingest].filter(Number.isFinite);
    const stateSince = observed[0]!;
    // A computer that was off for days gets a day from its first unfinished read, not from its last good one.
    return now - Math.max(stateSince, ...activity) > SOURCE_READING_STOP_MS
      ? { since: new Date(activity.length > 0 ? Math.max(...activity) : stateSince).toISOString(), reason: reading.state }
      : null;
  }
  const ingest = Date.parse(input.lastIngestAt ?? "");
  return input.lastHeartbeatStatus === "blocked" && Number.isFinite(ingest) && now - ingest > SOURCE_READING_STOP_MS
    ? { since: new Date(ingest).toISOString(), reason: "blocked" }
    : null;
}
