// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { COUNT_LANGUAGE, countWords, joinList } from "@pdpp/display/plain-words";
import { formatStorageBytes } from "@pdpp/operator-ui/lib/storage-footprint";
import { z } from "zod";

export const PEOPLE_PATH = "/settings/people";
export const BEFORE_INVITE_PATH = "/settings/people/before-invite";
/** Opens the invitation dialog over the roster once the first-invite check has passed. */
export const INVITE_DIALOG_PATH = `${PEOPLE_PATH}?invite=1`;

const person = z.object({
  id: z.string().min(1),
  current: z.boolean(),
  canRestore: z.boolean(),
  name: z.string(),
  signInName: z.string().nullable(),
  signInContact: z.string().nullable(),
  signInMethod: z.string(),
  role: z.enum(["admin", "person"]),
  state: z.enum(["active", "paused", "being removed"]),
  storageBytes: z.number().nonnegative().nullable(),
});

const invitation = z.object({
  id: z.string().min(1),
  name: z.string(),
  expiresAt: z.number().int().nonnegative(),
});

export const peopleRoster = z.object({
  people: z.array(person),
  invites: z.array(invitation),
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
  /**
   * "Make them mine" is offered: the server has only ever had this admin, so what is left can only be theirs
   * (things saved before their sign-in was set up).
   */
  claimOffered: z.boolean().default(false),
  signInName: z.string().nullable(),
  ownership: z
    .object({
      /** The server's own sentence, naming every kind it checked: the page shows it under Technical details. */
      summary: z.string(),
      /** What is not the admin's, by the server's kind. `records` counts data sources, not rows. */
      unowned: z.record(z.string(), z.number()).default({}),
    })
    .nullable(),
});

/** The kinds a person knows, and the server's kinds each one covers. Anything else is an "other item". */
const PERSON_KINDS: ReadonlyArray<readonly [forms: { one: string; other: string }, nouns: readonly string[]]> = [
  // `records` counts the data sources the records came from, not the records.
  [{ one: "data source", other: "data sources" }, ["sources", "source settings", "source credentials", "records"]],
  [{ one: "app", other: "apps" }, ["apps", "app registrations", "app packages", "client metadata documents", "refresh tokens"]],
  [{ one: "script or tool", other: "scripts or tools" }, ["tokens"]],
  [{ one: "device", other: "devices" }, ["device approvals", "collectors", "collector enrollments", "sign-ins", "alerts"]],
  [{ one: "schedule", other: "schedules" }, ["schedules"]],
];

/**
 * What the check found that is not the admin's, counted in kinds a person knows: "2 apps and 1 other item".
 * One thing can be several of the server's kinds (a data source and its settings), so a kind counts its
 * largest part, not their sum. The server's exact kinds go under Technical details.
 */
export function countedList(unowned: Readonly<Record<string, number>>): string {
  const known = new Set(PERSON_KINDS.flatMap(([, nouns]) => nouns));
  const parts = PERSON_KINDS.flatMap(([forms, nouns]) => {
    const n = Math.max(0, ...nouns.map((noun) => unowned[noun] ?? 0));
    return n > 0 ? [countWords(n, forms, COUNT_LANGUAGE)] : [];
  });
  const others = Object.entries(unowned)
    .filter(([noun]) => !known.has(noun))
    .reduce((sum, [, n]) => sum + Math.max(0, n), 0);
  if (others > 0) {
    parts.push(countWords(others, { one: "other item", other: "other items" }, COUNT_LANGUAGE));
  }
  return joinList(parts, COUNT_LANGUAGE);
}

/** Over "Make them mine": on a server that has only ever had this admin, what is left can only be theirs. */
export function savedBeforeSignInSentence(unowned: Readonly<Record<string, number>>): string {
  return `This server holds some things saved before your sign-in was set up: ${countedList(unowned)}. Only you have ever had an account here, so they are yours.`;
}

/** When nothing here can make what is left the admin's. */
export function notYoursSentence(unowned: Readonly<Record<string, number>>): string {
  const list = countedList(unowned);
  return list ? `Some things here are not yours: ${list}. Inviting is off until they are.` : "Inviting is off until everything here is yours.";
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
export type CreateInvitationResult =
  | ({ ok: true } & z.infer<typeof createdInvitation>)
  /**
   * `ambiguous`: the server may have made the invitation although no link came back. `closed`: the invitation
   * this key made was cancelled or used since, so the key cannot make another.
   */
  | { ok: false; message: string; ambiguous?: true; closed?: true };
