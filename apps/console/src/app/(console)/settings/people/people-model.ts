// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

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
});

export type FirstInviteState = z.infer<typeof firstInviteState>;

export const firstInviteOutcome = z.object({
  invitingAllowed: z.boolean(),
  signInName: z.string().nullable(),
  ownership: z.object({ summary: z.string(), counts: z.record(z.string(), z.number()).default({}) }).nullable(),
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
  const parts = [
    [countOf(counts, "sources"), "data source", "data sources"],
    [countOf(counts, "apps"), "app", "apps"],
    [countOf(counts, "tokens"), "token", "tokens"],
  ].flatMap(([n, one, many]) => (n ? [`${n} ${n === 1 ? one : many}`] : []));
  if (parts.length === 0) {
    return "Everything here is yours.";
  }
  const last = parts.pop();
  const list = parts.length ? `${parts.join(", ")} and ${last}` : last;
  return `Everything here is yours. ${list}.`;
}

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
