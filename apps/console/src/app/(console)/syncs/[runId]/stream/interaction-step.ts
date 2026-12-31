// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { instructionParagraphs } from "../../../lib/instruction-paragraphs.ts";

const CODE_PROMPT = /\bcode\b/i;
// One sentence that only asks the person to sign in ("Sign in to Example in the browser."), with nothing else to do.
const PLAIN_SIGN_IN = /^(?:please\s+)?(?:sign|log)\s?in\b(?![^.!?]*\b(?:then|and)\b)[^.!?,;]*[.!?]?$/i;

/**
 * The step line of the helper's instruction panel, taken from what the run is asking the person for.
 * A connector that has the person type the code into the service's own page sends a browser step
 * (`manual_action`), not an `otp` field, so its message is the only place that says it is a code.
 */
export function guidedBrowserInstructions(kind: string | undefined | null, message?: string | null): string[] | null {
  if (kind !== "manual_action" || !message) return null;
  const paragraphs = instructionParagraphs(message);
  return paragraphs.length > 1 ? paragraphs : null;
}

export function interactionStepLabel(kind: string | undefined | null, message?: string | null): string | false {
  if (guidedBrowserInstructions(kind, message)) return false;
  return isCodeStep(kind, message) ? "Step 2 of 2: Enter the security code" : "Step 1 of 2: Sign in";
}

/** A code step: the helper's own code field, or a browser step whose message asks for a code. */
export function isCodeStep(kind: string | undefined | null, message?: string | null): boolean {
  return kind === "otp" || (message ? CODE_PROMPT.test(message) : false);
}

/**
 * The button that ends the step says what the step asked for. A code typed into the helper is submitted with
 * Continue; a code the person types into the service's own page is confirmed with "I've entered the code", and
 * only a sign-in step is confirmed with "I've signed in".
 */
export function interactionDoneLabel(kind: string | undefined | null, message?: string | null): string {
  if (kind === "otp") return "Continue";
  if (guidedBrowserInstructions(kind, message)) return "I’ve done this";
  return isCodeStep(kind, message) ? "I’ve entered the code" : "I’ve signed in";
}

/**
 * The instruction line of a browser step. A plain sign-in prompt, or none, points at the page, which is where the
 * person signs in. Any other message is the connector's own instruction ("Approve the push notification on your
 * phone", or where a code arrives) and is shown as written.
 */
export function interactionInstruction(
  kind: string | undefined | null,
  message: string | null | undefined,
  pointer: string,
): string {
  const words = message?.trim() ?? "";
  if (kind !== "manual_action" || isCodeStep(kind, words)) return words;
  return !words || PLAIN_SIGN_IN.test(words) ? pointer : words;
}
