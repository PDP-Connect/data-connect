// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { redactFreeText } from "../../../../../../packages/connector-protocol/src/redact-text.ts";

/**
 * What "Copy details for support" puts on the clipboard. A narrow envelope: a page label from a
 * fixed list, the time, the app version, a digest that has the shape of one, and a message that
 * went through the shared free-text redactor (the one server transport errors use) before it was
 * cut to length. No pathname, no URL, no error name.
 */

const MAX_FIELD = 300;

/** Static labels. A pathname can hold record ids and account names, so only these ever leave the page. */
const ROUTE_LABELS: readonly (readonly [string, string])[] = [
  ["/sources", "Data sources"],
  ["/explore", "Explore"],
  ["/grants", "Apps"],
  ["/audit", "Activity"],
  ["/syncs", "Sync history"],
  ["/schedules", "Schedules"],
  ["/settings", "Settings"],
  ["/deployment", "Server checks"],
  ["/event-subscriptions", "Webhooks"],
  ["/device-exporters", "Collectors"],
  ["/connect", "Connect an app"],
  ["/notifications", "Notifications"],
];

export function supportRouteLabel(pathname: string): string {
  if (pathname === "/") return "Home";
  const hit = ROUTE_LABELS.find(([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`));
  return hit ? hit[1] : "Other page";
}

/** Next's error digest is a decimal or hex hash. Anything else is left out. */
export function safeDigest(digest: string | undefined): string | null {
  return digest && /^(?:\d{5,20}|[a-f0-9]{8,64})$/i.test(digest) ? digest : null;
}

/** Redact first, then cut: a secret cannot survive as the front half of a truncated string. */
export function redactSupportText(text: string, max: number = MAX_FIELD): string {
  return redactFreeText(text).slice(0, max);
}

/** Line by line, so the lines stay lines (the redactor folds whitespace). */
function redactLines(text: string, max: number): string {
  return text
    .split("\n")
    .map((line) => redactFreeText(line))
    .join("\n")
    .slice(0, max);
}

export type SupportDetailsInput = {
  error: Error & { digest?: string };
  /** Plain page name written in code, e.g. "Settings". */
  page: string;
  now?: Date;
  version?: string | null;
};

export function buildSupportDetails({ error, page, now = new Date(), version }: SupportDetailsInput): string {
  const digest = safeDigest(error.digest);
  const message = redactSupportText(error.message ?? "");
  return [
    `Page: ${page}`,
    `Time: ${now.toISOString()}`,
    version ? `Version: ${version}` : null,
    digest ? `Digest: ${digest}` : null,
    message ? `Message: ${message}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

/** The final clipboard text for any page that offers "Copy details for support". */
export function buildSupportClipboard({ details, now = new Date(), pathname }: { details: string; now?: Date; pathname: string }): string {
  return JSON.stringify({ details: redactLines(details, 1000), page: supportRouteLabel(pathname), time: now.toISOString() });
}
