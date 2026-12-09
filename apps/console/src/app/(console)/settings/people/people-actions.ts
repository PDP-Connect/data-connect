"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";
import { redirectToOwnerLogin } from "../../lib/login-redirect.ts";
import { toReferencePublicUrl } from "../../lib/owner-token.ts";
import { HELP_LINK_ADDRESS_GONE, HELP_LINK_FAILED } from "../sign-in-help/sign-in-help-words.ts";
import { helpLinkAddresses, peopleInviteTarget, type ReachableLinkTarget, requestPeople } from "./people-data.ts";
import {
  type CheckFirstInviteResult,
  type CreateInvitationResult,
  createdInvitation,
  firstInviteOutcome,
  type HelpSignInResult,
  PEOPLE_PATH,
  type PeopleActionResult,
  type PeopleChange,
  signInHelpLink,
  UNCONFIRMED_INVITE_WORDS,
} from "./people-model.ts";

const NO_SHAREABLE_ADDRESS = "Set up an address another device can open in Remote access before making a link.";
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

/** The server's refusal: its code and its words for the person, or the fallback words. */
async function refusal(response: Response, fallback: string) {
  const error = (await response.json().catch(() => null)) as { error?: { code?: unknown; message?: unknown } } | null;
  return {
    code: typeof error?.error?.code === "string" ? error.error.code : null,
    message: typeof error?.error?.message === "string" ? error.error.message : fallback,
  };
}

async function failure(response: Response, fallback: string) {
  if (response.status === 404) {
    return { ok: false as const, message: "That item is no longer available." };
  }
  return { ok: false as const, message: (await refusal(response, fallback)).message };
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
 * `onlyIfUnnamed`: the page showed no name of the admin's own, so the server saves the typed one only while that is
 * still so. A name chosen since, in another tab, stays, and the answer carries it.
 */
export async function checkFirstInvite(signInName: string, displayName: string, onlyIfUnnamed = false): Promise<CheckFirstInviteResult> {
  if (typeof displayName !== "string" || !displayName.trim() || displayName.trim().length > 100) {
    return { ok: false, message: "Enter a name between 1 and 100 characters." };
  }
  if (typeof signInName !== "string" || !signInNamePattern.test(signInName.trim())) {
    return {
      ok: false,
      message: "Use 2 to 32 letters, numbers, dots, dashes or underscores, starting with a letter or number.",
    };
  }
  const response = await postPeople("/owner/people/first-invite", {
    name: displayName.trim(),
    signInName,
    ...(onlyIfUnnamed === true ? { onlyIfUnnamed: true } : {}),
  });
  if (!response.ok) {
    return failure(response, "Couldn't turn on invitations. Try again.");
  }
  const outcome = firstInviteOutcome.safeParse(await response.json().catch(() => null));
  if (!outcome.success) {
    return { ok: false, message: "Could not check who owns the data. Try again." };
  }
  // No revalidation here: it would re-render this page under the result the admin has not read yet.
  // The roster is dynamic and reads the pass afresh when "Invite someone" opens it.
  return { ok: true, ...outcome.data };
}

/** A link the server made (an invitation or a help link), on the address another device can reach. */
async function shareableLink(target: ReachableLinkTarget, issued: string): Promise<string> {
  const link = await toReferencePublicUrl(issued);
  if (target.kind === "desktop") {
    const parsed = new URL(link);
    return new URL(parsed.pathname + parsed.hash, target.origin).href;
  }
  return link;
}

/** "Help Maya sign in again": a one-use link, shown to the admin to pass on. */
export async function helpSignIn(id: string): Promise<HelpSignInResult> {
  if (typeof id !== "string" || !personIdPattern.test(id)) {
    return { ok: false, message: "Could not make a link for this person." };
  }
  await requireDashboardAccess(PEOPLE_PATH);
  // The server makes the link on the address the person's browser used, and only if it still answers there. It
  // decides with an empty list too: the address that is gone may have been the only one.
  const response = await postPeople(`/owner/people/${encodeURIComponent(id)}/sign-in-help`, { answersAt: await helpLinkAddresses() });
  if (response.status === 409) {
    const body = (await response.clone().json().catch(() => null)) as { error?: { code?: unknown } } | null;
    if (body?.error?.code === "sign_in_help_address_gone") {
      return { ok: false, message: HELP_LINK_ADDRESS_GONE };
    }
    if (body?.error?.code === "sign_in_help_no_address") {
      return { ok: false, message: NO_SHAREABLE_ADDRESS };
    }
  }
  if (response.status !== 201) {
    return failure(response, HELP_LINK_FAILED);
  }
  const made = signInHelpLink.safeParse(await response.json().catch(() => null));
  if (!made.success) {
    return { ok: false, message: "Could not show the link. Try again." };
  }
  // A person whose browser sent no address: the link goes on the address another device can open.
  const target = made.data.onPersonsAddress ? null : await peopleInviteTarget();
  if (target?.kind === "unavailable") {
    return { ok: false, message: NO_SHAREABLE_ADDRESS };
  }
  const link = target ? await shareableLink(target, made.data.link) : made.data.link;
  return { ok: true, link, expiresAt: made.data.expiresAt, onPersonsAddress: made.data.onPersonsAddress };
}

export async function createInvite(name: string, idempotencyKey: string): Promise<CreateInvitationResult> {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
    return { ok: false, message: "Enter a name between 1 and 100 characters." };
  }
  await requireDashboardAccess(PEOPLE_PATH);
  const target = await peopleInviteTarget();
  if (target.kind === "unavailable") {
    return {
      ok: false,
      message: "Set up an address another device can open in Remote access before making an invitation.",
    };
  }
  const response = await postPeople("/owner/people/invites", { idempotencyKey, name });
  if (response.status >= 500) {
    // A lost connection (requestPeople answers 503 for it) or a server error says nothing about whether the
    // invitation was saved. The page keeps this attempt's key, so the same press again returns that invitation.
    return { ok: false, message: UNCONFIRMED_INVITE_WORDS, ambiguous: true };
  }
  if (response.status !== 201) {
    if (response.status === 409) {
      const { code, message } = await refusal(response, "Could not create an invitation. Try again.");
      // The invitation this key made was cancelled or used since: the page settles the attempt.
      return code === "invitation_closed" ? { ok: false, message, closed: true } : { ok: false, message };
    }
    return failure(response, "Could not create an invitation. Try again.");
  }
  const invite = createdInvitation.safeParse(await response.json().catch(() => null));
  if (!invite.success) {
    // The server answered 201: the invitation exists, but its one-time link did not reach us.
    return { ok: false, message: UNCONFIRMED_INVITE_WORDS, ambiguous: true };
  }
  const link = await shareableLink(target, invite.data.link);
  if (target.kind === "desktop") {
    return { ok: true, link, hasOutsideAddress: target.outside };
  }
  return { ok: true, ...invite.data, link };
}

/**
 * "Make them mine": give the only person here the records that have no owner, then check again.
 * The server refuses anyone who is not the admin and any install with two or more people.
 */
export async function claimUnassigned(checked: { displayName: string; signInName: string }): Promise<CheckFirstInviteResult> {
  // The names this page last had checked ride along: the server assigns nothing if it holds others now.
  const response = await postPeople("/owner/people/claim-unowned", { name: checked.displayName, signInName: checked.signInName });
  if (!response.ok) {
    const changed = (await response.clone().json().catch(() => null)) as {
      error?: { code?: unknown; message?: unknown };
      displayName?: unknown;
      signInName?: unknown;
    } | null;
    if (changed?.error?.code === "names_changed" && typeof changed.displayName === "string" && typeof changed.signInName === "string") {
      return {
        ok: false,
        message: typeof changed.error.message === "string" ? changed.error.message : "Your names changed. Check again.",
        changed: { displayName: changed.displayName, signInName: changed.signInName },
      };
    }
    return failure(response, "Could not assign these records. Try again.");
  }
  const outcome = firstInviteOutcome.safeParse(await response.json().catch(() => null));
  if (!outcome.success) {
    return { ok: false, message: "Could not check who owns the data. Try again." };
  }
  return { ok: true, ...outcome.data };
}
