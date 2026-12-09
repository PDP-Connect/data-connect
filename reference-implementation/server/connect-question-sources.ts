// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { streamDisplayLabel } from "../vendor/display/src/identity/stream-display.ts";
import { parseFieldRole } from "../vendor/display/src/record/declared-field-roles.ts";
import { isValidPersonZone, personDayWindow, type PersonZone } from "@pdpp/display/date-words";
import { getManifestForStorageBinding, requireResolvedPersistedGrantState } from "./auth.ts";
import { isGrantLive } from "./grant-lifecycle.ts";
import type { PersonScope } from "./person-scope.ts";
import { buildEffectiveFilter } from "./record-expand-helpers.ts";
import { resolveReadRequestBindings } from "./records.ts";
import { projectQuestionSource, readClientGrants, type QuestionSource, type QuestionWeek, type VisibleStream } from "./stores/connect-question-source-store.ts";

type ReadGrant = NonNullable<Parameters<typeof resolveReadRequestBindings>[0]["grant"]>;
type GrantRow = Awaited<ReturnType<typeof readClientGrants>>[number];

async function addGrantStreams(person: PersonScope, row: GrantRow, streams: Map<string, VisibleStream>) {
  const { grant, sourceBinding, storageBinding } = requireResolvedPersistedGrantState(row);
  if (sourceBinding.kind !== "connector") return;
  const manifest = await getManifestForStorageBinding(storageBinding);
  if (!Array.isArray(manifest?.streams)) return;
  // The resolved grant validator requires closed stream selections with instance IDs.
  const resolved = grant as unknown as ReadGrant;
  for (const selection of resolved.streams) {
    const stream = selection.name;
    const declaration = manifest.streams.find((entry) => entry.name === stream);
    if (!declaration) continue;
    const label = streamDisplayLabel(stream, { ...declaration, name: stream }, "person");
    if (!label) continue;
    const schema = declaration.schema as { properties?: Record<string, { x_pdpp_role?: unknown }> } | undefined;
    const eventField = Object.entries(schema?.properties ?? {}).find(
      ([, field]) => parseFieldRole(field.x_pdpp_role) === "event-time",
    )?.[0];
    const { bindings } = await resolveReadRequestBindings({
      person, storageBinding, grant: resolved, requestParams: {}, streamName: stream,
    }).catch((error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === "connection_not_found") {
        return { bindings: [] };
      }
      throw error;
    });
    for (const { connectorInstanceId: connectionId } of bindings) {
      const key = JSON.stringify([connectionId, stream]);
      const entry = streams.get(key) ?? { connectionId, eventField, label, scopes: [], stream };
      entry.scopes.push(buildEffectiveFilter(selection, {}));
      streams.set(key, entry);
    }
  }
}

function previousWeek(query: Readonly<Record<string, unknown>>, now: number): QuestionWeek | undefined {
  if (typeof query.time_zone !== "string" || typeof query.language !== "string") return;
  const zone: PersonZone = /^-?\d+$/.test(query.time_zone) ? Number(query.time_zone) : query.time_zone;
  if (!isValidPersonZone(zone)) return;
  const today = personDayWindow(now, zone);
  if (!today) return;
  let firstDay: number;
  try {
    // Intl uses Monday=1 through Sunday=7. Older ICU releases fall back to the app's ISO week.
    const locale = new Intl.Locale(query.language) as Intl.Locale & { getWeekInfo?(): { firstDay: number } };
    firstDay = locale.getWeekInfo?.().firstDay ?? 1;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return;
  }
  const dayMs = 86_400_000;
  const calendarDay = new Date(today.day);
  const daysIntoWeek = (calendarDay.getUTCDay() - firstDay + 7) % 7;
  const endDayMs = calendarDay.getTime() - daysIntoWeek * dayMs;
  const startDay = new Date(endDayMs - 7 * dayMs).toISOString().slice(0, 10);
  const endDay = new Date(endDayMs).toISOString().slice(0, 10);
  const startMs = personDayWindow(startDay, zone)?.bounds()[0];
  const endMs = personDayWindow(endDay, zone)?.bounds()[0];
  if (startMs === undefined || endMs === undefined) return;
  return { startDay, endDay, startMs, endMs };
}

export async function listConnectQuestionSources(person: PersonScope, clientId: string, reader: Readonly<Record<string, unknown>>) {
  const now = Date.now();
  const week = previousWeek(reader, now);
  const streams = new Map<string, VisibleStream>();
  for (const row of await readClientGrants(person, clientId)) {
    if (isGrantLive(row.status, row.grant_expires_at, now)) await addGrantStreams(person, row, streams);
  }
  const sources: QuestionSource[] = [];
  for (const stream of streams.values()) {
    const source = await projectQuestionSource(person, stream, week);
    if (source) sources.push(source);
  }
  return sources;
}
