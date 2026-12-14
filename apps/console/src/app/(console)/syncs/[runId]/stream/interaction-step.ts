// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const CODE_PROMPT = /\bcode\b/i;

/**
 * The step line of the helper's instruction panel, taken from what the run is asking the person for.
 * A connector that has the person type the code into the service's own page sends a browser step
 * (`manual_action`), not an `otp` field, so its message is the only place that says it is a code.
 */
export function interactionStepLabel(kind: string | undefined | null, message?: string | null): string {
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
  return isCodeStep(kind, message) ? "I’ve entered the code" : "I’ve signed in";
}
