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

/** Under "What it can read" when a request is reviewed as asked (no choices). */
export const approvalReviewNote = "This request cannot be changed here. Allow it as asked, or don't allow it.";

/** Beside the tick the person sets before allowing a reviewed decision. */
export const approvalConfirmation = "This is what I want to share.";

export interface AccountLabelDetails {
  accountIdentity?: string | null | undefined;
  addedAt?: string | null | undefined;
}

const addedDateFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});

export function accountDistinction(details: AccountLabelDetails, fallback: string): string {
  const identity = details.accountIdentity?.trim();
  if (identity) return identity;
  const addedAt = details.addedAt ? new Date(details.addedAt) : null;
  return addedAt && Number.isFinite(addedAt.getTime())
    ? `added ${addedDateFormat.format(addedAt)}`
    : fallback;
}

/**
 * The account line under a data source: the account's saved name, plus a clue when the
 * name does not tell it apart. That is when the server knows another account with the same name
 * (`collides`), or when the request covers several accounts and this one has no name (`several`).
 * One unnamed account gets no line.
 */
export function approvalAccountLine(
  name: string | null | undefined,
  id: string | null | undefined,
  options: AccountLabelDetails & { collides?: boolean; several?: boolean } = {},
): string {
  const accountName = name?.trim() || null;
  if (!(options.collides || (options.several && !accountName))) return accountName || "";
  const suffix = accountDistinction(options, id ? `Account ending in ${id.slice(-8)}` : "");
  return [accountName, suffix].filter(Boolean).join(" · ");
}

/**
 * Accounts of one service whose labels match get a recognizable clue, then a number if they still match.
 */
export function approvalDistinctAccounts(entries: ReadonlyArray<AccountLabelDetails & { service: string; label: string; id: string; distinguished?: boolean }>): string[] {
  return entries.map((entry) => {
    const peers = entries.filter(item => item.service === entry.service && item.label === entry.label);
    if (peers.length < 2) {
      return entry.label;
    }
    const distinction = (item: typeof entry) => accountDistinction(item, item.id.slice(-8));
    const suffix = distinction(entry);
    const collisions = peers.filter(item => distinction(item) === suffix).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const ordinal = collisions.length > 1 ? ` · ${collisions.indexOf(entry) + 1}` : "";
    const recognizableClue = accountDistinction(entry, "");
    if (entry.distinguished && recognizableClue && (entry.label === recognizableClue || entry.label.endsWith(` · ${recognizableClue}`))) {
      return `${entry.label}${ordinal}`;
    }
    const label = entry.label || (recognizableClue ? "" : "Account");
    return [label, suffix].filter(Boolean).join(" · ") + ordinal;
  });
}

const purposePhrases = new Map([
  ["https://pdpp.dev/purpose/agent_context", "to give its assistant context for your requests"],
  ["https://pdpp.dev/purpose/ai_training", "to train an AI model"],
  ["https://pdpp.dev/purpose/analytics", "to analyze how you use the service"],
  ["https://pdpp.dev/purpose/assist_export", "to copy your data somewhere you can use it"],
  ["https://pdpp.dev/purpose/assist_search", "to find what you asked for"],
  ["https://pdpp.dev/purpose/assist_summarize", "to summarize your data"],
  ["https://pdpp.dev/purpose/financial_planning", "to help you plan your finances"],
  ["https://pdpp.dev/purpose/personal_ai_assistant", "to help its assistant answer your requests"],
  ["https://pdpp.dev/purpose/personal_assistant", "to help its assistant answer your requests"],
  ["https://pdpp.dev/purpose/personalization", "to personalize what it shows you"],
  ["https://pdpp.dev/purpose/recommendation", "to suggest things you might like"],
  ["https://pdpp.dev/purpose/research", "to conduct research"],
  ["assist.draft", "to write a draft for you"],
  ["assist.export", "to copy your data somewhere you can use it"],
  ["assist.review", "to review your data and flag things for you"],
  ["assist.search", "to find what you asked for"],
  ["assist.summarize", "to summarize your data"],
]);

/** The app's stated purpose, as its own claim. An unfamiliar code has no readable claim. */
export function approvalPurpose(app: string, description?: string | null, code?: string | null): string {
  const text = description?.trim().replace(/[.!?]$/u, "") || "";
  const phrase = purposePhrases.get(text) ?? (
    text && text !== code && !URL.canParse(text) && !/^(?:www\.|\/\/|\S+\.[a-z]{2,}(?:[/:?#]\S*)?$)/iu.test(text)
      ? text
      : purposePhrases.get(code?.trim() || text)
  );
  return phrase ? `${app} says this is for: ${phrase}.` : "";
}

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
