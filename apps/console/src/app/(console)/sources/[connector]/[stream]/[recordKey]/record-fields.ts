// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isPageCode } from "@pdpp/display";
import type { ViewerTimeZone } from "../../../../explore/record-calendar-day.ts";
import { exploreRecordMoment } from "../../../../explore/explore-presentation.ts";

export function recordDateText(value: unknown, schema: unknown, role: string | undefined, now: number, zone: ViewerTimeZone, language: string): string | null {
  const format = schema && typeof schema === "object" && "format" in schema ? schema.format : undefined;
  if (typeof value !== "string" || (format !== "date-time" && format !== "date" && role !== "event-time")) return null;
  return exploreRecordMoment(value, now, zone, language) || null;
}

/** Declared machine enum values remain available on the technical record view. */
function isMachineEnum(value: unknown, schema: unknown): boolean {
  return typeof value === "string" && /^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(value) &&
    typeof schema === "object" && schema !== null && "enum" in schema &&
    Array.isArray(schema.enum) && schema.enum.includes(value);
}

/** The schema owns ordering; declared naming roles lead and empty values stay out. */
export function recordFieldEntries(data: Record<string, unknown>, capabilities: { name: string; role?: string; schema?: unknown }[], properties?: Record<string, unknown>, title?: string, headingTimeField?: string, conversation = false) {
  const names = [...new Set([...Object.keys(properties ?? {}), ...Object.keys(data)])];
  const leading = new Set(capabilities.filter(field => ["primary-title", "secondary", "actor", "amount"].includes(field.role ?? "")).map(field => field.name));
  const schemas = new Map(capabilities.map(field => [field.name, field.schema]));
  return names.filter(name => name !== headingTimeField && !/^(?:charset|character_set|content_encoding)$/i.test(name)).filter(name => !/^(?:steamid|appid)$|(?:^|_)id$|Id$/.test(name)).sort((a, b) => Number(leading.has(b)) - Number(leading.has(a)))
    .filter(name => (title === undefined || String(data[name]) !== title) && data[name] != null && !(typeof data[name] === "string" && !data[name].trim()) && !(Array.isArray(data[name]) && data[name].length === 0))
    .filter(name => !isMachineEnum(data[name], properties?.[name]) && !isPageCode(data[name], properties?.[name] ?? schemas.get(name)))
    .filter(name => !conversation || !((/^(?:is|has)_/.test(name) && data[name] === false) || (/_count$/.test(name) && data[name] === 0) || (name === "labels" && Array.isArray(data[name]) && data[name].every((label: unknown) => typeof label === "string" && label.startsWith("\\")))))
    .map(name => [name, data[name]] as const);
}
