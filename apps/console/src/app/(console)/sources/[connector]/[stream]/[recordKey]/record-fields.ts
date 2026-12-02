// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ViewerTimeZone } from "../../../../explore/record-calendar-day.ts";
import { exploreRecordTime } from "../../../../explore/explore-presentation.ts";

export function recordDateText(value: unknown, schema?: unknown, role?: string, now = Date.now(), zone?: ViewerTimeZone): string | null {
  const format = schema && typeof schema === "object" && "format" in schema ? schema.format : undefined;
  if (typeof value !== "string" || (format !== "date-time" && format !== "date" && role !== "event-time")) return null;
  return exploreRecordTime(value, now, zone) || null;
}

/** The schema owns ordering; declared naming roles lead and empty values stay out. */
export function recordFieldEntries(data: Record<string, unknown>, capabilities: { name: string; role?: string }[], properties?: Record<string, unknown>, title?: string, headingTimeField?: string) {
  const names = [...new Set([...Object.keys(properties ?? {}), ...Object.keys(data)])];
  const leading = new Set(capabilities.filter(field => ["primary-title", "secondary", "actor", "amount"].includes(field.role ?? "")).map(field => field.name));
  return names.filter(name => name !== headingTimeField).filter(name => !/^(?:steamid|appid)$|(?:^|_)id$|Id$/.test(name)).sort((a, b) => Number(leading.has(b)) - Number(leading.has(a)))
    .filter(name => (title === undefined || String(data[name]) !== title) && data[name] != null && !(typeof data[name] === "string" && !data[name].trim()) && !(Array.isArray(data[name]) && data[name].length === 0))
    .map(name => [name, data[name]] as const);
}
