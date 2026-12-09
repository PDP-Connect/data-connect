// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";

export const PEOPLE_PATH = "/settings/people";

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

export type PeopleChange = "make-admin" | "remove-admin" | "pause" | "remove" | "restore";
export type PeopleActionResult = { ok: true } | { ok: false; message: string };

export const firstInviteState = z.object({
  invitingAllowed: z.boolean(),
  hasOutsideAddress: z.boolean(),
  signInName: z.string().nullable(),
  /**
   * The admin's own name, which every invitation shows; null until they choose one, and the invite step asks. Absent
   * from a server older than this console (a hosted install can update the two images apart): that server does not
   * require the name, so the step does not ask, and People still opens.
   */
  yourName: z.string().nullable().optional(),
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

/**
 * `inviterNamed`: the step's "Your name" part is done, whatever happened after it. The name was saved, or one chosen
 * since the dialog opened was found (the message then names it). The dialog stops asking and the account menu reads
 * the account again.
 */
export type InviterNamed = { inviterNamed?: true };
export type CheckFirstInviteResult =
  | ({ ok: true } & z.infer<typeof firstInviteOutcome> & InviterNamed)
  | ({ ok: false; message: string } & InviterNamed);
export type CreateInvitationResult =
  | ({ ok: true } & z.infer<typeof createdInvitation> & InviterNamed)
  | ({ ok: false; message: string } & InviterNamed);
