// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which kinds of data (streams) a source keeps.
 *
 * The owner's choice is part of the source's confirmed settings, under a key that is no connector option: a map from
 * stream name to `true` (keep) or `false` (leave out). A stream it does not name is kept.
 *
 * A left-out stream is "not chosen": no run asks for it, and no reader may count it as missing. What is stored of it
 * stays.
 */

import { resolveRunConfig, RunConfigBlockedError, STREAM_CHOICE_KEY } from "./connector-run-config.ts";
import { getDb } from "./db.ts";
import { isPostgresStorageBackend, postgresQuery } from "./postgres-storage.ts";
import type { ConnectorInstanceConfigStore } from "./stores/connector-instance-config-store.ts";

type Settings = Readonly<Record<string, unknown>> | null | undefined;

/** The left-out streams in a source's settings, or null when what stands under the key is not a choice. */
export function leftOutStreams(settings: Settings): ReadonlySet<string> | null {
  const choice = settings?.[STREAM_CHOICE_KEY];
  if (choice === undefined) {
    return new Set();
  }
  if (typeof choice !== "object" || choice === null || Array.isArray(choice)) {
    return null;
  }
  const entries = Object.entries(choice);
  return entries.every(([, kept]) => typeof kept === "boolean")
    ? new Set(entries.filter(([, kept]) => !kept).map(([stream]) => stream))
    : null;
}

/**
 * The streams this source leaves out now. Settings that cannot be read are refused, as for a run's options: reading
 * them as "keep everything" would collect what the owner left out.
 */
export async function resolveLeftOutStreams(
  connectorInstanceId: string,
  store?: Pick<ConnectorInstanceConfigStore, "getActiveRevision">
): Promise<ReadonlySet<string>> {
  const leftOut = leftOutStreams(await resolveRunConfig({ connectorInstanceId, ...(store ? { store } : {}) }));
  if (leftOut === null) {
    throw new RunConfigBlockedError("invalid_active_config");
  }
  return leftOut;
}

const ACTIVE_CHOICES_SQL = `SELECT r.connector_instance_id, r.config_json
  FROM connector_instance_config_current c
  JOIN connector_instance_config_revisions r
    ON r.connector_instance_id = c.connector_instance_id AND r.revision = c.active_revision
 WHERE r.status = 'active' AND `;

/**
 * The left-out streams of every source that leaves any out, in one read for a page of sources. Settings that cannot be
 * read name none here: the source's next run is refused and says so.
 */
export async function readLeftOutStreamsBySource(): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  type Row = { connector_instance_id: string; config_json: unknown };
  const rows = isPostgresStorageBackend()
    ? (await postgresQuery<Row>(`${ACTIVE_CHOICES_SQL} jsonb_exists(r.config_json, $1)`, [STREAM_CHOICE_KEY])).rows
    : (getDb().prepare(`${ACTIVE_CHOICES_SQL} instr(r.config_json, ?) > 0`).all(`"${STREAM_CHOICE_KEY}"`) as Row[]);
  const bySource = new Map<string, ReadonlySet<string>>();
  for (const row of rows) {
    const leftOut = leftOutStreams(parseSettings(row.config_json));
    if (leftOut && leftOut.size > 0) {
      bySource.set(row.connector_instance_id, leftOut);
    }
  }
  return bySource;
}

function parseSettings(stored: unknown): Settings {
  try {
    const parsed: unknown = typeof stored === "string" ? JSON.parse(stored) : stored;
    return typeof parsed === "object" ? (parsed as Settings) : null;
  } catch {
    return null;
  }
}

/** What is wrong with a proposed choice, in a sentence, or null. */
export function streamChoiceProblem(settings: Settings, declared: readonly string[]): string | null {
  const leftOut = leftOutStreams(settings);
  if (leftOut === null) {
    return `config.${STREAM_CHOICE_KEY} must map stream names to true or false`;
  }
  const named = Object.keys((settings?.[STREAM_CHOICE_KEY] as object | undefined) ?? {});
  const unknown = named.find((stream) => !declared.includes(stream));
  if (unknown !== undefined) {
    return `config.${STREAM_CHOICE_KEY} names '${unknown}', which this connector does not have`;
  }
  return leftOut.size > 0 && declared.every((stream) => leftOut.has(stream))
    ? `config.${STREAM_CHOICE_KEY} must keep at least one stream`
    : null;
}

/** The manifest's streams as readers of completeness see them: a left-out stream is owed by nobody. */
export function withLeftOutNotRequired<T extends { readonly name?: string }>(
  streams: readonly T[],
  leftOut: ReadonlySet<string>
): readonly T[] {
  return leftOut.size === 0
    ? streams
    : streams.map((stream) => (stream.name && leftOut.has(stream.name) ? { ...stream, required: false } : stream));
}
