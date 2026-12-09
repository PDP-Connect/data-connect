// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords, formatCount } from "../text/plain-words.ts";
import { isFallbackConnectionLabel } from "./connector-display.ts";
import { humanizeFieldLabel } from "../record/field-label.ts";
import { isThisDeviceHost } from "./this-device-host.ts";

const APPROVAL_LANGUAGE = "en-US";

export const approvalLabels = {
  identity: "Who is asking",
  read: "What it can read",
  types: "Types of data",
  /** The way on from an approval page that has nothing left to decide. */
  home: "Go to Home",
  duration: "For how long",
  after: "After you allow",
  allow: "Allow",
  deny: "Don't allow",
  technical: "Technical details",
};

export const APPROVAL_SECTION_ORDER = ["identity", "duration", "after", "read"] as const;

export type ApprovalSection = (typeof APPROVAL_SECTION_ORDER)[number];

/** Assemble visible sections without changing their contents or decision controls. */
export function approvalSections<T>(sections: Record<ApprovalSection, T>): T[] {
  return APPROVAL_SECTION_ORDER.map(section => sections[section]);
}

export const unverifiedAppWarning =
  "Approve only if you started this yourself a moment ago.";

/** Under "What it can read" when the person chooses what to share. */
export const approvalPickerNote = "Anything you leave unticked stays private.";
export const approvalPickerNeedsSource = "Tick at least one data source.";

/** Under "What it can read" when a request is reviewed as asked (no choices). */
export const approvalReviewNote = "This request cannot be changed here. Allow it as asked, or don't allow it.";

/** Beside the tick the person sets before allowing a reviewed decision. */
export const approvalConfirmation = "This is what I want to share.";
/** Beside a greyed Allow while the confirmation above it is not ticked. */
export const approvalConfirmFirst = "Tick the box above first.";
/** Why Allow is greyed while a date limit is not a real range: a start after its end, or not a whole date. */
export const approvalCheckDates = "Check the dates you limited.";
/** The server's answer to an approval sent without the person's confirmation: nothing was approved. */
export const approvalNeedsConfirmation = "Nothing was shared. Confirm that this is what you want to share, then allow again.";

export interface ConnectionAccount {
  id: string;
  service: string;
  serviceName?: string | null | undefined;
  displayName?: string | null | undefined;
  accountIdentity?: string | null | undefined;
  addedAt?: string | null | undefined;
  firstSeenAt?: string | null | undefined;
}

const addedDateFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});

function accountTime(value: string | null | undefined): number | null {
  const timestamp = value ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? timestamp : null;
}

function accountText(value: string | null | undefined, id: string): string {
  const text = value?.trim() ?? "";
  const tail = id.length >= 8 ? id.slice(-8) : id;
  if (!text || URL.canParse(text) || /^cin_/iu.test(text)) return "";
  const hasIdentifier = id && text.split(" · ").some(part =>
    part === id || part === tail || part === `Account ${id}` || part === `Account ending in ${tail}`
  );
  return hasIdentifier ? "" : text;
}

export function statedConnectionAccount(account: ConnectionAccount): string {
  const identity = accountText(account.accountIdentity, account.id);
  if (identity) return identity;

  const saved = accountText(account.displayName, account.id);
  if (saved && !isFallbackConnectionLabel({ connectorId: account.service, displayName: saved, name: account.serviceName ?? null })) {
    const prefix = saved.match(/^(.+?)\s*(?:·|-)\s*(.*)$/u);
    if (prefix && isFallbackConnectionLabel({ connectorId: account.service, displayName: prefix[1] ?? null, name: account.serviceName ?? null })) {
      const accountName = accountText(prefix[2], account.id);
      if (accountName) return accountName;
    } else {
      return saved;
    }
  }

  return "";
}

function preferredAccountLabel(account: ConnectionAccount): string {
  const stated = statedConnectionAccount(account);
  if (stated) return stated;
  const date = accountTime(account.addedAt);
  return date === null ? "" : `added ${addedDateFormat.format(date)}`;
}

function accountOrder(a: ConnectionAccount, b: ConnectionAccount): number {
  const time = (row: ConnectionAccount) => accountTime(row.addedAt) ?? accountTime(row.firstSeenAt) ?? Infinity;
  return (time(a) - time(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

const labelKey = (label: string) => label.toLowerCase().replace(/\s+/gu, " ");

/** Assign captions before filtering the service’s inventory. Only the order uses the id. */
export function connectionAccountLabels(accounts: readonly ConnectionAccount[]): Map<string, string> {
  const services = new Map<string, Map<string, ConnectionAccount[]>>();
  const result = new Map<string, string>();
  for (const account of accounts) {
    if (result.has(account.id)) continue;
    const label = preferredAccountLabel(account);
    result.set(account.id, label);
    const groups = services.get(account.service) ?? new Map<string, ConnectionAccount[]>();
    services.set(account.service, groups);
    const key = labelKey(label);
    const matches = groups.get(key) ?? [];
    matches.push(account);
    groups.set(key, matches);
  }
  for (const groups of services.values()) {
    const used = new Set(groups.keys());
    for (const [key, matches] of groups) {
      if (matches.length < 2) continue;
      // Use one prefix for case or space variants of a saved label.
      matches.sort(accountOrder);
      const prefix = result.get(matches[0]!.id) ?? key;
      let next = 1;
      for (const account of matches) {
        let label: string;
        do {
          label = prefix ? `${prefix} · Account ${next++}` : `Account ${next++}`;
        } while (used.has(labelKey(label)));
        used.add(labelKey(label));
        result.set(account.id, label);
      }
    }
  }
  return result;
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

/**
 * The app's stated purpose, as its own claim. Its own words are quoted exactly as they came, punctuation included:
 * every page that shows the quote gets it from here and changes no word of it. A known purpose code is told in
 * DataConnect's words, still as what the app says. An unfamiliar code has no readable claim.
 */
export function approvalPurpose(app: string, description?: string | null, code?: string | null): string {
  const quoted = description?.trim() || "";
  const text = quoted.replace(/[.!?]$/u, "");
  const known = purposePhrases.get(text);
  if (!known && text && text !== code && !URL.canParse(text) && !/^(?:www\.|\/\/|\S+\.[a-z]{2,}(?:[/:?#]\S*)?$)/iu.test(text)) {
    return `${app} says: “${quoted}”`;
  }
  const phrase = known ?? purposePhrases.get(code?.trim() || text);
  return phrase ? `${app} says it wants your data ${phrase}.` : "";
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
  let target = sources[0] || "your data";
  if (sources.length > 1) {
    target = `data from ${countWords(sources.length, approvalSummaryWords.source, APPROVAL_LANGUAGE)}`;
  }
  return `${app} wants to read ${target}`;
}

export function approvalAllowed(app: string, source = "your data"): string {
  return `You allowed ${app} to read ${source}.`;
}

export function approvalRefused(app: string, byOwner = true): string {
  return byOwner ? `You didn't allow ${app}.` : `${app} was not given access.`;
}

/** The port a recorded host names, if any: "notes.example:80" → "80", "[2001:db8::1]:8443" → "8443". */
const RECORDED_HOST_PORT = /^(?:\[[^\]]*\]|[^:/]*):(\d+)$/u;

/**
 * Where an address is, for people: on this computer when it names this device (`isThisDeviceHost`, the
 * rule every gate uses), else its host name, with the port only when it is not the usual one. An address
 * may be an origin ("https://example.com:8443") or a host as a URL parser records it ("example.com:8443",
 * "[::1]"). An origin's scheme says which port is usual; a recorded host has already lost its usual port,
 * so any port it still names is said: "notes.example:80" came from https and "notes.example:443" from http.
 * Never a path or query: only the host and port are read. An address that does not parse is not shown: null.
 */
export function approvalPlace(address: string): { thisComputer: true } | { thisComputer: false; host: string } | null {
  const text = address.trim();
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(text);
  const url = URL.parse(hasScheme ? text : `http://${text}`);
  if (!url || !url.hostname) return null;
  if (isThisDeviceHost(url.hostname)) return { thisComputer: true };
  // Parsed as http, a recorded host's own ":80" would be dropped, so its port is read from its text.
  const port = hasScheme ? url.port : RECORDED_HOST_PORT.exec(text)?.[1] ?? "";
  return { thisComputer: false, host: port ? `${url.hostname}:${Number(port)}` : url.hostname };
}

/** Where this DataConnect is, beside its name at the top of an approval page. */
export function approvalServerPlace(address: string): string {
  const place = approvalPlace(address);
  if (!place) return "";
  return place.thisComputer ? "on this computer" : place.host;
}

export const unknownAppName = "An app that gave no name";
export const noAppAddress = "No address given";
/** What a request says when its own app details could not be read just now. */
export const couldNotCheckWhoIsAsking = "Could not check who is asking.";
/**
 * Where a request says to send the person after approving, when that place cannot be read as an address (the design
 * lead's words). The text as sent appears only under Technical details, as plain text: {@link unreadableReturnPlace}.
 */
export const unreadableAppAddress = "DataConnect can't tell where you go after you approve.";
/** The place a request names, as sent, when no sentence can say where it leads; null when a sentence can. */
export function unreadableReturnPlace(returnHost: string | null | undefined): string | null {
  return returnHost && returnHost !== "this computer" && !approvalPlace(returnHost) ? returnHost : null;
}
/** The same fact as a sentence, for the approval identity. Standalone Apps labels keep {@link noAppAddress}. */
const noAppAddressSentence = `${noAppAddress}.`;

function identityWords(title: string, address = "", warning = "") {
  const sentence = title.endsWith(".") ? title : `${title}.`;
  return { title, address, warning, summary: address ? `${sentence} ${address}` : sentence };
}

/**
 * Who is asking, from the facts one pending request carries. Every field says where it came from:
 * - `checked: false` means this request's own details could not be read just now, so nothing is claimed about it.
 * - `name` is only a name the app gave; none shows "An app that gave no name".
 * - `verifiedHost` is only the address of the identity document DataConnect fetched and checked.
 * - `returnHost` is only the address this request's own callback names, so it is never taken from the verified address.
 */
export function approvalIdentity({ name, verifiedHost, setUpOnServer, returnHost, checked = true }: {
  name?: string | null;
  verifiedHost?: string | null;
  setUpOnServer?: boolean;
  returnHost?: string | null;
  checked?: boolean;
}) {
  const label = approvalAppName(name, unknownAppName);
  if (!checked) return identityWords(couldNotCheckWhoIsAsking, "", unverifiedAppWarning);
  if (setUpOnServer) return identityWords(`${label} · set up on this server`);
  // A return address says where the browser goes next, not where the app runs. "this computer" is the stored place.
  const place = !returnHost ? null : returnHost === "this computer" ? { thisComputer: true as const } : approvalPlace(returnHost);
  const address = !returnHost ? noAppAddressSentence : !place ? unreadableAppAddress
    : place.thisComputer ? "After you approve, you come back to this computer." : `After you approve, you go back to ${place.host}.`;
  if (verifiedHost) {
    // A distinct callback is relevant even when the app proved its identity.
    return identityWords(`${label} · verified at ${verifiedHost}`, returnHost && returnHost !== verifiedHost ? address : "");
  }
  return identityWords(label === unknownAppName ? `${unknownAppName}.` : `Says it is ${label}.`, address, unverifiedAppWarning);
}

export function appConnectionsLine(count: number): string {
  return countWords(count, { one: "connection", other: "connections" }, "en-US");
}

export function localAppName(name: string): string {
  return `${name} on this computer`;
}

export function appNameSharedLine(name: string): string {
  return `Another app also calls itself ${name}.`;
}

function connectedAppAddress(host: string): string {
  return `Connected through ${host}`;
}

export function connectedAppIdentity(verifiedHost: string | null, place: string | null, count: number): string {
  if (verifiedHost) return `${connectedAppAddress(verifiedHost)} · verified`;
  const connections = count > 1 ? appConnectionsLine(count) : "";
  if (place === "this computer") return connections;
  return place ? [connectedAppAddress(place), connections].filter(Boolean).join(" · ") : noAppAddress;
}

/**
 * What a saved app's page says about it. A saved app has no request in flight, so it never says where a sign-in goes
 * now: only what DataConnect checked, and whether its registration names one place to return to.
 */
export function appIdentityDescription({ verifiedHost, place, grouped, returnsToVerifiedOrigin, nameGiven = true }: {
  verifiedHost: string | null;
  place: string | null;
  grouped: boolean;
  returnsToVerifiedOrigin: boolean;
  /** False when the name shown was made from the app's address, not given by the app. */
  nameGiven?: boolean;
}): string {
  if (verifiedHost) return `DataConnect checked this app’s details at ${verifiedHost}.`;
  const remove = "If you don't recognize it, remove its access.";
  const named = nameGiven ? "This app gave its own name." : "This app gave no name.";
  if (place === "this computer") {
    const localRemove = grouped ? "If you don't recognize a connection, remove it below." : remove;
    return `${named} It is registered to return to this computer. ${localRemove}`;
  }
  if (!place) return `${named.replace(/\.$/u, "")} and no address. ${remove}`;
  const address = `It is registered to return to ${place}.`;
  return returnsToVerifiedOrigin ? address : `${named} ${address} ${remove}`;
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

const HOSTED_SINGLE_USE_HOURS = 24;
export const HOSTED_SINGLE_USE_TTL_MS = HOSTED_SINGLE_USE_HOURS * 60 * 60 * 1000;
export const approvalHostedSingleUseLabel = `${HOSTED_SINGLE_USE_HOURS} hours`;

/**
 * The four lengths every approval page offers, in the order they are shown.
 * The console page and the server-drawn page both read their words from here.
 */
export const approvalDurationChoiceLabels = {
  "24h": approvalHostedSingleUseLabel,
  "90d": "90 days",
  "1y": "1 year",
  never: "Until I remove it",
} as const;

export const approvalDurationWords = {
  ongoing: "Until you remove it.",
  pending: "The end date will be shown when you review this request.",
  dated: "Until",
  unknown: "Access duration is not known yet.",
};

export function approvalDuration(mode: unknown, expiresAt?: string | null): string {
  if (expiresAt) {
    return `${approvalDurationWords.dated} ${approvalDate(expiresAt)}.`;
  }
  if (mode === "single_use") return approvalDurationWords.pending;
  if (mode === "continuous") {
    return expiresAt === undefined ? approvalDurationWords.pending : approvalDurationWords.ongoing;
  }
  return approvalDurationWords.unknown;
}

/** The words the Allow bar's summary line is built from, so a page that updates it as the owner ticks can say the same. */
export const approvalSummaryWords = {
  separator: " · ",
  source: { one: "data source", other: "data sources" },
} as const;

/** The person's clock for {@link approvalEnd}. Without a zone or offset the runtime's own zone is used. */
export interface ApprovalClock {
  now?: number;
  /** An IANA zone name ("America/Chicago"). */
  timeZone?: string;
  /** Minutes east of UTC, for a person whose zone name is not known. */
  offsetMinutes?: number;
  /** Include the exact cutoff time even when it is more than two days away. */
  includeTime?: boolean;
}

/**
 * When access ends, as one phrase, for every page that says it (the Allow bar, the sentence under the lengths,
 * the app's page): "until 3 Mar 2027"; "until you remove it" for no end; "until 4 Dec, 14:05" under two days
 * away. The date is the person's own: pass their zone. `end` is an instant (ISO string or milliseconds), or null
 * for no end; anything unreadable gives "".
 *
 * Self-contained on purpose (no outside names, no inner functions): the server-drawn page, which has no bundler,
 * puts this function's source into its script.
 */
export function approvalEnd(end: string | number | null | undefined, clock: ApprovalClock = {}): string {
  if (end === null) return "until you remove it";
  const endMs = typeof end === "number" ? end : Date.parse(end ?? "");
  if (!Number.isFinite(endMs)) return "";
  const now = clock.now ?? Date.now();
  const offset = clock.timeZone === undefined && typeof clock.offsetMinutes === "number" ? clock.offsetMinutes : null;
  const soon = endMs - now < 2 * 24 * 60 * 60 * 1000;
  const showTime = soon || clock.includeTime === true;
  const shown = new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    ...(showTime ? { hour: "2-digit", hourCycle: "h23", minute: "2-digit" } : {}),
    ...(!soon || clock.includeTime === true ? { year: "numeric" } : {}),
    ...(offset === null ? (clock.timeZone === undefined ? {} : { timeZone: clock.timeZone }) : { timeZone: "UTC" }),
  } as Intl.DateTimeFormatOptions).format(new Date(offset === null ? endMs : endMs + offset * 60_000));
  return `until ${shown}`;
}

/** {@link approvalEnd} as a sentence: "Until 3 Mar 2027." */
export function approvalEndSentence(end: string | number | null | undefined, clock: ApprovalClock = {}): string {
  const phrase = approvalEnd(end, clock);
  return phrase ? `${phrase.replace(/^./u, letter => letter.toUpperCase())}.` : "";
}

/**
 * What the Allow bar says for each length on the "For how long" list when the person's zone is not known and a
 * date could be a day off: the length ("2 data sources · for 90 days").
 */
export const approvalDurationChoiceLength: Record<keyof typeof approvalDurationChoiceLabels, string> = {
  "24h": `for ${approvalHostedSingleUseLabel}`,
  "90d": `for ${approvalDurationChoiceLabels["90d"]}`,
  "1y": `for ${approvalDurationChoiceLabels["1y"]}`,
  never: "until you remove it",
};

/**
 * Does the Allow bar stay pinned to the window? Only while the pinned region (the bar and whatever sits under
 * it) takes no more than a third of the window's height; taller than that, the bar follows the end of the page
 * instead, so the terms above it keep the screen and both buttons stay reachable by scrolling, at any size or
 * zoom. The console page and the server-drawn page both ask this one question.
 *
 * Self-contained on purpose, like {@link approvalEnd}: the server-drawn page puts this function's source into its script.
 */
export function approvalBarPinned(regionHeight: number, viewportHeight: number): boolean {
  return regionHeight * 3 <= viewportHeight;
}

/**
 * The Allow bar's one summary line: "2 data sources · until 27 Feb 2027".
 * `duration` is an approvalDuration or approvalEndSentence sentence ("Until 27 Feb 2027.").
 */
export function approvalSummaryLine(count: number, duration: string): string {
  const sources = countWords(count, approvalSummaryWords.source, APPROVAL_LANGUAGE);
  // An end that is not known yet is said under "For how long", not squeezed into this line.
  if (duration === approvalDurationWords.pending || duration === approvalDurationWords.unknown) {
    return sources;
  }
  return `${sources}${approvalSummaryWords.separator}${duration.replace(/\.$/u, "").replace(/^./u, letter => letter.toLowerCase())}`;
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
  return `All ${formatCount(count, APPROVAL_LANGUAGE)} types of data this source offers today. Types it adds later are not included.`;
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
    limits.push(`Only ${countWords(selection.resources.length, { one: "specific record", other: "specific records" }, APPROVAL_LANGUAGE)}.`);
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
