// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { COUNT_LANGUAGE, countWords, joinList } from "@pdpp/display/plain-words";
import { formatStorageBytes } from "@pdpp/operator-ui/lib/storage-footprint";
import { LINK_WAITING } from "pdpp-reference-implementation/sign-in-service-words";
import { z } from "zod";

export const PEOPLE_PATH = "/settings/people";
export const BEFORE_INVITE_PATH = "/settings/people/before-invite";
/** Opens the invitation dialog over the roster once the first-invite check has passed. */
export const INVITE_DIALOG_PATH = `${PEOPLE_PATH}?invite=1`;
export const STORAGE_PATH = "/settings/storage";

const person = z.object({
  id: z.string().min(1),
  current: z.boolean(),
  canRestore: z.boolean(),
  /** The person turned on admin help, has their own password and is active (people-sign-in-help.ts on the server). */
  canHelpSignIn: z.boolean(),
  name: z.string(),
  signInName: z.string().nullable(),
  signInContact: z.string().nullable(),
  signInMethod: z.string(),
  role: z.enum(["admin", "person"]),
  state: z.enum(["active", "paused", "being removed"]),
  storageBytes: z.number().nonnegative().nullable(),
  /** R26: the service this person signs in through, when they joined through it by the rule, and whether its last groups still match. */
  signInService: z.string().nullable().optional(),
  joinedThroughService: z.string().nullable().optional(),
  noLongerIn: z.object({ groups: z.array(z.string()), since: z.string() }).nullable().optional(),
  /** A password of their own, and their link to the active sign-in service: proven by a sign-in through it, or waiting. */
  signInWays: z.object({ password: z.boolean(), service: z.enum(["proven", "waiting"]).nullable() }).optional(),
});

const invitation = z.object({
  id: z.string().min(1),
  name: z.string(),
  expiresAt: z.number().int().nonnegative(),
});

export const peopleRoster = z.object({
  people: z.array(person),
  invites: z.array(invitation),
  /** The sign-in service set up here, by name; null when a password is the only way in. */
  activeSignInService: z.string().nullable().optional(),
});

export type PeopleRosterModel = z.infer<typeof peopleRoster> & { now: number };

type RosterPerson = PeopleRosterModel["people"][number];

/**
 * You first, then the other admins, then people who can sign in, then people who are paused, then people
 * being removed. Several admins are possible, so "You" is placed by who is signed in, not by role.
 */
export function rosterOrder(people: readonly RosterPerson[]): RosterPerson[] {
  const rank = (person: RosterPerson) => {
    if (person.current) {
      return -1;
    }
    if (person.state === "being removed") {
      return 3;
    }
    if (person.state === "paused") {
      return 2;
    }
    return person.role === "admin" ? 0 : 1;
  };
  return people
    .map((person, index) => ({ person, index }))
    .sort((a, b) => rank(a.person) - rank(b.person) || a.index - b.index)
    .map(({ person }) => person);
}

/** The service before the admin has named it, as Settings calls it. */
const UNNAMED_SERVICE = "your sign-in service";

/**
 * The method line on a person's row: how they sign in, as one sentence. Only on a server with a sign-in service set
 * up; where a password is the only way in, no row has one. A link no sign-in has proven yet says so inside the
 * sentence, after the service it waits on.
 */
export function signInWay(
  ways: RosterPerson["signInWays"],
  service: string | null | undefined
): { words: string; waiting: string | null } | null {
  if (service == null || !ways) {
    return null;
  }
  const options = [ways.password ? "a password" : null, ways.service ? service.trim() || UNNAMED_SERVICE : null].filter(
    (option): option is string => option !== null
  );
  if (options.length === 0) {
    return null;
  }
  return { words: `Signs in with ${options.join(" or ")}`, waiting: ways.service === "waiting" ? LINK_WAITING : null };
}

const MEGABYTE = 1_000_000;

/** Space in the words a person uses, never bytes. */
export function spaceWords(bytes: number): string {
  if (bytes <= 0) {
    return "No data yet";
  }
  if (bytes < MEGABYTE) {
    return "Under 1 MB";
  }
  return formatStorageBytes(bytes);
}

/**
 * Storage reads the admin's People list: the server's total and each person's, nothing finer. With sign-in off the
 * list is the open administrator's own row, and the server's total (everyone's data) is not sent.
 */
export const peopleStorage = z.object({
  serverStorageBytes: z.number().nonnegative().nullable().optional(),
  people: z.array(person.pick({ id: true, name: true, storageBytes: true })),
});

export type PeopleStorageModel = z.infer<typeof peopleStorage>;

export type PeopleChange = "make-admin" | "remove-admin" | "pause" | "remove" | "restore";
export type PeopleActionResult = { ok: true } | { ok: false; message: string };

export const firstInviteState = z.object({
  /** The admin's name as people see it; null until they choose one. */
  displayName: z.string().nullable().default(null),
  invitingAllowed: z.boolean(),
  hasOutsideAddress: z.boolean(),
  signInName: z.string().nullable(),
});

export type FirstInviteState = z.infer<typeof firstInviteState>;

export const firstInviteOutcome = z.object({
  /** The admin's name as the server stored it when it answered: what the page shows, never what was typed. */
  displayName: z.string(),
  invitingAllowed: z.boolean(),
  /** The server offers "Make them mine": the caller is the admin and the only person here. */
  claimOffered: z.boolean().default(false),
  signInName: z.string().nullable(),
  ownership: z
    .object({
      summary: z.string(),
      counts: z.record(z.string(), z.number()).default({}),
      /** Rows that have no owner at all, the ones "Make them mine" assigns. */
      claimable: z.number().int().nonnegative().default(0),
      /** Everything with no owner, by kind. `records` counts sources, not rows; a claim cannot take those. */
      unowned: z.record(z.string(), z.number()).default({}),
    })
    .nullable(),
});

function countOf(counts: Readonly<Record<string, number>>, noun: string) {
  const value = counts[noun];
  return typeof value === "number" && value > 0 ? value : 0;
}

/**
 * What a passed check says is the admin's: data sources, apps and tokens, as the approved screen
 * counts them. The server's own sentence lists every root it checked, which is more than a person reads.
 */
export function passedSummary(counts: Readonly<Record<string, number>>): string {
  const parts = (
    [
      [countOf(counts, "sources"), { one: "data source", other: "data sources" }],
      [countOf(counts, "apps"), { one: "app", other: "apps" }],
      [countOf(counts, "tokens"), { one: "token", other: "tokens" }],
    ] as const
  ).flatMap(([n, forms]) => (n ? [countWords(n, forms, COUNT_LANGUAGE)] : []));
  return parts.length ? `Everything here is yours. ${joinList(parts, COUNT_LANGUAGE)}.` : "Everything here is yours.";
}

/**
 * True when something with no owner is left after "Make them mine" has taken what it can: records from
 * sources that are not the admin's, or more ownerless things than rows the claim can assign.
 */
export function blockedBeyondClaim(ownership: { claimable: number; unowned: Readonly<Record<string, number>> }): boolean {
  const { records = 0, ...rest } = ownership.unowned;
  const others = Object.values(rest).reduce((sum, n) => sum + n, 0);
  return records > 0 || others > ownership.claimable;
}

/** The sentence over "Make them mine", or over the refusal when two or more people are here. */
export function unassignedWords(count: number, offered: boolean, alsoBlocked = false): string {
  const one = count === 1;
  const what = `${count} ${one ? "record isn’t" : "records aren’t"} assigned to anyone. ${
    one ? "It was" : "They were"
  } copied before this server had people.`;
  if (!offered) {
    return `${what} Inviting is off until ${one ? "it is" : "these are"} assigned.`;
  }
  if (alsoBlocked) {
    return `${what} Make ${one ? "it yours" : "them yours"}, then deal with what is left.`;
  }
  return `${what} Make ${one ? "it yours" : "them yours"} to turn on inviting.`;
}

/** Said when an attempt may have made an invitation whose link never reached the admin. */
export const UNCONFIRMED_INVITE_WORDS =
  "Couldn’t confirm that the link was made. Trying again with the same name will not make a second invitation. If you change the name, an invitation that was made stays under Invitations until you cancel it.";

export const createdInvitation = z.object({
  link: z.url(),
  hasOutsideAddress: z.boolean(),
});

export type CheckFirstInviteResult =
  | ({ ok: true } & z.infer<typeof firstInviteOutcome>)
  /** `changed`: another page changed the names since this one checked them; these are what the server holds now. */
  | { ok: false; message: string; changed?: { displayName: string; signInName: string } };
export const signInHelpLink = z.object({
  link: z.url(),
  expiresAt: z.number().int().nonnegative(),
  /** The link is on the address the person's browser used: it is passed on as made. */
  onPersonsAddress: z.boolean(),
});
export type HelpSignInResult = ({ ok: true } & z.infer<typeof signInHelpLink>) | { ok: false; message: string };

export type CreateInvitationResult =
  | ({ ok: true } & z.infer<typeof createdInvitation>)
  /**
   * `ambiguous`: the server may have made the invitation although no link came back. `closed`: the invitation
   * this key made was cancelled or used since, so the key cannot make another.
   */
  | { ok: false; message: string; ambiguous?: true; closed?: true };
