// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** What one stream of a run was asked to collect. Absent bounds mean the whole stream. */
export interface RunStreamScope {
  readonly name: string;
  readonly resources?: readonly string[];
  readonly since?: string;
  readonly until?: string;
}

type Data = Readonly<Record<string, unknown>>;

function dataOf(value: unknown): Data | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Data) : undefined;
}

function streamEntries(value: unknown): readonly Data[] | undefined {
  const streams = dataOf(value)?.streams;
  if (!Array.isArray(streams)) return undefined;
  const entries = streams.map(dataOf);
  return entries.every((entry): entry is Data => entry !== undefined) ? entries : undefined;
}

function streamScope(entry: Data, nameKey: "name" | "stream"): RunStreamScope | undefined {
  const name = entry[nameKey];
  if (typeof name !== "string" || !name) return undefined;
  const range = dataOf(entry.time_range);
  return {
    name,
    ...(Array.isArray(entry.resources) && { resources: entry.resources.map(String) }),
    ...(typeof range?.since === "string" && { since: range.since }),
    ...(typeof range?.until === "string" && { until: range.until }),
  };
}

/**
 * The streams a run could write, from its own records. The runtime writes the scope it gave the connector on the run's
 * first event, and rejects a record outside it. A run that only filled gaps states the streams it filled on its last
 * event, and touched no other. Undefined when the run does not say: the caller must not guess. Both spine backends read
 * it through this one function.
 */
export function findRunScope(events: readonly { readonly data?: unknown; readonly event_type?: unknown }[]): readonly RunStreamScope[] | undefined {
  const gapRun = events.find((event) => dataOf(event.data)?.recovery_only === true);
  const started = events.find((event) => event.event_type === "run.started");
  const entries = gapRun
    ? (streamEntries(dataOf(gapRun.data)?.recovery_gap_closure_facts) ?? [])
    : streamEntries(dataOf(started?.data)?.scope);
  const scopes = entries?.map((entry) => streamScope(entry, gapRun ? "stream" : "name"));
  return scopes?.every((scope): scope is RunStreamScope => scope !== undefined) ? scopes : undefined;
}
