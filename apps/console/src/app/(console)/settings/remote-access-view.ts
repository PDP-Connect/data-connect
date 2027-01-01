// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// What the Remote access page shows, decided from the two answers the server gives: the managed route's
// status object (`route`, written by the relay library) and the ways it lists (`/ways`). Pure: no
// fetching, no React. The page (remote-access-setting.tsx) draws this and sends the answers back.
//
// Two rules live here and nowhere else:
//   1. The library writes the words for a step, its progress and a route that is down (`words`); they are
//      shown as given. This file adds words only for what the library does not say.
//   2. A way and its first turn-on show the library's plain words only; their technical text goes to "Copy details
//      for support". A setup approval shows what it will do (`facts`); a value, secret, choice, open or wait step
//      shows its own words and nothing operational, whatever its facts hold.
import type { RouteExposure, RouteSnapshot, RouteStep, RouteWay } from "@tnunamak/gozar";
import { TIME_NOT_AVAILABLE } from "@pdpp/display/date-words";
import { relativeTime } from "@pdpp/display/relative-time";
import { NEEDS_YOU } from "@pdpp/display/standing-words";
import { enumLabel } from "../lib/enum-labels.ts";
import type { LocalTimeOptions } from "./plain-text.ts";
import { ERROR_MESSAGES, publicError } from "./reachability-errors.ts";
import { CLEANUP_UNCONFIRMED_SENTENCE } from "./route-display.ts";
import { CHECKING_WHAT_WAS_LEFT_ON, NEW_ADDRESS_LEAD, stayOnForDisplay, stayOnOf, type StayOnState, TURN_ON_AGAIN } from "./stay-on-status.ts";
import { changedWaySentences, newAddressNote, stableAddressNeeded, WAY_SETUP_CHANGED } from "./way-words.ts";

export type NeedReach = "internet" | "tailnet" | "lan";
export type ListedWay = RouteWay & { need: NeedReach };
/**
 * What GET /state answers. `route` is null before the library has said anything. `exposure` is what may be
 * reachable now: "unknown" until the server's first startup check succeeds.
 */
export type StateAnswer = { passwordSet: boolean | null; route: RouteSnapshot | null; stayOn: StayOnState | null; exposure?: RouteExposure; exposurePending?: boolean };
/** What GET /ways answers. */
export type WaysAnswer = { ways: ListedWay[]; absent: { way: string | null; need: NeedReach }[] };

// --- Words -----------------------------------------------------------------------------------------

export const TURN_ON = "Turn on";
export const TURN_OFF = "Turn off";
export const ALLOW = "Allow";
export const DONT_ALLOW = "Don’t allow";
export const CANCEL = "Cancel";
export const COPY_DETAILS = "Copy details for support";
export const OPEN_STEP_DONE = "Done";
/** The person said a step was done and the library asks the same step again: it looked and did not find it done. */
export const NOT_DONE_YET = "DataConnect can’t see that this is done yet.";
export const COMMAND_LEAD = "Command for the terminal";
/** The library's fact that holds the command of a setup step, on one line as a shell takes it. */
const COMMAND_FACT = "action.command";
export const CONTINUE = "Continue";
export const SAVE_SECRET = "Save";
export const HEADLINE_ON = "On";
export const HEADLINE_TURNING_ON = "Turning on";
export const HEADLINE_TURNING_OFF = "Turning off";
export const HEADLINE_DOWN = "Down";
/** The server cannot rule out a reachable address and is not reporting a startup check in progress. */
export const POSSIBLY_LIVE = "Unknown, possibly live";
export const CHOOSE_A_WAY = "Choose a way";
export const RECOMMENDED = "Recommended";
export const OTHER_WAYS = "Other ways";
export const WORKS_FROM_INTERNET = "Works from the internet";
export const WORKS_ON_DEVICES = "Works on devices in your Tailscale network";
/** Under the address once remote access is on. */
export const ON_YOUR_PHONE = "On your phone, open this address in the browser and sign in with your DataConnect password. Send it to yourself, for example in a note or a message.";
export const WORKS_ON_NETWORK = "Works on this network";
export const INTERNET_NOT_CONFIRMED = "Checked from this computer, not from the internet";
export const STILL_GETTING_READY = "DataConnect is still getting ready. Try again in a moment.";
export const CHECK_AGAIN = "Check again";
export const SETTINGS_UNREADABLE_LABEL = "DataConnect couldn’t read its remote access settings";
export const SETTINGS_UNREADABLE = "An address you set up earlier may still be on. To use DataConnect from another device, turn this off, then choose a way below.";
export const NO_WAYS = "No way to reach this computer is ready.";
export const PASTE_HINT = "Paste it here";
export const VALUE_PLACEHOLDER = "Type it here";

/** Where an address can be reached from, in the names every page uses; a public check vantage is the internet. */
const place = (value: string | null | undefined): string | null =>
  value == null ? null : enumLabel(value === "public" ? "internet" : value);

// --- Polling ---------------------------------------------------------------------------------------

/** While the route moves, the page reads it this often; otherwise it only keeps the page current. */
export const ACTIVE_POLL_MS = 2_000;
export const IDLE_POLL_MS = 5_000;

export function pollDelay(route: RouteSnapshot | null): number {
  const status = route?.status;
  return status === "starting" || status === "needs-you" || status === "stopping" ? ACTIVE_POLL_MS : IDLE_POLL_MS;
}

// --- What the page shows ---------------------------------------------------------------------------

export type WayRow = {
  /** What POST /start takes as `way`. */
  id: string;
  need: NeedReach;
  /** Unique across the list: the same way may be listed for more than one reach. */
  key: string;
  /** Where the way reaches from, as a heading over the ways that share it. */
  heading: string;
  name: string;
  /**
   * The way in the library's sentences, in this order: what you get, what it costs and whether it needs an account,
   * what must already be on this computer, who can read what passes through. Shown as given; missing ones are left out.
   */
  sentences: string[];
  /** The way's technical text, for "Copy details for support"; never shown on the page. */
  support: string | null;
  /** Said under a way whose address can change, for an assistant that keeps the address it was given. */
  note: string | null;
  /** The one way to offer first, when the list is for an assistant on the internet. */
  recommended: boolean;
};

export type FactRow = { label: string; value: string };

export type StepView = {
  kind: RouteStep["kind"];
  /**
   * The route's own approval, which turns the way on: a plain confirmation, answered with Turn on or Cancel. Its title
   * and body are the library's words for a person; its facts are not shown. Not for an approval asked again because
   * what the way states changed: that one shows its facts and is answered with Allow or Don't allow.
   */
  confirm: boolean;
  /** The person does this step on their own (in a browser, in another app) and answers Done; the page does nothing for them. */
  byPerson: boolean;
  /** The command the person runs for such a step. */
  command: string | null;
  /** The step's technical text, for "Copy details for support". */
  support: string | null;
  title: string | null;
  body: string | null;
  help: string | null;
  /** The label of the one input a value, secret or choice step has. */
  field: string | null;
  format: string | null;
  options: { value: string; label: string }[];
  /** An https address the person may open; never anything else. */
  link: string | null;
  /** The secret store was unavailable: nothing was saved. */
  blockedNote: string | null;
  /** The next five are filled for a setup approval only. */
  facts: FactRow[];
  /** The step's plain words say what it does: the facts wait behind "Connection details". */
  factsFolded: boolean;
  target: string | null;
  reach: string | null;
  checkedFrom: string | null;
  /**
   * The library's own prose for the step (its body and help), which for a setup approval says how the connection is
   * made. It is drawn only behind "Connection details", never above the buttons.
   */
  technicalNotes: string[];
  /** An approval asked again because the way changed: what it now says, in plain sentences. Null for every other step. */
  changes: string[] | null;
};

export type RemoteAccessView =
  | { screen: "unknown" }
  | { screen: "off"; headline: string; passwordMissing: boolean; possiblyLive: boolean; notice: string | null; guidance: string | null; ways: WayRow[]; turnOnLabel: string }
  | { screen: "starting"; headline: string; words: string | null }
  /** `headline` is null while the step's own title heads the screen: a first turn-on's confirmation. */
  | { screen: "needs-you"; headline: string | null; step: StepView | null }
  | {
      screen: "on";
      headline: string;
      address: string;
      where: string;
      checked: string | null;
      /** Said above the address when apps were given another one before. */
      changed: string | null;
    }
  | { screen: "down"; headline: string; words: string; retrying: boolean }
  | { screen: "closing"; headline: string; words: string; detail: string | null };

export type ViewInput = {
  state: StateAnswer | null;
  ways: WaysAnswer | null;
  /** The assistant being connected, when the page is for one; and whether it runs on the internet. */
  assistant?: { name?: string; reach?: "internet" } | undefined;
  now: number;
  dates: Pick<LocalTimeOptions, "language" | "zone">;
};

const text = (value: string | null | undefined): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);

/** An address a person may be sent to: https, no embedded login. */
export function safeLink(href: string | null | undefined): string | null {
  const url = href ? URL.parse(href) : null;
  return url && url.protocol === "https:" && !url.username && !url.password ? url.href : null;
}

function factValue(fact: RouteStep["facts"][number]): string {
  if (!fact.known) return "Not known";
  const value = fact.value;
  return typeof value === "boolean" ? (value ? "Yes" : "No") : value === null ? "None" : String(value);
}

/** One step, as the page draws it. Operational detail reaches the page only through a setup approval. */
export function stepView(step: RouteStep): StepView {
  // The route's own approval is the only step that carries what it discloses (`disclosures`); a setup approval never does.
  // It is a plain confirmation, except when what the way states has changed since the owner approved it: then it lists what the way now
  // states, in plain sentences (`changes`).
  const confirm = step.kind === "approve" && step.disclosures !== undefined && step.reason !== "changed";
  const approval = step.kind === "approve" && !confirm;
  const changed = approval && step.reason === "changed";
  const setupApproval = approval && !changed;
  // A step with its own technical text (`support`) says in plain words what to do; without one its body is that technical text.
  const plain = text(step.words.support) !== null;
  const technical = setupApproval && !plain;
  // The library gives a setup approval a help line only when the step is done elsewhere and goes on by itself. One it carries out has none.
  const byPerson = step.kind === "open" || (setupApproval && plain && step.reason === null && text(step.words.help) !== null);
  // Only a setup approval says what it runs. A command that came with another step stays off the page.
  const command = byPerson && setupApproval ? step.facts.find((fact) => fact.id === COMMAND_FACT) : undefined;
  const sentences = changed ? changedWaySentences(step.disclosures) : [];
  return {
    kind: step.kind,
    confirm,
    byPerson,
    command: command ? factValue(command) : null,
    support: text(step.words.support),
    title: text(step.words.title),
    body: technical ? null : text(step.words.body),
    help: technical ? null : text(step.words.help),
    field: text(step.words.field),
    format: step.kind === "value" ? (step.format ?? "text") : null,
    options: step.kind === "choice" ? (step.options ?? []).map(({ value, label }) => ({ value, label })) : [],
    link: safeLink(step.link),
    blockedNote: step.kind === "secret" && step.blocked ? ERROR_MESSAGES.secret_backend_unavailable! : null,
    // A changed approval lists no raw value: its facts, the local address and how it was checked stay in `support`
    // ("Copy details for support"), where every other technical text of a step is.
    factsFolded: setupApproval && plain,
    facts: setupApproval ? step.facts.filter((fact) => fact !== command).map((fact) => ({ label: fact.label, value: factValue(fact) })) : [],
    target: setupApproval ? text(step.target) : null,
    reach: setupApproval ? place(step.reach) : null,
    checkedFrom: setupApproval ? place(step.check?.vantage) : null,
    technicalNotes: technical ? [text(step.words.body), text(step.words.help)].filter((note): note is string => note !== null) : [],
    changes: changed ? (sentences.length > 0 ? sentences : [WAY_SETUP_CHANGED]) : null,
  };
}

/**
 * Whether the way's own approval only repeats the question the person just answered. The list states each way's cost,
 * address and readers beside its Turn on, so that press is the yes. The approval is asked on the page when it is not a
 * first one, is for another way, or states any fact that differs from what the list stated.
 */
export function pressAnswers(pressed: ListedWay, route: RouteSnapshot | null | undefined): boolean {
  const step = route?.step;
  if (route?.status !== "needs-you" || step?.kind !== "approve" || step.reason !== "first-time") return false;
  if (route.way && route.way.id !== pressed.id) return false;
  if (!pressed.disclosures || !step.disclosures || !pressed.words.cost || !pressed.words.readers || !pressed.words.address) return false;
  const confirm = pressed.words.confirm;
  if (!confirm || step.words.title !== confirm.title || step.words.body !== confirm.body) return false;
  return JSON.stringify(step.disclosures) === JSON.stringify(pressed.disclosures);
}

/** Why a value cannot be sent yet, in words; null when it may be. The library checks it again. */
export function valueProblem(format: string | null, value: string): string | null {
  const given = value.trim();
  if (given === "") return null;
  const bad = ERROR_MESSAGES.invalid_input!;
  if (format === "https-origin") {
    const url = URL.parse(given);
    return url && url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash ? null : bad;
  }
  if (format === "domain") return /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/iu.test(given) ? null : bad;
  return null;
}

/** The body of POST /answer for the step shown: echoes its identity so a step that moved on is refused. */
export function answerFor(
  step: Pick<RouteStep, "id" | "revision" | "generation">,
  given: { approve: boolean } | { value: string } | { choice: string } | { secret: string }
): Record<string, unknown> {
  return { stepId: step.id, stepRevision: step.revision, generation: step.generation, ...given };
}

function wayRow(way: ListedWay, assistant: ViewInput["assistant"]): WayRow {
  const forAssistant = assistant?.reach === "internet" && assistant.name && way.addressMayChange;
  return {
    id: way.id,
    need: way.need,
    key: `${way.id}/${way.need}`,
    heading: way.need === "internet" ? WORKS_FROM_INTERNET : way.need === "tailnet" ? WORKS_ON_DEVICES : WORKS_ON_NETWORK,
    name: way.words.name,
    sentences: [way.words.address, way.words.cost, way.words.needs, way.words.readers].flatMap((sentence) => text(sentence) ?? []),
    support: text(way.words.support),
    note: forAssistant ? newAddressNote(assistant.name!) : null,
    recommended: false,
  };
}

/**
 * The ways to offer: every way the library lists, in its order, for the reach an assistant needs when it names one. The
 * server lists the lasting ways first for such an assistant, and the first one is recommended. A way whose reach is not
 * known is the owner's own address: it is there to be chosen, never recommended.
 */
export function wayRows(ways: WaysAnswer | null, assistant: ViewInput["assistant"]): WayRow[] {
  const listed = (ways?.ways ?? []).filter((way) => assistant?.reach !== "internet" || way.need === "internet");
  return listed.map((way, index) => ({
    ...wayRow(way, assistant),
    recommended: index === 0 && assistant?.reach === "internet" && way.lifetime === "lasting" && way.reach === "internet",
  }));
}

function placeAddressWorks(address: NonNullable<RouteSnapshot["address"]>): string {
  if (address.reach === "tailnet") return WORKS_ON_DEVICES;
  if (address.reach === "lan") return WORKS_ON_NETWORK;
  return address.check.vantage === "public" ? WORKS_FROM_INTERNET : INTERNET_NOT_CONFIRMED;
}

function checkedAgo(verifiedAt: string, input: ViewInput): string | null {
  const phrase = relativeTime(verifiedAt, { now: input.now, language: input.dates.language, zone: input.dates.zone });
  return phrase === TIME_NOT_AVAILABLE ? null : `checked ${phrase}`;
}

/** The sentence for a start that ended: the owner's own words for its code, never the library's message. */
function startError(error: NonNullable<RouteSnapshot["error"]>): string {
  return publicError(error.code, error.message, "turn-on").message;
}

/** The address other programs may be given: what GET /state names while the route is on, and only inside its proof's validity.
 * Null otherwise, also while the same answer says that the address is still returning: after a restart it waits for its first check. */
export function provenAddress(data: unknown, now = Date.now()): NonNullable<RouteSnapshot["address"]> | null {
  const route = (data as { route?: RouteSnapshot | null } | null)?.route;
  if (stayOnOf(data)?.state === "returning") return null;
  return route?.status === "on" && route.address && Date.parse(route.address.validUntil) > now ? route.address : null;
}

export function remoteAccessView(input: ViewInput): RemoteAccessView {
  const { state } = input;
  if (!state) return { screen: "unknown" };
  const route = state.route;
  if (route && route.cleanup.state === "unconfirmed" && route.status !== "on") {
    // The route's removal could not be confirmed: its Turn off is the way to try again.
    return { screen: "closing", headline: NEEDS_YOU, words: CLEANUP_UNCONFIRMED_SENTENCE, detail: text(route.cleanup.next?.words) };
  }
  switch (route?.status) {
    case "starting":
      return { screen: "starting", headline: HEADLINE_TURNING_ON, words: text(route.progress?.words) };
    case "needs-you": {
      const step = route.step ? stepView(route.step) : null;
      // "Needs you" is for an address that was on and stopped; a first turn-on is still Turning on, and its
      // confirmation is headed by its own question.
      const headline = stayOnForDisplay(state)?.state === "needs-you" ? NEEDS_YOU : step?.confirm && step.title ? null : HEADLINE_TURNING_ON;
      return { screen: "needs-you", headline, step };
    }
    case "on": {
      const address = provenAddress(state, input.now);
      if (!address) {
        return { screen: "down", headline: HEADLINE_DOWN, words: "DataConnect couldn’t confirm the address still works.", retrying: true };
      }
      const changed = state.stayOn?.state === "on" && state.stayOn.changedFrom ? NEW_ADDRESS_LEAD : null;
      return {
        screen: "on",
        headline: HEADLINE_ON,
        address: address.url,
        where: placeAddressWorks(address),
        checked: checkedAgo(address.verifiedAt, input),
        changed,
      };
    }
    case "down":
      return { screen: "down", headline: HEADLINE_DOWN, words: text(route.down?.words) ?? "", retrying: route.down?.retrying === true };
    case "stopping":
      return { screen: "closing", headline: HEADLINE_TURNING_OFF, words: HEADLINE_TURNING_OFF, detail: null };
    case "cleanup-unconfirmed":
      return { screen: "closing", headline: NEEDS_YOU, words: CLEANUP_UNCONFIRMED_SENTENCE, detail: text(route.cleanup.next?.words) };
    default: {
      const rows = wayRows(input.ways, input.assistant);
      const assistant = input.assistant;
      const checking = stayOnForDisplay(state)?.state === "checking";
      // Keep Turn off whenever the server cannot yet rule out a reachable address.
      const possiblyLive = (state.exposure ?? route?.exposure ?? "none") !== "none";
      return {
        screen: "off",
        headline: checking ? CHECKING_WHAT_WAS_LEFT_ON : possiblyLive ? POSSIBLY_LIVE : "Off",
        passwordMissing: state.passwordSet === false,
        possiblyLive,
        notice: route?.error ? startError(route.error) : null,
        guidance:
          assistant?.reach === "internet" && assistant.name && input.ways !== null && rows.length > 0 && rows.every((row) => row.note !== null)
            ? stableAddressNeeded(assistant.name, null)
            : null,
        ways: rows,
        turnOnLabel: route?.error ? TURN_ON_AGAIN : TURN_ON,
      };
    }
  }
}
