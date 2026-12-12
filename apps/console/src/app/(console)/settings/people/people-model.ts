// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { COUNT_LANGUAGE, countWords, joinList } from "@pdpp/display/plain-words";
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
  cantRestoreReason: z.literal("no_way_in").optional(),
  /** The scheduled deletion instant, in epoch seconds, only on a removed person’s management row. */
  deletesAt: z.number().int().nonnegative().optional(),
  /** The server's restore deadline decision; not a claim that these data have been deleted. */
  restoreDeadlinePassed: z.boolean().optional(),
  /** The person turned on admin help, has their own password and is active (people-sign-in-help.ts on the server). */
  canHelpSignIn: z.boolean(),
  name: z.string(),
  signInName: z.string().nullable(),
  signInContact: z.string().nullable(),
  /** A picture from their sign-in service is stored; the roster shows it instead of initials. */
  hasPicture: z.boolean().optional(),
  signInMethod: z.string(),
  role: z.enum(["admin", "person"]),
  state: z.enum(["active", "paused", "being removed"]),
  storageBytes: z.number().nonnegative().nullable(),
  storageMeasuredAt: z.string().optional(),
  /** R26: the service this person signs in through now; the service they joined through by the rule, by the name it had then, and when; whether they have left its groups. */
  signInService: z.string().nullable().optional(),
  joinedThroughService: z.object({ service: z.string(), at: z.string() }).nullable().optional(),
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

/** The method line on a person's row; one source for People and the server's tests (sign-in-service-words.ts). */
export { signInWay } from "pdpp-reference-implementation/sign-in-service-words";

/**
 * Storage reads the admin's People list: the server's total and each person's, nothing finer. With sign-in off the
 * list is the open administrator's own row, and the server's total (everyone's data) is not sent.
 */
export const peopleStorage = z.object({
  serverStorageBytes: z.number().nonnegative().nullable().optional(),
  serverMeasuredAt: z.string().optional(),
  countedWithoutPerson: z.boolean().optional(),
  uncountedWithoutSource: z.boolean().optional(),
  people: z.array(person.pick({ id: true, name: true, storageBytes: true, storageMeasuredAt: true })),
});

export type PeopleStorageModel = z.infer<typeof peopleStorage>;

export type PeopleChange = "make-admin" | "remove-admin" | "pause" | "remove" | "restore";
export type PeopleActionResult = { ok: true } | { ok: false; message: string };

export const firstInviteState = z.object({
  /** The admin's name as people see it; null until they choose one. */
  displayName: z.string().nullable().default(null),
  /** The sign-in service's name for the admin, to prefill while they have no name of their own. */
  serviceName: z.string().nullable().default(null),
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
   * (things saved before their sign-in was set up), and the press would make something theirs.
   */
  claimOffered: z.boolean().default(false),
  /** Exactly what the press would make the admin's, as the server counted it; null when it is not offered. */
  claimPlan: z
    .object({
      /** Distinct things by the kind a person knows ("data source", "app", ...), each counted by the server. */
      counts: z.record(z.string(), z.number()).default({}),
    })
    .nullable()
    .default(null),
  signInName: z.string().nullable(),
  ownership: z
    .object({
      /** The server's own sentence, naming every kind it checked: the page shows it under Technical details. */
      summary: z.string(),
      /** What is not the admin's, by the server's kind: which kinds, for the page; the numbers stay in `summary`. */
      unowned: z.record(z.string(), z.number()).default({}),
    })
    .nullable(),
});

export type ClaimPlan = NonNullable<z.infer<typeof firstInviteOutcome>["claimPlan"]>;

/** The kinds a person knows, in the order the panel names them, and the server's kinds each one covers. */
const PERSON_KINDS: ReadonlyArray<readonly [kind: string, forms: { one: string; other: string }, nouns: readonly string[]]> = [
  ["data source", { one: "data source", other: "data sources" }, ["sources", "source settings", "source credentials"]],
  ["app", { one: "app", other: "apps" }, ["apps", "app registrations", "app packages", "client metadata documents", "refresh tokens"]],
  ["script or tool", { one: "script or tool", other: "scripts or tools" }, ["tokens"]],
  ["device", { one: "device", other: "devices" }, ["device approvals", "collectors", "collector enrollments", "sign-ins", "alerts"]],
  ["schedule", { one: "schedule", other: "schedules" }, ["schedules"]],
  ["other", { one: "other item", other: "other items" }, []],
];

/**
 * What "Make them mine" would make the admin's, in kinds a person knows: "1 data source and 2 apps". Every number is
 * the server's count of distinct things the press moves (a data source and its settings are one data source). Records
 * are never counted: they move with their data source. The server's exact kinds go under Technical details.
 */
export function countedList({ counts }: ClaimPlan): string {
  const parts = PERSON_KINDS.flatMap(([kind, forms]) => {
    const n = counts[kind] ?? 0;
    return n > 0 ? [countWords(n, forms, COUNT_LANGUAGE)] : [];
  });
  return joinList(parts, COUNT_LANGUAGE);
}

/** Under "Already on this server": on a server that has only ever had this admin, what is left can only be theirs. */
export function savedBeforeSignInSentence(plan: ClaimPlan): string {
  return `This server holds some things saved before your sign-in was set up: ${countedList(plan)}. Only you have ever had an account here, so they are yours.`;
}

/**
 * When nothing here can make what is left the admin's: the kinds, with no numbers (the check counts rows of the
 * server's kinds, not things a person knows, so any number here would be a guess). The numbers are under Technical
 * details.
 */
export function notYoursSentence(unowned: Readonly<Record<string, number>>): string {
  const present = Object.entries(unowned).filter(([, n]) => n > 0).map(([noun]) => noun);
  const kinds = PERSON_KINDS.filter(([kind, , nouns]) =>
    kind === "other"
      ? present.some((noun) => noun !== "records" && !PERSON_KINDS.some(([, , known]) => known.includes(noun)))
      : present.some((noun) => nouns.includes(noun))
  ).map(([, forms]) => forms.other);
  if (present.includes("records")) {
    kinds.push("records");
  }
  const list = joinList(kinds, COUNT_LANGUAGE);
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
export const signInHelpLink = z.object({
  link: z.url(),
  expiresAt: z.number().int().nonnegative(),
  /** The link is on the address the person's browser used: it is passed on as made. */
  onPersonsAddress: z.boolean(),
});
/** `addressGone`: no link was made, because the person's address is gone; the dialog says so with their name. */
export type HelpSignInResult =
  | ({ ok: true } & z.infer<typeof signInHelpLink>)
  | { ok: false; message: string }
  | { ok: false; addressGone: true };

export type CreateInvitationResult =
  | ({ ok: true } & z.infer<typeof createdInvitation>)
  /**
   * `ambiguous`: the server may have made the invitation although no link came back. `closed`: the invitation
   * this key made was cancelled or used since, so the key cannot make another.
   */
  | { ok: false; message: string; ambiguous?: true; closed?: true };
