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
/** The person's browser was set up at an address this server no longer answers at, so a link could not work. */
export const HELP_LINK_ADDRESS_GONE =
  "This person turned on admin help at an address this DataConnect no longer uses, so a link would not work. They can use their recovery code instead.";

/** The recovery-code step while joining. */
export function joinHelpLabel(admin: string): string {
  return `Also let ${admin} help if I lose this code.`;
}
export function joinHelpDetail(admin: string): string {
  return `${admin} could then reset my sign-in. You’d see a notice the next time you sign in, and so would every device you use.`;
}
export const JOIN_HELP_FAILED = "Couldn’t turn on admin help. You can turn it on later in Settings, under Password and sign-in.";

/** Settings › Password and sign-in. */
export const SETTING_LABEL = "Let an admin help me get back in";
export const SETTING_ON =
  "On. An admin can make a one-use link that lets you choose a new password. It works only in the browser where you turned this on. Anywhere else, use your recovery code. If the link is used, you see a notice the next time you sign in.";
export const SETTING_OFF = "Off. Only your recovery code, or a device that is still signed in, gets you back in.";
export const SETTING_PASSWORD_PROMPT = "Enter your password to turn this on.";

/** The notice at the top of Home after a link was used. */
export function noticeSentence(helperName: string, date: string): string {
  return `${helperName || "An admin"} reset your sign-in on ${date}. If this wasn’t you, change your password and turn off admin help.`;
}

/** People, the admin's side. */
export function helpActionLabel(name: string): string {
  return `Help ${name} sign in again`;
}
export function linkMadeSentence(name: string): string {
  return `This link works once, for 1 hour, and only in the browser where ${name} turned on admin help. Send it only to ${name}. It lets ${name} choose a new password and signs ${name} out everywhere. You won’t see the password.`;
}

/** The link page. */
export const LINK_UNAVAILABLE = "This link can’t be used any more. Ask for a new one.";
export const LINK_SIGNED_IN = "Sign out first. This link is for someone signing in again.";
/** The admin holds the link too, so it works only where the person turned help on. */
export const LINK_OTHER_BROWSER =
  "This link works only in the browser where you turned on sign-in help. Open it there, or use your recovery code.";
export const LINK_ADDRESS_CHANGED =
  "This link no longer works, because this server’s address has changed. Use your recovery code to sign in.";
export const LINK_USE_RECOVERY_CODE = "Use your recovery code";
export const LINK_ENDS_SESSIONS = "This signs you out on every device and ends access for your scripts and tools.";

export const signInHelpState = z.object({
  available: z.boolean(),
  on: z.boolean(),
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
      return event.role === "person" ? "you turned off admin help" : `${other} turned off admin help`;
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

/** One Activity line, from the reader's side of the link. */
export function activitySentence(event: SignInHelpEvent): string {
  const other = event.otherName || "someone who was removed";
  if (event.role === "person") {
    switch (event.kind) {
      case "issued":
        return `${other} made a link for you to choose a new password.`;
      case "used":
        return `You chose a new password with ${other}’s link. You were signed out everywhere.`;
      case "expired":
        return `${other}’s link expired unused.`;
      default:
        return `${other}’s link was cancelled: ${endWords(event)}.`;
    }
  }
  switch (event.kind) {
    case "issued":
      return `You made a link for ${other} to choose a new password.`;
    case "used":
      return `${other} chose a new password with your link.`;
    case "expired":
      return `Your link for ${other} expired unused.`;
    default:
      return `Your link for ${other} was cancelled: ${endWords(event)}.`;
  }
}
