"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";
import { redirectToOwnerLogin } from "../../lib/login-redirect.ts";
import { toReferencePublicUrl } from "../../lib/owner-token.ts";
import { saveYourName } from "../your-name-actions.ts";
import { peopleInviteTarget, requestPeople } from "./people-data.ts";
import {
  type CheckFirstInviteResult,
  type CreateInvitationResult,
  createdInvitation,
  firstInviteOutcome,
  type InviterNamed,
  PEOPLE_PATH,
  type PeopleActionResult,
  type PeopleChange,
} from "./people-model.ts";

const personIdPattern = /^[A-Za-z0-9_-]{1,80}$/;
const inviteIdPattern = /^inv_[A-Za-z0-9_-]{22}$/;
const signInNamePattern = /^[a-z0-9][a-z0-9._-]{1,31}$/i;
const ownerChanges = {
  "make-admin": { path: "role", body: { role: "admin" } },
  "remove-admin": { path: "role", body: { role: "person" } },
  pause: { path: "access", body: { action: "pause" } },
  remove: { path: "access", body: { action: "remove" } },
  restore: { path: "access", body: { action: "restore" } },
};

async function postPeople(path: string, body: object): Promise<Response> {
  await requireDashboardAccess(PEOPLE_PATH);
  const response = await requestPeople(path, body);
  if (response.status === 401) {
    await redirectToOwnerLogin(PEOPLE_PATH);
  }
  return response;
}

async function failure(response: Response, fallback: string) {
  if (response.status === 404) {
    return { ok: false as const, message: "That item is no longer available." };
  }
  const error = (await response.json().catch(() => null)) as { error?: { message?: unknown } } | null;
  return {
    ok: false as const,
    message: typeof error?.error?.message === "string" ? error.error.message : fallback,
  };
}

export async function changePerson(id: string, change: PeopleChange): Promise<PeopleActionResult> {
  if (typeof id !== "string" || !personIdPattern.test(id) || !Object.hasOwn(ownerChanges, change)) {
    return { ok: false, message: "Could not update this person." };
  }
  const { path, body } = ownerChanges[change];
  const response = await postPeople(`/owner/people/${encodeURIComponent(id)}/${path}`, body);
  if (response.status !== 204) {
    return failure(response, "Could not update this person. Try again.");
  }
  revalidatePath(PEOPLE_PATH);
  return { ok: true };
}

export async function cancelInvite(id: string): Promise<PeopleActionResult> {
  if (typeof id !== "string" || !inviteIdPattern.test(id)) {
    return { ok: false, message: "Could not cancel this invitation." };
  }
  const response = await postPeople(`/owner/people/invites/${encodeURIComponent(id)}/cancel`, {});
  if (response.status !== 204) {
    return failure(response, "Could not cancel this invitation. Try again.");
  }
  revalidatePath(PEOPLE_PATH);
  return { ok: true };
}

/**
 * An invitation shows who sent it, so the invite step asks an admin with no name for theirs (`yourName`, undefined
 * when the step did not ask) and saves it before the step's own work. The save applies only while they still have no
 * name: a name chosen since the dialog opened stays. "named" means that part is done, and the step's result carries
 * `inviterNamed` whatever happens after it.
 */
async function saveInviterName(
  yourName: string | undefined,
): Promise<{ kind: "not-asked" | "named" } | { kind: "stop"; result: { ok: false; message: string } & InviterNamed }> {
  if (yourName === undefined) {
    return { kind: "not-asked" };
  }
  const saved = await saveYourName(yourName, { onlyIfUnnamed: true });
  if (!(saved.ok || saved.alreadyNamed)) {
    return { kind: "stop", result: { ok: false, message: saved.message } };
  }
  revalidatePath(PEOPLE_PATH);
  return saved.ok ? { kind: "named" } : { kind: "stop", result: { ok: false, message: saved.message, inviterNamed: true } };
}

export async function checkFirstInvite(signInName: string, yourName?: string): Promise<CheckFirstInviteResult> {
  if (typeof signInName !== "string" || !signInNamePattern.test(signInName.trim())) {
    return {
      ok: false,
      message: "Use 2 to 32 letters, numbers, dots, dashes or underscores, starting with a letter or number.",
    };
  }
  const named = await saveInviterName(yourName);
  if (named.kind === "stop") {
    return named.result;
  }
  const result = await runFirstInviteCheck(signInName);
  return named.kind === "named" ? { ...result, inviterNamed: true } : result;
}

async function runFirstInviteCheck(signInName: string): Promise<CheckFirstInviteResult> {
  const response = await postPeople("/owner/people/first-invite", { signInName });
  if (!response.ok) {
    return failure(response, "Couldn't turn on invitations. Try again.");
  }
  const outcome = firstInviteOutcome.safeParse(await response.json().catch(() => null));
  if (!outcome.success) {
    return { ok: false, message: "Could not check who owns the data. Try again." };
  }
  if (outcome.data.invitingAllowed) {
    revalidatePath(PEOPLE_PATH);
  }
  return { ok: true, ...outcome.data };
}

export async function createInvite(name: string, yourName?: string): Promise<CreateInvitationResult> {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
    return { ok: false, message: "Enter a name between 1 and 100 characters." };
  }
  await requireDashboardAccess(PEOPLE_PATH);
  const named = await saveInviterName(yourName);
  if (named.kind === "stop") {
    return named.result;
  }
  const result = await makeInvitation(name);
  return named.kind === "named" ? { ...result, inviterNamed: true } : result;
}

async function makeInvitation(name: string): Promise<CreateInvitationResult> {
  const target = await peopleInviteTarget();
  if (target.kind === "unavailable") {
    return {
      ok: false,
      message: "Set up an address another device can open in Remote access before making an invitation.",
    };
  }
  const response = await postPeople("/owner/people/invites", { name });
  if (response.status !== 201) {
    return failure(response, "Could not create an invitation. Try again.");
  }
  const invite = createdInvitation.safeParse(await response.json().catch(() => null));
  if (!invite.success) {
    return { ok: false, message: "Could not show the invitation. Try again." };
  }
  const link = await toReferencePublicUrl(invite.data.link);
  if (target.kind === "desktop") {
    const issued = new URL(link);
    return {
      ok: true,
      link: new URL(issued.pathname + issued.hash, target.origin).href,
      hasOutsideAddress: target.outside,
    };
  }
  return { ok: true, ...invite.data, link };
}
