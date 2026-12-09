// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";

export const PEOPLE_PATH = "/settings/people";
export const STORAGE_PATH = "/settings/storage";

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
export type CreateInvitationResult =
  | ({ ok: true } & z.infer<typeof createdInvitation>)
  | { ok: false; message: string };
