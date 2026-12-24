// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Every sentence about admin help getting back in (DESIGN-DRAFT3 §B), written once. A name comes from the
 * server's own answer: the admin who invited the person, or the other person on a help link.
 */

import { z } from "zod";

export const SIGN_IN_HELP_PATH = "/settings/password-and-sign-in";

/** A change that did not save, here and on the People page. */
export const CHANGE_NOT_SAVED = "That change couldn’t be saved. Try again.";
export const HELP_LINK_FAILED = "Could not make a link for this person. Try again.";
/**
 * No link was made: the person turned help on at an address that is no longer among those this server is set up
 * to use (whether an address answers now is not checked). Ruled by the design lead (#1418); `name` is the
 * person's name as the People list shows it.
 */
export function helpLinkAddressGone(name: string): string {
  return `${name} turned on sign-in help at an address this server no longer uses, so a link would not work. They can find other ways back in on the Forgot password page.`;
}

/** The recovery-code step while joining. */
export function joinHelpLabel(admin: string): string {
  return `Also let ${admin} help if I lose this code.`;
}
export const JOIN_HELP_FAILED = "Couldn’t turn on sign-in help. You can turn it on later in Settings, under My sign-in.";

/** Settings › My sign-in. */
export { ADMIN_HELP_SETTING_LABEL as SETTING_LABEL } from "pdpp-reference-implementation/forgot-password-words";
/**
 * What help does once on (design lead, #1418), in Settings after "On." and on the invite step's recovery-code
 * page. The link works in that browser for whoever is using it, so nothing here says an admin cannot use it.
 * "Anywhere else, use your recovery code." only once the person has a recovery code. The notice is left when a
 * link is used, not when one is made.
 */
export function helpOnSentences({ hasRecoveryCode }: { readonly hasRecoveryCode: boolean }): string {
  return [
    "An admin can make a one-use link that lets you choose a new password.",
    "It works only in the browser where you turned this on, for whoever is using it.",
    ...(hasRecoveryCode ? ["Anywhere else, use your recovery code."] : []),
    "If the link is used, you see a notice the next time you sign in.",
  ].join(" ");
}
export function settingOn(state: { readonly hasRecoveryCode: boolean }): string {
  return `On. ${helpOnSentences(state)}`;
}
/** Names the recovery code only once the person has one: many servers never offer it. */
export function settingOff({ hasRecoveryCode }: { readonly hasRecoveryCode: boolean }): string {
  return hasRecoveryCode ? "Off. Only your recovery code, or a device that is still signed in, gets you back in." : "Off.";
}
/** Under the switch while it is off. */
export const SETTING_OFF_DETAIL =
  "If you lose your password, an admin can make a one-use link that lets you choose a new one. The link works only in this browser, for whoever is using it. Turn this on only in a browser that is yours alone.";
export const SETTING_PASSWORD_PROMPT = "Enter your password to turn this on.";

/**
 * The notice at the top of Home after a link was used. The server knows the link was used in the person's
 * browser, not who used it, so it names who made the link and says nothing of who set the password.
 */
export function noticeSentence(helperName: string, date: string): string {
  const link = helperName ? `The sign-in help link ${helperName} made` : "A sign-in help link";
  return `${link} was used to set a new password on ${date}. If this wasn’t you, change your password and turn off sign-in help.`;
}

/** People, the admin's side. */
export function helpActionLabel(name: string): string {
  return `Help ${name} sign in again`;
}
export function linkMadeSentence(name: string): string {
  return `This link works only in the browser where ${name} turned on sign-in help. It works once, for 1 hour. Using it sets a new password for ${name} and signs ${name} out everywhere.`;
}

/** The link page. */
export const LINK_UNAVAILABLE = "This link can’t be used any more. Ask for a new one.";
export const LINK_SIGNED_IN = "Sign out first. This link is for someone signing in again.";
/** A link works only in the browser where the person turned help on. */
export const LINK_OTHER_BROWSER =
  "This link works only in the browser where you turned on sign-in help. Open it there, or use your recovery code.";
/** A link opened at another address than the one where the person turned help on (design lead, #1418). */
export const LINK_ADDRESS_CHANGED =
  "This link works only at the address where you turned on sign-in help. Open it there, or use your recovery code to sign in.";
export const LINK_USE_RECOVERY_CODE = "Use your recovery code";
/** The same two pages for a person with no recovery code: the Forgot password page lists what works for them. */
export const LINK_OTHER_BROWSER_NO_CODE = "This link works only in the browser where you turned on sign-in help. Open it there.";
export const LINK_ADDRESS_CHANGED_NO_CODE = "This link works only at the address where you turned on sign-in help. Open it there.";
export const LINK_OTHER_WAYS = "Other ways back in";
export const LINK_ENDS_SESSIONS = "This signs you out on every device and ends access for your scripts and tools.";

export const signInHelpState = z.object({
  available: z.boolean(),
  on: z.boolean(),
  hasRecoveryCode: z.boolean(),
  notice: z.object({ helperName: z.string(), usedAt: z.number() }).nullable(),
});
export type SignInHelpState = z.infer<typeof signInHelpState>;

const endReason = z.enum(["turned_off", "replaced", "access_ended", "admin_role_removed", "restored"]);
export const signInHelpEvent = z.object({
  id: z.string(),
  at: z.number(),
  kind: z.enum(["issued", "used", "expired", "cancelled"]),
  otherName: z.string(),
  reason: endReason.nullable(),
  role: z.enum(["helper", "person"]),
});
export type SignInHelpEvent = z.infer<typeof signInHelpEvent>;
export const signInHelpActivity = z.object({ events: z.array(signInHelpEvent) });

function endWords(event: SignInHelpEvent): string {
  const other = event.otherName || "someone who was removed";
  switch (event.reason) {
    case "turned_off":
      return event.role === "person" ? "you turned off sign-in help" : `${other} turned off sign-in help`;
    case "replaced":
      return "a newer link replaced it";
    case "access_ended":
      return "access was paused or removed";
    case "admin_role_removed":
      return event.role === "person" ? `${other} is no longer an admin` : "you are no longer an admin";
    case "restored":
      return "the server was restored from a backup";
    default:
      return "it can no longer be used";
  }
}

/** One Activity line, from the reader's side of the link. A used link says it was used, never by whom. */
export function activitySentence(event: SignInHelpEvent): string {
  const other = event.otherName || "someone who was removed";
  if (event.role === "person") {
    switch (event.kind) {
      case "issued":
        return `${other} made a link for you to choose a new password`;
      case "used":
        return `The sign-in help link ${other} made was used to set a new password. You were signed out on every device`;
      case "expired":
        return `${other}’s link expired unused`;
      default:
        return `${other}’s link was cancelled: ${endWords(event)}`;
    }
  }
  switch (event.kind) {
    case "issued":
      return `You made a link for ${other} to choose a new password`;
    case "used":
      return `The sign-in help link you made for ${other} was used to set a new password`;
    case "expired":
      return `Your link for ${other} expired unused`;
    default:
      return `Your link for ${other} was cancelled: ${endWords(event)}`;
  }
}
