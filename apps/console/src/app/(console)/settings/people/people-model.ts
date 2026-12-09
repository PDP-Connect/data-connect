// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";

export const PEOPLE_PATH = "/settings/people";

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

export type PeopleChange = "make-admin" | "remove-admin" | "pause" | "remove" | "restore";
export type PeopleActionResult = { ok: true } | { ok: false; message: string };

export const firstInviteState = z.object({
  invitingAllowed: z.boolean(),
  hasOutsideAddress: z.boolean(),
  signInName: z.string().nullable(),
});

export type FirstInviteState = z.infer<typeof firstInviteState>;

export const firstInviteOutcome = z.object({
  invitingAllowed: z.boolean(),
  signInName: z.string().nullable(),
  ownership: z.object({ summary: z.string() }).nullable(),
});

export const createdInvitation = z.object({
  link: z.url(),
  hasOutsideAddress: z.boolean(),
});

export type CheckFirstInviteResult =
  | ({ ok: true } & z.infer<typeof firstInviteOutcome>)
  | { ok: false; message: string };
export const signInHelpLink = z.object({
  link: z.url(),
  expiresAt: z.number().int().nonnegative(),
});
export type HelpSignInResult = ({ ok: true } & z.infer<typeof signInHelpLink>) | { ok: false; message: string };

export type CreateInvitationResult =
  | ({ ok: true } & z.infer<typeof createdInvitation>)
  | { ok: false; message: string };
