// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What "Copy details for support" puts on the clipboard: only facts the code itself chose. A fixed
 * code for the kind of failure, a page label from a fixed list, the app version, the time, and the
 * server's error id (the digest) when there is one. No original error text, address or pathname
 * ever reaches it: nothing is filtered, because nothing unknown is copied.
 */

/** The kinds of failure a page can name. Add a kind here; never pass text through. */
export type SupportKind = "load_failed" | "action_failed" | "technical_details";

/** Static labels. A pathname can hold record ids and account names, so only these ever leave the page. */
const ROUTE_LABELS: readonly (readonly [string, string])[] = [
  ["/data-sources", "Data sources"],
  ["/explore", "Explore"],
  ["/apps", "Apps"],
  ["/activity", "Activity"],
  ["/sync-history", "Sync history"],
  ["/schedules", "Schedules"],
  ["/settings/troubleshooting", "Troubleshooting"],
  ["/settings", "Settings"],
  ["/server-checks", "Troubleshooting"],
  ["/webhooks", "Webhooks"],
  ["/device-exporters", "Collectors"],
  ["/connect-an-app", "Connect an app"],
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

/** The clipboard text. Every field is a code, a fixed label, a version, a timestamp or a checked id. */
export function buildSupportClipboard({
  kind,
  pathname,
  version,
  digest,
  now = new Date(),
}: {
  kind: SupportKind;
  pathname: string;
  version?: string | null;
  digest?: string | undefined;
  now?: Date;
}): string {
  const id = safeDigest(digest);
  return JSON.stringify({
    code: kind,
    page: supportRouteLabel(pathname),
    ...(version ? { version } : {}),
    time: now.toISOString(),
    ...(id ? { digest: id } : {}),
  });
}
