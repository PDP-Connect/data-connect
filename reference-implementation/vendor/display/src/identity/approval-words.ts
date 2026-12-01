// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { humanizeFieldLabel } from "../record/field-label.ts";

export const approvalLabels = {
  identity: "Who is asking",
  types: "Types of data",
  duration: "For how long",
  allow: "Allow",
  deny: "Don't allow",
  technical: "Technical details",
  unverified: "not verified",
};

export const unverifiedAppWarning =
  "DataConnect could not confirm who runs this app. Allow it only if you started this from the app yourself.";

export const recordIdentifierDisclosure =
  "Each record also shows its ID, its type and which data source it came from, even when you hide fields.";

export function approvalHeadline(app: string, sources: readonly string[]): string {
  const target = sources.length > 1 ? `data from ${sources.length} data sources` : sources[0] || "your data";
  return `${app} wants to read ${target}`;
}

export function approvalReturnTo(host: string | null | undefined, unreadable = false): string {
  if (unreadable) {
    return "Could not check where the app sends you back.";
  }
  return host ? `Sends you back to ${host}` : "";
}

const approvalDateFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
  year: "numeric",
});

function approvalDate(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? approvalDateFormat.format(date) : value;
}

export const approvalDurationWords = {
  once: "Once.",
  ongoing: "Until you remove it.",
  pending: "The end date will be shown when you review this request.",
  dated: "Until",
  unknown: "Access duration is not known yet.",
};

export function approvalDuration(mode: unknown, expiresAt?: string | null): string {
  if (mode === "single_use") {
    return approvalDurationWords.once;
  }
  if (expiresAt) {
    return `${approvalDurationWords.dated} ${approvalDate(expiresAt)}.`;
  }
  if (mode === "continuous") {
    return expiresAt === undefined ? approvalDurationWords.pending : approvalDurationWords.ongoing;
  }
  return approvalDurationWords.unknown;
}

export function approvalCopies(app: string): string {
  return `${app} may keep what it has read, even after you remove access.`;
}

const RETENTION_DAYS = /^P(\d+)D$/;
const RETENTION_HOURS = /^PT(\d+)H$/;
const LINE_BREAK = /[\r\n]/u;

export function approvalRetention(
  app: string,
  retention: { max_duration?: string | null; on_expiry?: string | null } | null | undefined,
): string {
  if (!retention?.max_duration) {
    return "";
  }
  const duration = retention.max_duration.replace(RETENTION_DAYS, "$1 days").replace(RETENTION_HOURS, "$1 hours");
  const { on_expiry: onExpiry } = retention;
  const action = onExpiry === "anonymize" || onExpiry === "delete" ? onExpiry : null;
  const promise = action ? `promises to ${action} its copy after ${duration}` : `says it keeps its copy for at most ${duration}`;
  return `${app} ${promise}. DataConnect cannot enforce this promise.`;
}

export function approvalTypeLabel(name: string, label?: string | null, description?: string | null): string {
  const shortDescription = description?.trim();
  return label?.trim() || (shortDescription && shortDescription.length <= 60 && !LINE_BREAK.test(shortDescription)
    ? shortDescription
    : humanizeFieldLabel(name));
}

export function approvalBreadth(count: number): string {
  return `All ${count} types of data this source offers today. Types it adds later are not included.`;
}

export function approvalSelectionLimits(selection: {
  fields?: readonly string[] | null;
  resources?: readonly string[] | null;
  time_constraint?: { field?: string | null; since?: string | null; until?: string | null } | null;
}, allFieldCount?: number): string {
  const limits: string[] = [];
  if (selection.fields?.length && selection.fields.length !== allFieldCount) {
    limits.push(`Fields: ${selection.fields.map(humanizeFieldLabel).join(", ")}.`);
  }
  if (selection.resources?.length) {
    limits.push(`Only ${selection.resources.length} specific ${selection.resources.length === 1 ? "record" : "records"}.`);
  }
  const time = selection.time_constraint;
  if (time?.since && time.until) {
    limits.push(`From ${approvalDate(time.since)} through ${approvalDate(time.until)}.`);
  } else if (time?.since) {
    limits.push(`From ${approvalDate(time.since)} onward.`);
  } else if (time?.until) {
    limits.push(`Through ${approvalDate(time.until)}.`);
  }
  if (time?.field && (time.since || time.until)) {
    limits.push(`Dates use ${humanizeFieldLabel(time.field)}.`);
  }
  return limits.join(" ");
}
