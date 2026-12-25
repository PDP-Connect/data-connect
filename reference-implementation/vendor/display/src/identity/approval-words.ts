// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countForm, countWords, formatCount } from "../text/plain-words.ts";
import { productNouns } from "../text/product-words.ts";
import { isFallbackConnectionLabel } from "./connector-display.ts";
import { shortestAccountLabel } from "./source-presentation-name.ts";
import { humanizeFieldLabel } from "../record/field-label.ts";
import { isThisDeviceHost } from "./this-device-host.ts";
import { personDate, TIME_NOT_AVAILABLE } from "../time/date-words.ts";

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
  deny: "Don’t allow",
  technical: "Technical details",
  /** The page for a request that is gone, or could not be read: the AS answers one way for all of them. */
  requestUnavailable: "This request couldn’t be loaded.",
  /** Why it is gone. The answer may have been yes, so no page about a request that is gone says that nothing was shared. */
  requestGone: "It expired or was already answered.",
  reconnectFromApp: "Go back to the app and connect again.",
};

export const APPROVAL_SECTION_ORDER = ["identity", "duration", "after", "read"] as const;

export type ApprovalSection = (typeof APPROVAL_SECTION_ORDER)[number];

/** Assemble visible sections without changing their contents or decision controls. */
export function approvalSections<T>(sections: Record<ApprovalSection, T>): T[] {
  return APPROVAL_SECTION_ORDER.map(section => sections[section]);
}

/**
 * The foot of every approval page, top to bottom: Technical details, the summary line, the person's tick, the reason
 * Allow is off (only while it is), then the two actions. One list orders the foot of the page the app's request opens,
 * the page that shows the reviewed decision, the picker and the console's review.
 */
export const APPROVAL_FOOT_ORDER = ["technical", "summary", "confirmation", "reason", "actions"] as const;

export type ApprovalFootPart = (typeof APPROVAL_FOOT_ORDER)[number];

/** The first part that belongs to the Allow bar; the parts above it end the scrolling page. */
const APPROVAL_FOOT_BAR_STARTS_AT: ApprovalFootPart = "summary";

/** Assemble the foot in its one order: `page` is read above the Allow bar, `bar` is the Allow bar itself. */
export function approvalFoot<T>(parts: Record<ApprovalFootPart, T>): { page: T[]; bar: T[] } {
  const ordered = APPROVAL_FOOT_ORDER.map(part => parts[part]);
  const split = APPROVAL_FOOT_ORDER.indexOf(APPROVAL_FOOT_BAR_STARTS_AT);
  return { bar: ordered.slice(split), page: ordered.slice(0, split) };
}

export const unverifiedAppWarning =
  "Approve only if you started this yourself a moment ago.";

/** Under "What it can read" when the person chooses what to share. */
export const approvalPickerNote = "Anything you leave unticked stays private.";
export const approvalPickerNeedsSource = "Tick at least one data source.";

/** Under "What it can read" on a page without choices: a request as asked, or what the person chose before. */
export const approvalReviewNote = "Allow all of this, or don’t allow it.";
/** The same place when the owner may leave some of the request out. */
export const approvalNarrowNote = "Allow this as asked, or narrow it below to share less.";
/** Why Allow is greyed while every type of data is unticked. */
export const approvalNeedsType = "Keep at least one type of data.";
export const approvalHeldDataLabel = "What happens to data it has read";

/** Beside the tick the person sets before allowing a reviewed decision. */
export const approvalConfirmation = "This is what I want to share.";
/** Beside a greyed Allow while the confirmation above it is not ticked. */
export const approvalConfirmFirst = "Tick the box above first.";
/** Why Allow is greyed while a date limit is not a real range: a start after its end, or not a whole date. */
export const approvalCheckDates = "Check the dates you limited.";
/** The server's answer to an approval sent without the person's confirmation: nothing was approved. */
export const approvalNeedsConfirmation = "Nothing was shared. Confirm that this is what you want to share, then allow again.";
/** When Allow is pressed on a page drawn before the person's data sources changed: nothing was approved. */
export const approvalPageChanged = "Your data sources changed while this page was open. Go back to the app and connect again. Nothing was shared.";
/** The result of sending the decision is unknown, so the requester needs to start again. */
export const approvalSubmissionInterrupted = "This request could not be completed.";
export const approvalTryAgainFromApp = "Go back to the app that asked and try again.";
export const approvalSubmissionRetry = `${approvalSubmissionInterrupted} Try again.`;
/** When an approval could not be finished for a reason the person cannot act on: nothing was approved. */
export const approvalNotCompleted = `${approvalSubmissionInterrupted} Nothing was shared.`;

export interface ConnectionAccount {
  id: string;
  service: string;
  serviceName?: string | null | undefined;
  displayName?: string | null | undefined;
  accountIdentity?: string | null | undefined;
  addedAt?: string | null | undefined;
  firstSeenAt?: string | null | undefined;
  /**
   * Records saved from a data source that was removed. Its date is not when anything was added and it is no second
   * account, so it is named only by the account it stated, and it never numbers a live account of the same name.
   */
  archived?: boolean | undefined;
}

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
    if (account.archived) {
      result.set(account.id, statedConnectionAccount(account));
      continue;
    }
    const label = statedConnectionAccount(account);
    result.set(account.id, label);
    const groups = services.get(account.service) ?? new Map<string, ConnectionAccount[]>();
    services.set(account.service, groups);
    const key = labelKey(label);
    const matches = groups.get(key) ?? [];
    matches.push(account);
    groups.set(key, matches);
  }
  // A joined account label keeps both parts only when neither part alone tells
  // two accounts of the service apart; a list with room then shows the shorter
  // form on its second line, as the Data sources page does.
  const statedLabels = new Map(result);
  for (const account of accounts) {
    if (account.archived) continue;
    const label = statedLabels.get(account.id) ?? "";
    if (!label) continue;
    const siblings = accounts
      .filter(other => other.id !== account.id && other.service === account.service && !other.archived)
      .map(other => statedLabels.get(other.id) ?? "")
      .filter(Boolean);
    result.set(account.id, shortestAccountLabel(label, siblings));
  }
  // Shortening can make two labels read the same; regroup before numbering.
  for (const [service, groups] of services) {
    groups.clear();
    for (const account of accounts) {
      if (account.archived || account.service !== service) continue;
      const key = labelKey(result.get(account.id) ?? "");
      const matches = groups.get(key) ?? [];
      matches.push(account);
      groups.set(key, matches);
    }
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

/** The withdrawn code names training but carries no permission for it (Core section 6), so the page says so. */
const TRAINING_PURPOSE = "https://pdpp.dev/purpose/ai_training";
const noTrainingPermission = " Allowing this does not give it permission to train AI models on your data.";

/**
 * The app's stated purpose, as its own claim. Its own words are quoted exactly as they came, punctuation included:
 * every page that shows the quote gets it from here and changes no word of it. A known purpose code is told in
 * DataConnect's words, still as what the app says. An unfamiliar code has no readable claim.
 */
export function approvalPurpose(app: string, description?: string | null, code?: string | null): string {
  const quoted = description?.trim() || "";
  const limit = [quoted, code?.trim()].includes(TRAINING_PURPOSE) ? noTrainingPermission : "";
  const text = quoted.replace(/[.!?]$/u, "");
  const known = purposePhrases.get(text);
  if (!known && text && text !== code && !URL.canParse(text) && !/^(?:www\.|\/\/|\S+\.[a-z]{2,}(?:[/:?#]\S*)?$)/iu.test(text)) {
    return `${app} says: “${quoted}”${limit && text === quoted ? "." : ""}${limit}`;
  }
  const phrase = known ?? purposePhrases.get(code?.trim() || text);
  return phrase ? `${app} says it wants your data ${phrase}.${limit}` : "";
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

/**
 * Whether DataConnect itself vouches for who is asking: the request was checked, and the app is either set up on this
 * server or proved the address of its identity document. Every page that names an app takes this one answer, with the
 * same inputs it gives {@link approvalIdentity}, so the headline and the identity section cannot disagree.
 */
export function approvalNameVouched({ verifiedHost, setUpOnServer, checked = true }: {
  verifiedHost?: string | null;
  setUpOnServer?: boolean;
  checked?: boolean;
}): boolean {
  return checked && (setUpOnServer === true || Boolean(verifiedHost));
}

/**
 * The name an approval headline may use. A name the app gave about itself is never a headline DataConnect asserts:
 * it is returned only when {@link approvalNameVouched} holds, so an app that proved nothing (or whose request could not
 * be checked) is "An app", and its claimed name stays in the identity section as "Says it is <name>."
 */
export function approvalHeadlineName(input: {
  name?: string | null;
  verifiedHost?: string | null;
  setUpOnServer?: boolean;
  checked?: boolean;
}): string | null {
  return approvalNameVouched(input) ? input.name ?? null : null;
}

/**
 * How a sentence refers to the app. Sentences that say what the app may do, keep or has done name it only when
 * {@link approvalHeadlineName} returned a name, so they never repeat a name the headline left out. Without one the
 * sentence says "this app" ("This app" where it starts the sentence).
 */
export function approvalSentenceName(vouched: string | null | undefined, position: "start" | "middle" = "start"): string {
  const name = vouched?.trim();
  if (name && name !== unknownAppName) return approvalAppName(name, "");
  return position === "start" ? "This app" : "this app";
}

/**
 * The headline of every approval page. The name an app gave is never stated as a fact here: pass the result of
 * {@link approvalHeadlineName}, which is no name unless DataConnect vouches for it, and the headline says "An app".
 * Who the app says it is goes under the headline.
 */
export function approvalHeadline(name: string | null | undefined, sources: readonly string[]): string {
  const given = name?.trim();
  const app = given && given !== unknownAppName ? approvalAppName(given, "") : "An app";
  let target = sources[0] || "your data";
  if (sources.length > 1) {
    target = `data from ${countWords(sources.length, approvalSummaryWords.source, APPROVAL_LANGUAGE)}`;
  }
  return `${app} wants to read ${target}`;
}

/** A finished review names the service if it can. The data-source count belongs in the decision bar. */
export function approvalReviewHeadline(name: string | null | undefined, sources: readonly string[]): string {
  const services = [...new Set(sources)];
  return approvalHeadline(name, services.length === 1 ? services : []);
}

export function approvalAllowed(app: string, source = "your data"): string {
  return `You allowed ${app} to read ${source}.`;
}

export function approvalRefused(app: string, byOwner = true): string {
  return byOwner ? `You didn’t allow ${app}.` : `${app} was not given access.`;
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
/** Beside the address an approved app sends the person back to, in technical details. */
export const approvalReturnsTo = "Returns to";
/** Where the person goes after approving, when this request's app details could not be read. */
export const returnAddressUnreadable = "DataConnect can’t tell where you go after you approve.";
/** Why who is asking was not checked, for technical details. A failed check and an impossible one read the same. */
export const couldNotCheckWhy = "This request’s app details could not be read, so who is asking was not checked.";
/** The place a request names, as sent, when no sentence can say where it leads; null when a sentence can. */
export function unreadableReturnPlace(returnHost: string | null | undefined): string | null {
  return returnHost && returnHost !== "this computer" && !approvalPlace(returnHost) ? returnHost : null;
}
/** The same fact as a sentence, for the approval identity. Standalone Apps labels keep {@link noAppAddress}. */
const noAppAddressSentence = `${noAppAddress}.`;

/** What the app says it is: only the name it gave, never stated as a fact. None given reads "An app that gave no name." */
export function saysItIs(name?: string | null): string {
  const label = approvalAppName(name, unknownAppName);
  return label === unknownAppName ? `${unknownAppName}.` : `Says it is ${label}.`;
}

function identityWords(title: string, address = "", warning = "") {
  const sentence = title.endsWith(".") ? title : `${title}.`;
  return { title, address, warning, summary: address ? `${sentence} ${address}` : sentence };
}

/**
 * Who is asking, from the facts one pending request carries. Every field says where it came from:
 * - `checked: false` means this request's own details could not be read, so nothing is claimed about it.
 * - `name` is only a name the app gave; none shows "An app that gave no name" and `clientId`, the ID the app signs in with (Core §6).
 * - `verifiedHost` is only the address of the identity document DataConnect fetched and checked.
 * - `returnHost` is only the address this request's own callback names, so it is never taken from the verified address.
 */
export function approvalIdentity({ name, clientId, verifiedHost, setUpOnServer, returnHost, checked = true }: {
  name?: string | null;
  clientId?: string | null;
  verifiedHost?: string | null;
  setUpOnServer?: boolean;
  returnHost?: string | null;
  checked?: boolean;
}) {
  const unnamed = clientId ? `${unknownAppName}, with the ID ${clientId}` : unknownAppName;
  const label = name?.trim() ? approvalAppName(name, unknownAppName) : unnamed;
  const claim = label === unnamed ? `${unnamed}.` : saysItIs(name);
  // Nothing was read for this request, so no address is claimed; the name is only what the request said.
  if (!checked) {
    return identityWords(claim, returnAddressUnreadable, unverifiedAppWarning);
  }
  // A return address says where the browser goes next, not where the app runs. "this computer" is the stored place.
  const place = !returnHost ? null : returnHost === "this computer" ? { thisComputer: true as const } : approvalPlace(returnHost);
  const address = !returnHost ? noAppAddressSentence : !place ? returnAddressUnreadable
    : place.thisComputer ? "After you approve, you come back to this computer." : `After you approve, you go back to ${place.host}.`;
  if (setUpOnServer) return identityWords(`${label} · set up on this server`, returnHost ? address : "");
  if (verifiedHost) {
    // A distinct callback is relevant even when the app proved its identity.
    return identityWords(`${label} · verified at ${verifiedHost}`, returnHost && returnHost !== verifiedHost ? address : "");
  }
  return identityWords(claim, address, unverifiedAppWarning);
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

function registeredAppReturn(host: string): string {
  return host === "this computer"
    ? "When you approved it, it went back to an address on this computer."
    : `When you approved it, it went back to ${host}.`;
}

/**
 * What a saved app's page says about it. A saved app has no request in flight, so it never says where a sign-in goes
 * now: only what DataConnect checked, and whether its registration names one place to return to.
 */
export function appIdentityDescription({ verifiedHost, place, registeredReturnHost, grouped, returnsToVerifiedOrigin, nameGiven = true }: {
  verifiedHost: string | null;
  place: string | null;
  /** The single place named by the app's registered web callbacks, not its verified identity address. */
  registeredReturnHost?: string | null;
  grouped: boolean;
  returnsToVerifiedOrigin: boolean;
  /** False when the name shown was made from the app's address, not given by the app. */
  nameGiven?: boolean;
}): string {
  if (verifiedHost) {
    const checked = `DataConnect checked this app’s details at ${verifiedHost}.`;
    return registeredReturnHost ? `${checked} ${registeredAppReturn(registeredReturnHost)}` : checked;
  }
  const remove = "If you don’t recognize it, remove its access.";
  const named = nameGiven ? "This app gave its own name." : "This app gave no name.";
  if (place === "this computer") {
    const localRemove = grouped ? "If you don’t recognize a connection, remove it below." : remove;
    return `${named} ${registeredAppReturn("this computer")} ${localRemove}`;
  }
  if (!place) return `${named.replace(/\.$/u, "")} and no address. ${remove}`;
  const address = registeredAppReturn(place);
  return returnsToVerifiedOrigin ? address : `${named} ${address} ${remove}`;
}

// The year is always written: "now" is the start of 1970, so no stored date is in the current year.
function approvalDate(value: string): string {
  const written = personDate(value, "UTC", "en-US", 0);
  return written === TIME_NOT_AVAILABLE ? value : written;
}

const HOSTED_SINGLE_USE_HOURS = 24;
export const HOSTED_SINGLE_USE_TTL_MS = HOSTED_SINGLE_USE_HOURS * 60 * 60 * 1000;
export const approvalHostedSingleUseLabel = `${HOSTED_SINGLE_USE_HOURS} hours`;

/**
 * The five lengths every approval page offers, in the order they are shown; "custom" ends on a date the person picks.
 * The console page and the server-drawn page both read their words from here.
 */
export const approvalDurationChoiceLabels = {
  "24h": approvalHostedSingleUseLabel,
  "90d": "90 days",
  "1y": "1 year",
  never: "Until I remove it",
  custom: "Pick a date",
} as const;

/**
 * The label of the date field shown with "Pick a date". With scripts the page sends the person's time zone and the
 * day ends there; without them the day ends in UTC, and the label says so.
 */
export const approvalEndDateLabel = "End date";
export const approvalEndDateLabelUtc = "End date (UTC)";
/** Why Allow is greyed while "Pick a date" is chosen without a date the server accepts. */
export const approvalChooseEndDate = "Choose an end date first.";
/** The line under "Pick a date" once a day is picked: the field holds the date, so the line does not repeat it. */
export const approvalCustomEndLine = "Access ends at the end of that day.";

export const approvalDurationWords = {
  ongoing: "Until you remove it.",
  pending: "The end date will be shown when you review this request.",
  dated: "Until",
  unknown: "The end date is not known yet.",
};

/**
 * What a request for one-time access says beside its end date, so it does not read as ongoing access that ends that day.
 * Ongoing access is what the end date already says, so it adds nothing.
 */
export const approvalOneTimeAccess = "One-time access: this app gets one short time to read.";

/** The one-time sentence for a single-use request, "" for any other. */
export function approvalAccessMode(mode: unknown): string {
  return mode === "single_use" ? approvalOneTimeAccess : "";
}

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
  source: productNouns.dataSource,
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
  /** The person's language for the date and time ("en-GB"); the approval pages' own words use "en-US". */
  language?: string;
}

/**
 * When access ends, as one phrase, for every page that says it (the Allow bar, the sentence under the lengths,
 * the app's page): "until Mar 3, 2027"; "until you remove it" for no end; "until Dec 4, 2:05 PM" under two days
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
  const shown = new Intl.DateTimeFormat(clock.language ?? "en-US", {
    day: "numeric",
    month: "short",
    ...(showTime ? { hour: "numeric", minute: "2-digit" } : {}),
    ...(!soon || clock.includeTime === true ? { year: "numeric" } : {}),
    ...(offset === null ? (clock.timeZone === undefined ? {} : { timeZone: clock.timeZone }) : { timeZone: "UTC" }),
  } as Intl.DateTimeFormatOptions).format(new Date(offset === null ? endMs : endMs + offset * 60_000));
  // A date never breaks across lines (the summary above Allow, on a phone): its spaces do not break.
  return `until ${shown.replace(/ /gu, "\u00a0")}`;
}

/**
 * What a picked end day says on every approval page before you allow: "Until the end of Dec 9, 2026." when the
 * day ends in the person's own time zone, "Until the end of Dec 9, 2026, UTC time." when the page sent no zone and
 * the day ends in UTC. `day` is `YYYY-MM-DD`; a day not on the calendar gives "".
 *
 * Self-contained on purpose (no outside names, no inner functions): the server-drawn page puts this function's
 * source into its script.
 */
export function approvalEndOfDay(day: string, inUtc: boolean): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(day);
  if (!match) return "";
  const shown = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (!Number.isFinite(shown.getTime()) || shown.toISOString().slice(0, 10) !== day) return "";
  const date = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", timeZone: "UTC", year: "numeric" }).format(shown);
  return `Until the end of ${date.replace(/ /gu, "\u00a0")}${inUtc ? ", UTC time" : ""}.`;
}

/**
 * The browser's named time zone, the way the server accepts one; "" when it has none (a picked day then ends in UTC).
 * Both approval pages read the zone through this one function, when the page shows the end and again when the person
 * presses Allow, so a zone that changed unseen is never sent with a day the person saw in another zone.
 *
 * Self-contained on purpose: the server-drawn page puts this function's source into its script.
 */
export function approvalBrowserZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    if (zone.length > 128 || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(zone)) return "";
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return "";
  }
}

/** Said when Allow was pressed after the time zone changed: the page now shows the end in the new zone. */
export const approvalZoneChanged = "Your time zone changed. Check when access ends, then press Allow again.";

/**
 * The days "Pick a date" accepts, as `YYYY-MM-DD` in `timeZone`: from today there (the day still has time left)
 * through the last day that ends within `maxDays` of `nowMs`. The date field's bounds and the server's check both
 * come from this one function, so the field never offers a day the server refuses, or the reverse.
 *
 * Self-contained on purpose (no outside names, no inner functions): the server-drawn page puts this function's
 * source into its script, where the person's zone is known.
 */
export function approvalEndDayBounds(nowMs: number, timeZone: string, maxDays: number): { min: string; max: string } {
  const format = new Intl.DateTimeFormat("en-US", { day: "2-digit", month: "2-digit", timeZone, year: "numeric" });
  const days: string[] = [];
  for (const ms of [nowMs, nowMs + maxDays * 86_400_000]) {
    let year = "";
    let month = "";
    let day = "";
    for (const part of format.formatToParts(new Date(ms))) {
      if (part.type === "year") year = part.value.padStart(4, "0");
      else if (part.type === "month") month = part.value;
      else if (part.type === "day") day = part.value;
    }
    days.push(`${year}-${month}-${day}`);
  }
  // The day that contains the limit ends after it, so the last day allowed is the one before it.
  const last = new Date(`${days[1]}T00:00:00.000Z`);
  last.setUTCDate(last.getUTCDate() - 1);
  return { min: days[0] ?? "", max: last.toISOString().slice(0, 10) };
}

/** Prefill "Pick a date" with the person's calendar day at the end of the default 90-day length. */
export function approvalEndDayPrefill(nowMs: number, timeZone: string): string {
  return approvalEndDayBounds(nowMs + 90 * 86_400_000, timeZone || "UTC", 0).min;
}

/** {@link approvalEnd} as a sentence: "Until Mar 3, 2027." */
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
  custom: "until the end of the day you pick (UTC)",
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
 * The Allow bar's one summary line: "2 data sources · until Feb 27, 2027".
 * `duration` is an approvalDuration or approvalEndSentence sentence ("Until Feb 27, 2027.").
 */
export function approvalSummaryLine(
  count: number,
  duration: string,
  // The server can pass pre-rendered words to this same function in the hosted picker script.
  copy = {
    sources: countWords(count, approvalSummaryWords.source, APPROVAL_LANGUAGE),
    separator: approvalSummaryWords.separator,
    pending: approvalDurationWords.pending,
    unknown: approvalDurationWords.unknown,
  },
): string {
  // An end that is not known yet is said under "For how long", not squeezed into this line.
  if (!duration || duration === copy.pending || duration === copy.unknown) {
    return copy.sources;
  }
  return `${copy.sources}${copy.separator}${duration.replace(/\.$/u, "").replace(/^./u, letter => letter.toLowerCase())}`;
}

export function approvalCopies(app: string): string {
  return `Removing access stops new reads. ${app} may keep what it has already read.`;
}

/** The name of several apps at once, at the start of a sentence. */
export const approvalEachApp = "Each app";

/** "This app" and "Each app" start a sentence; inside one they are "this app" and "each app". A name stays as it is. */
function approvalMiddleName(clientName: string): string {
  return clientName === approvalEachApp || clientName === approvalSentenceName(null)
    ? `${clientName.slice(0, 1).toLowerCase()}${clientName.slice(1)}`
    : clientName;
}

/** Core §6:1284-1299. This server issues ordinary grants without processing permission. */
export function approvalHeldDataDisclosure(clientName: string, retentionSentence = "") {
  const middleName = approvalMiddleName(clientName);
  return {
    summary: [
      // §6:1288,1290: held data and the absence of a stated retention ceiling.
      `${approvalCopies(clientName)}${retentionSentence ? ` ${retentionSentence}` : ""}`,
      // §6:1284: independent recipients differ from processors; this is a duty, not prevention.
      `${clientName} is not allowed to pass your data to anyone else, apart from services working on its behalf. This is a rule it agrees to; DataConnect cannot prevent it.`,
    ],
    details: [
      // §6:1288,1291.
      `${clientName} may keep using data it received for the approved purpose after access ends. You can ask it to delete that data at any time.`,
      // §6:1292: reconciliation attempts and retries, not successful delivery.
      `${clientName} learns of a deletion request made here only when it next gets an answer from this server. While running, it checks at least once a day and retries hourly after a failure, or at least daily during a long outage.`,
      // §6:1293.
      `${clientName} may fail to get an answer when it checks. There is no maximum delay before it learns of your request.`,
      // §6:1294.
      `${clientName} does not check while it is not running. It learns of your request only when it next runs and gets an answer.`,
      // §6:1295.
      `If this server stops answering for good and no time limit was stated, ${middleName} may keep and use the data for the approved purpose indefinitely.`,
      // §6:1297; §7 Erasure: complete scope and all three stated exclusions plus legal retention.
      `Deleting data from ${middleName} covers everything it received, what it derives from it, processors’ copies and backups. Exceptions cover legally required copies (only for that obligation); parameters learned under valid processing permission; data made non-identifiable before deletion took effect; and independently acquired copies it may still keep under another approval.`,
      // §6:1298.
      `${clientName} must still follow any stated time limit for keeping data. You can decline access if no limit is stated.`,
      // §6:1299. Conditional because the server cannot know whether an app offers deletion.
      `If ${middleName} offers deletion, choosing it there binds it at once as an instruction. This is not instant physical deletion.`,
    ],
  };
}

/** The choice a person makes when they end an app's access. Neither answer is chosen for them. */
export const approvalEndingWords = {
  question: (app: string) => `What happens to the data ${approvalMiddleName(app)} already has?`,
  kept: (app: string) => `You let ${approvalMiddleName(app)} keep the data it already has.`,
  askToDelete: (app: string) => `Ask ${approvalMiddleName(app)} to delete it`,
  keep: "Let it keep the data",
  delete: "Ask it to delete the data",
} as const;

/**
 * What each answer does, in one line under it. The full terms of the answer the person picks follow it
 * ({@link approvalEndingTerms}). `reads` says what the app can no longer read; null when it still reads through other
 * access. `leftOutBy` names the narrower access that remains or replaces this one, because the answer also covers what
 * that access leaves out (Core §7, narrowing). `stays` names the approved access the app keeps: it may keep a copy that
 * access still allows (Core §7 Erasure, scope). `readsAgainThrough` names full access, which is no grant and so allows
 * no copy to be kept, but lets the app read the same data again.
 */
export function approvalEndingLines({
  reads = "It can’t read anything new.",
  leftOutBy,
  stays = leftOutBy,
  readsAgainThrough,
}: { reads?: string | null; leftOutBy?: string; stays?: string; readsAgainThrough?: string } = {}): { keep: string; delete: string } {
  const leftOut = leftOutBy ? `, also data ${leftOutBy} leaves out,` : "";
  const after = [
    stays ? ` It can still read and keep what ${stays} covers.` : "",
    readsAgainThrough ? ` It can read the same data again through ${readsAgainThrough}.` : "",
  ].join("");
  return {
    keep: `${reads ? `${reads} ` : ""}It may keep what it has${leftOut} and use it only for what you allowed.`,
    delete: `It must delete it${leftOut} within 30 days of getting your request. DataConnect can’t check that it did.${after}`,
  };
}

/** Why access ended, from what the server recorded. An ending from before it recorded who did it says so. */
export function approvalEndingReason(
  cause: "owner" | "client" | "server" | "expired" | null,
  clientName?: string | null,
  serverReason?: "client_security_changed" | "person_access_ended" | "approval_not_completed" | null,
): string {
  switch (cause) {
    case "owner":
      return "You ended this access.";
    case "client":
      return `${approvalSentenceName(clientName ?? null)} ended this access.`;
    case "server":
      switch (serverReason) {
        case "client_security_changed":
          return `This server ended this access because ${approvalSentenceName(clientName, "middle")} changed its security details, such as its keys or return addresses.`;
        case "person_access_ended":
          return "This server ended this access because the person it belonged to no longer has access to this server.";
        case "approval_not_completed":
          return "This server ended this access because the approval could not be completed.";
        default:
          return "This server ended this access. It did not record why.";
      }
    case "expired":
      return "This access reached its end date.";
    default:
      return "This access was ended. This server did not record why.";
  }
}

function approvalDeletionNotice(clientName: string) {
  const middleName = approvalMiddleName(clientName);
  return {
    scopeAndDelivery: [
      `Your request covers all data ${middleName} received under this access, what it derives from that data, and the copies its processors and backups hold.`,
      `Some copies may remain: legally required copies, only for that obligation; parameters learned under valid processing permission; data made non-identifiable before deletion took effect; and copies ${middleName} acquired independently, under another permission that still allows them.`,
      `${clientName} learns of this request only when it gets an answer from this server. While it runs, it tries at least once a day, but a try is not a received request.`,
      `${clientName} does not check while it is not running. There is no maximum delay before it learns of this request.`,
    ],
    notProof: "Apps that follow the PDPP rules must do this. It is not proof that the data is gone.",
  };
}

/** Owner receipt, from stored instruction timestamps only. These sentences do not assert delivery or deletion. */
export function approvalDeletionReceiptWords(
  clientName: string,
  receipt: { readonly requested_at?: string | null; readonly effective_at?: string | null },
  formatTime: (value: string) => string = value => `${new Date(value).toISOString()}`,
): readonly string[] {
  const when = (value: string | null | undefined) =>
    value && Number.isFinite(Date.parse(value)) ? formatTime(value) : null;
  const accepted = when(receipt.requested_at);
  const effective = when(receipt.effective_at);
  const notice = approvalDeletionNotice(clientName);
  return [
    accepted ? `Deletion requested on ${accepted}.` : "The request time was not recorded.",
    effective ? `The request takes effect on ${effective}.` : "The effective time was not recorded.",
    ...notice.scopeAndDelivery,
    notice.notProof,
  ];
}

/**
 * What each answer means, in the words the person agreed from. `retentionSentences` come from {@link approvalRetention};
 * keeping names the uses that continue and the limit. Deleting names its scope and exceptions, how the app learns of it,
 * and what a permanent outage leaves the app free to do (Core §7 Erasure, "AS records and owner statements"). `limit` is the
 * one grant's own limit; without it the choice covers several grants and the outage is stated for both cases.
 */
export function approvalEndingTerms(
  clientName: string,
  retentionSentences: readonly string[],
  limit?: { max_duration?: string | null } | null,
): { keep: readonly string[]; delete: readonly string[] } {
  const { summary } = approvalHeldDataDisclosure(clientName);
  const middleName = approvalMiddleName(clientName);
  const outageEnd =
    limit === undefined
      ? "until the retention limit it stated, or with no time limit if it stated none"
      : limit?.max_duration
        ? `until its retention limit: ${retentionLength(limit.max_duration)} after it first received each record`
        : "with no time limit, because it stated none";
  return {
    keep: [
      `${clientName} may keep the data it already has and use it only for the approved purpose. You can ask it to delete that data at any time.`,
      // Core §7, narrowing: the copy stays under the ended permission's own terms, whatever another one covers.
      // "Any": the server does not know whether the app also has access under another registration.
      `This covers everything it received under this access, also data that any other access leaves out.`,
      summary[1],
      ...retentionSentences,
    ],
    delete: [
      ...approvalDeletionNotice(clientName).scopeAndDelivery,
      `Once it receives this request, ${middleName} must stop using the data as soon as it can and delete it within 30 days, or sooner if its retention limit ends first.`,
      `If this server never answers again, ${middleName} may keep and use the data for the approved purpose ${outageEnd}.`,
      approvalDeletionNotice(clientName).notProof,
    ],
  } as { keep: readonly string[]; delete: readonly string[] };
}

const RETENTION_DAYS = /^P(\d+)D$/;
const RETENTION_HOURS = /^PT(\d+)H$/;
const retentionLength = (duration: string): string => duration.replace(RETENTION_DAYS, "$1 days").replace(RETENTION_HOURS, "$1 hours");

export function approvalRetention(
  app: string,
  retention: { max_duration?: string | null; on_expiry?: string | null } | null | undefined,
): string {
  if (!retention?.max_duration) {
    // §6:1290: a request that states no limit says so, and says what that allows.
    return `${app} states no limit for keeping your data. It may keep the data until it receives a deletion request.`;
  }
  const duration = retentionLength(retention.max_duration);
  const { on_expiry: onExpiry } = retention;
  const action = onExpiry === "anonymize" || onExpiry === "delete" ? onExpiry : null;
  const promise = action ? `promises to ${action} its copy after ${duration}` : `says it keeps its copy for at most ${duration}`;
  return `${app} ${promise}. DataConnect cannot enforce this promise.`;
}

/* ── The page where the person picks what an app may read ──
 * The words below are drawn by the app's picker page only. The server-drawn pages keep the words above.
 */

/** The headline, in three parts so the page can set the app's name apart from the sentence around it. */
export function approvalPickerHeadline(input: {
  name?: string | null;
  verifiedHost?: string | null;
  setUpOnServer?: boolean;
}): { before: string; name: string; after: string } {
  const given = input.name?.trim();
  const name = given && given !== unknownAppName ? approvalAppName(given, "") : "";
  // A name the app gave about itself is a claim until DataConnect vouches for it.
  if (!name) return { before: `${unknownAppName} wants to read your data`, name: "", after: "" };
  return { before: approvalNameVouched(input) ? "" : "An app that calls itself ", name, after: " wants to read your data" };
}

/** The picker's advice names its own button, Allow; the server-drawn pages keep {@link unverifiedAppWarning}. */
const pickerStartedIt = "Allow this only if you started it yourself a moment ago.";
export const approvalPickerWarning = {
  named: `DataConnect can’t confirm that name. ${pickerStartedIt}`,
  unnamed: `DataConnect can’t confirm who is asking. ${pickerStartedIt}`,
};

/** What the picker says under its headline: the checked address or the warning, then where the person goes. */
export function approvalPickerIdentity({ name, clientId, verifiedHost, setUpOnServer, returnHost }: {
  name?: string | null;
  clientId?: string | null;
  verifiedHost?: string | null;
  setUpOnServer?: boolean;
  returnHost?: string | null;
}) {
  const unnamed = !name?.trim() || name.trim() === unknownAppName;
  const vouched = approvalNameVouched({ verifiedHost: verifiedHost ?? null, setUpOnServer: setUpOnServer === true });
  const place = !returnHost ? null : returnHost === "this computer" ? { thisComputer: true as const } : approvalPlace(returnHost);
  const goesBack = !returnHost ? (vouched ? "" : noAppAddressSentence) : !place ? returnAddressUnreadable
    : place.thisComputer ? "You come back to this computer." : `You go back to ${place.host}.`;
  return {
    checkedBy: setUpOnServer ? "Set up on this server." : verifiedHost ? `Verified at ${verifiedHost}.` : "",
    warning: vouched ? "" : unnamed ? approvalPickerWarning.unnamed : approvalPickerWarning.named,
    // A verified app that goes back to the address it proved has nothing more to say about it.
    goesBack: verifiedHost && returnHost === verifiedHost ? "" : goesBack,
    id: unnamed && clientId ? `Its ID is ${clientId}.` : "",
  };
}

/** Why Allow is off while nothing is ticked. */
export const approvalChooseSource = "Choose at least one data source.";
/** "7 of 34 chosen", above the rows. */
export function approvalChosenCount(chosen: number, offered: number, language = APPROVAL_LANGUAGE): string {
  return `${formatCount(chosen, language)} of ${formatCount(offered, language)} chosen`;
}
export const approvalBulkLabels = {
  all: "Select all",
  none: "Clear",
  allShown: "Select shown",
  noneShown: "Clear shown",
  showAll: "Show all",
  removeLimits: "Remove all limits",
} as const;
/** The end of a row: "5 types", or "4 of 5 types" when some are left out. A narrow page shows the number alone. */
export function approvalRowTypeCount(chosen: number, offered: number, language = APPROVAL_LANGUAGE): { count: string; noun: string } {
  const some = chosen > 0 && chosen < offered;
  return {
    count: some ? `${formatCount(chosen, language)} of ${formatCount(offered, language)}` : formatCount(offered, language),
    noun: countForm(offered, { one: "type", other: "types" }),
  };
}
export const approvalSomeLimited = "some limited";
/** What a search says to a screen reader about a source that has no tick of its own to offer. */
export const approvalOpenToChoose = "Open it to choose its types.";
/** Under a type that only its own tick chooses. */
export const approvalNotInSelectAll = "Not included in Select all";
/** Names, on a closed data source, the ticked types that its own line does not list: beside ticked types it does list, or alone. */
export const approvalChosenUnlisted = { also: "Also chosen:", only: "Chosen:" };
export const approvalLimitLabels = {
  add: "Limit",
  change: "Change limits",
  remove: "Remove limits",
} as const;

/** In the foot, between the count of data sources and the date it ends. */
export const approvalFootWords = {
  until: "until",
  untilEndOf: "until the end of",
  utc: "UTC time",
  keeps: "It can keep what it reads.",
  keepsMore: "What that means",
} as const;

export const approvalMoreLabels = { more: "More about your data", less: "Less" } as const;

/** Closes the list of data sources. */
export const approvalRecordParts = "Each record also shows its ID, its type and its data source.";

/**
 * "After you allow" and "More about your data", as whole sentences with the Core §6:1284-1299 fact each one carries.
 * `maxDuration` is the time limit the app stated (ISO 8601), or null when it stated none; a stated limit changes the
 * first line and the last part.
 */
export function approvalPickerAfter(maxDuration?: string | null) {
  const limit = maxDuration ? retentionLength(maxDuration) : "";
  return {
    lines: [
      // §6:1288 (held data stays after access ends), §6:1290 (the stated ceiling, or that there is none).
      limit
        ? `It can keep what it reads, even after you remove its access. It says it keeps each record for at most ${limit}.`
        : "It can keep what it reads, even after you remove its access. It gave no time limit.",
      // §6:1288, 1291 (a deletion request can be made at any time).
      "You can ask it to delete your data at any time.",
      // §6:1284 (no independent recipients; processors only; a duty, not prevention).
      "It must not pass your data on, except to services that work for it. This is a rule it agrees to; DataConnect can’t enforce it.",
    ],
    parts: [
      {
        heading: "If you ask it to delete your data",
        // §6:1297 and §7 Erasure (scope and exceptions).
        text: "That covers everything it received, what it made from it, and copies in backups or held by services that work for it. It may still keep copies the law requires, what an allowed AI model has already learned, data that no longer identifies you, and copies it got another way.",
      },
      {
        heading: "When it finds out",
        // §6:1292 (attempts and retries), §6:1293 (no maximum delay), §6:1294 (not while stopped), §6:1299 (in-app deletion).
        text: "It asks this server at least once a day while it runs, and every hour after a failed try. While it isn’t running it doesn’t ask, and there is no limit on how long that can take. If it has its own delete button, that counts at once, but the data may take time to go.",
      },
      {
        heading: "If this server is gone for good",
        // §6:1295 (a lost server), §6:1298 (stated limits still bind; declining an app with none).
        text: limit
          ? `It may keep and use your data for what you allowed, but no longer than the ${limit} it stated for each record.`
          : "It gave no time limit, so it may keep and use your data for what you allowed, with no end. You can say no to an app that gives no limit.",
      },
    ],
  };
}

export function approvalTypeLabel(name: string, label?: string | null): string {
  // display.label names the type; the stream description is engineers'
  // documentation and never names or describes a type to a person.
  return label?.trim() || humanizeFieldLabel(name);
}

export function approvalBreadth(count: number): string {
  return `All ${formatCount(count, APPROVAL_LANGUAGE)} types of data this source offers today. Types it adds later are not included.`;
}

export function approvalSelectionLimits(selection: {
  fields?: readonly string[] | null;
  resources?: readonly string[] | null;
}, allFieldCount?: number): string {
  const limits: string[] = [];
  if (selection.fields?.length && selection.fields.length !== allFieldCount) {
    limits.push(`Fields: ${selection.fields.map(humanizeFieldLabel).join(", ")}.`);
  }
  if (selection.resources?.length) {
    limits.push(`Only ${countWords(selection.resources.length, { one: "specific record", other: "specific records" }, APPROVAL_LANGUAGE)}.`);
  }
  return limits.join(" ");
}

/** What the source's declaration says about a type's time field, and whether the app keeps reading. */
export interface ApprovalTimeTerms {
  contentMayExceed?: boolean;
  continuous?: boolean;
  meaning?: string | null;
  /** The source can hold a record of this type with no date; a date limit leaves those out. */
  undatedPossible?: boolean;
}

/** A bound as the server compares it: a whole day, or an instant to the minute (to the second or finer when it has them). */
export function approvalBound(value: string): string {
  const clock = /T(\d{2}:\d{2})(:\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/iu.exec(value);
  if (!clock) {
    return approvalDate(value);
  }
  const [, minutes, seconds = "", zone = "Z"] = clock;
  // The written day must be the day of the written offset, so take it from the value and not from UTC.
  const day = approvalDate(value.slice(0, 10));
  return `${day} at ${minutes}${/[1-9]/u.test(seconds) ? seconds : ""} UTC${/^(?:Z|[+-]00:00)$/iu.test(zone) ? "" : zone}`;
}

/**
 * The dates a type is limited to, one sentence per line (Core Section 5, Rendering): the exact bounds, where the start
 * counts and the end does not; what the date means; and what the app can still see from outside those dates.
 */
export function approvalTimeLimits(
  time: { field?: string | null; since?: string | null; until?: string | null } | null | undefined,
  { contentMayExceed, continuous, meaning, undatedPossible }: ApprovalTimeTerms = {}
): string[] {
  if (!(time?.since || time?.until)) {
    return [];
  }
  const from = time.since ? `From ${approvalBound(time.since)} (included)` : "";
  const to = time.until ? `${from ? " up to" : "Up to"} ${approvalBound(time.until)} (not included)` : "";
  const onward = to ? "" : continuous ? " onward, with new records as they arrive" : " onward";
  const byDay = !(time.since ?? time.until ?? "").includes("T");
  const field = time.field ? humanizeFieldLabel(time.field) : byDay ? "Date" : "Time";
  return [
    `${from}${to}${onward}.`,
    `Counted by ${field}: ${meaning?.trim() || `the ${byDay ? "date" : "time"} the source records`}`.replace(/(?<![.!?])$/u, "."),
    ...(undatedPossible ? ["Records without a date are not included."] : []),
    ...(contentMayExceed ? ["Some of these records can contain data from outside these dates."] : []),
    ...(continuous ? ["The app can see when a record leaves these dates because its own date changed."] : []),
  ];
}
