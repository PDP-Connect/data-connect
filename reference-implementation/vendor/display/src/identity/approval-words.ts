// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { humanizeFieldLabel } from "../record/field-label.ts";

export const approvalLabels = {
  identity: "Who is asking",
  read: "What it can read",
  types: "Types of data",
  duration: "For how long",
  after: "After you allow",
  allow: "Allow",
  deny: "Don't allow",
  technical: "Technical details",
  unverified: "not verified",
};

export const unverifiedAppWarning =
  "DataConnect could not confirm who runs this app. Allow it only if you started this from the app yourself.";

/** Under "What it can read" when the person chooses what to share. */
export const approvalPickerNote = "Anything you leave unticked stays private.";
export const approvalPickerNeedsSource = "Tick at least one data source.";

/** Under "What it can read" when a request is reviewed as asked (no choices). */
export const approvalReviewNote = "This request cannot be changed here. Allow it as asked, or don't allow it.";

/** Beside the tick the person sets before allowing a reviewed decision. */
export const approvalConfirmation = "This is what I want to share.";

/**
 * The account line under a data source: the account's saved name, plus the end of its id when the
 * name does not tell it apart. That is when the server knows another account with the same name
 * (`collides`), or when the request covers several accounts and this one has no name (`several`).
 * One unnamed account gets no line.
 */
export function approvalAccountLine(
  name: string | null | undefined,
  id: string | null | undefined,
  options: { collides?: boolean; several?: boolean } = {},
): string {
  const accountName = name?.trim() || null;
  const suffix = id && (options.collides || (options.several && !accountName)) ? `Account ending in ${id.slice(-8)}` : null;
  return [accountName, suffix].filter(Boolean).join(" · ");
}

/**
 * Account labels drawn side by side. Accounts of one service whose labels match get the end of their
 * id ("Work · 89abcdef"; "Account · 89abcdef" when unnamed), then a number when those ends match too.
 */
export function approvalDistinctAccounts(entries: ReadonlyArray<{ service: string; label: string; id: string }>): string[] {
  return entries.map((entry) => {
    const peers = entries.filter(item => item.service === entry.service && item.label === entry.label);
    if (peers.length < 2) {
      return entry.label;
    }
    const suffix = entry.id.slice(-8);
    const collisions = peers.filter(item => item.id.slice(-8) === suffix).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const ordinal = collisions.length > 1 ? ` · ${collisions.indexOf(entry) + 1}` : "";
    return `${entry.label || "Account"} · ${suffix}${ordinal}`;
  });
}

/** The app's stated purpose, as its own claim: "<App> says this is for: <purpose>." */
export function approvalPurpose(app: string, purpose: string): string {
  return `${app} says this is for: ${purpose.trim().replace(/[.!?]$/u, "")}.`;
}

export const recordIdentifierDisclosure =
  "Each record also shows its ID, its type and which data source it came from, even when you hide fields.";

/** Bound the name used in owner-facing copy without changing the app's registered identity. */
export function approvalAppName(clientName: string | null | undefined, fallback: string): string {
  const name = clientName?.trim() || fallback;
  const maxLength = 60;
  // Advance by code point so the cut cannot leave half of a surrogate pair.
  let end = 0;
  let count = 0;
  for (const character of name) {
    if (++count === maxLength) {
      return end + character.length === name.length ? name : `${name.slice(0, end).trimEnd()}…`;
    }
    end += character.length;
  }
  return name;
}

export function approvalHeadline(app: string, sources: readonly string[]): string {
  const target = sources.length > 1 ? `data from ${sources.length} data sources` : sources[0] || "your data";
  return `${app} wants to read ${target}`;
}

export function approvalAllowed(app: string, source = "your data"): string {
  return `You allowed ${app} to read ${source}.`;
}

export function approvalRefused(app: string, byOwner = true): string {
  return byOwner ? `You didn't allow ${app}.` : `${app} was not given access.`;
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

export const approvalOneSessionLabel = "One session";
export const approvalOneSessionDetail = "The app can read more than once during that session.";

export const approvalDurationWords = {
  once: `For ${approvalOneSessionLabel.toLowerCase()}.`,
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

/**
 * The Allow bar's one summary line: "2 data sources · until 27 Feb 2027".
 * `duration` is an approvalDuration sentence ("Until 27 Feb 2027.").
 */
export function approvalSummaryLine(count: number, duration: string): string {
  const sources = `${count} data source${count === 1 ? "" : "s"}`;
  // An end that is not known yet is said under "For how long", not squeezed into this line.
  if (duration === approvalDurationWords.pending || duration === approvalDurationWords.unknown) {
    return sources;
  }
  const until = duration.replace(/\.$/u, "").replace(/^./u, letter => letter.toLowerCase());
  return `${sources} · ${until}`;
}

export function approvalCopies(app: string): string {
  return `Removing access stops new reads. ${app} may keep what it has already read.`;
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
  return limits.join(" ");
}
