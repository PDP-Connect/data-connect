// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { personDayWindow, readStoredTime } from "@pdpp/display/date-words";
import { personDay, visibleDays, type PersonZone } from "../history/day-cut.ts";

export type ConnectorRemoval = { id: string; actor: string; source: string; at: string };
export type ConnectorRemovalDay = ConnectorRemoval & { day: string };
const PAGE_SIZE = 100;
export type ConnectorRemovalFeed = { removals: ConnectorRemoval[]; truncated: boolean };

export function parseConnectorRemovals(payload: unknown): ConnectorRemovalFeed {
  if (!payload || typeof payload !== "object" || !("object" in payload) || payload.object !== "connector_definition_removals"
    || !("data" in payload) || !Array.isArray(payload.data)) return { removals: [], truncated: false };
  const seen = new Set<string>();
  const removals: ConnectorRemoval[] = [];
  for (const entry of payload.data.slice(0, PAGE_SIZE)) {
    if (!entry || typeof entry !== "object") continue;
    const { id, actor_name: actor, display_name: source, occurred_at: at } = entry;
    if (typeof id !== "string" || !id || seen.has(id) || typeof actor !== "string" || !actor.trim()
      || typeof source !== "string" || !source.trim() || typeof at !== "string" || readStoredTime(at).kind !== "instant") continue;
    seen.add(id);
    removals.push({ id, actor, source, at });
  }
  return { removals, truncated: "truncated" in payload && payload.truncated === true };
}

export function connectorRemovalBefore(
  last: string,
  before: string | undefined,
  zone: PersonZone,
): string | null {
  const lastWindow = personDayWindow(last, zone);
  const beforeWindow = before ? personDayWindow(before, zone) : null;
  if (!lastWindow || (before && !beforeWindow)) return null;
  const [, end] = lastWindow.bounds();
  const cutoff = Math.min(end, beforeWindow?.bounds()[0] ?? end);
  return Number.isFinite(cutoff) ? new Date(cutoff).toISOString() : null;
}

export function connectorRemovalSentence(removal: ConnectorRemoval): string {
  return `${removal.actor} removed ${removal.source} from the data sources you can add`;
}

/**
 * Join the two feeds before limiting days. By never selecting older than
 * the returned app page's boundary, app days we have not fetched cannot
 * be skipped. Re-use the existing exclusive day cursor for both feeds.
 */
export function connectorRemovalPage({
  removals, truncated = false, appDays, appBefore, appFirst, last, before, zone, days,
}: {
  removals: readonly ConnectorRemoval[]; truncated?: boolean; appDays: readonly string[];
  appBefore?: string | null; appFirst?: string | null;
  last: string; before?: string; zone: PersonZone; days: number;
}) {
  const dated = removals.map(removal => ({ ...removal, day: personDay(removal.at, zone) }))
    .filter(removal => removal.day && removal.day <= last && (!before || removal.day < before));
  if (!dated.length) return null;
  const candidates = [
    ...appDays.map(day => ({ day })),
    ...(appBefore ? [{ day: appBefore }] : []),
    ...dated.filter(row => !appBefore || row.day >= appBefore),
  ];
  const selected = visibleDays(candidates, days);
  const cutoff = selected.at(-1);
  if (!cutoff) return null;
  const hasEarlier = Boolean(appBefore) || candidates.some(row => row.day < cutoff) || truncated;
  const firstDay = [appFirst, ...dated.map(row => row.day)].filter((day): day is string => Boolean(day)).sort()[0] ?? null;
  return {
    cutoff,
    beforeDay: hasEarlier ? cutoff : null,
    firstDay,
    removals: dated.filter(row => selected.includes(row.day)),
  };
}
