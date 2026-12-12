// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { STREAM_REACH_MESSAGE } from "./stream-reach-diagnostics.ts";

/** The one sentence for a browser DataConnect cannot reach, wherever the cause came from. */
export const COULDNT_REACH_BROWSER = "Couldn’t reach the browser.";

/** What a lost browser means for the sign-in. */
export const LOST_BROWSER_MEANS = "The sign-in can’t go on until the browser is back.";

/** Authored browser failures shared by the viewer and its owner-facing classifier. */
export const BROWSER_TROUBLE = {
  unavailable: "The browser isn’t available right now.",
  expired: "This browser session expired. Try again.",
  incomplete: "The browser opened, but its connection was incomplete.",
  startFailed: "The browser could not start. Try again.",
  viewportFailed: "The secure browser viewport could not be applied.",
} as const;

/** Every sentence the sign-in helper itself writes about a browser it cannot use. */
const AUTHORED_SENTENCES = [
  COULDNT_REACH_BROWSER,
  LOST_BROWSER_MEANS,
  ...Object.values(BROWSER_TROUBLE),
  "Opening the browser…",
  ...Object.values(STREAM_REACH_MESSAGE),
];

/**
 * Older code and the wire may still send these sentences with a straight
 * apostrophe. Accept that spelling as an input, and show only the curly form.
 */
const AUTHORED = new Map<string, string>(
  AUTHORED_SENTENCES.flatMap((sentence) => [
    [sentence, sentence],
    [sentence.replaceAll("’", "'"), sentence],
  ]),
);

/**
 * Words for the owner, from a closed set: a sentence DataConnect wrote passes; anything else (a raw
 * technical message, text a server sent, a status that echoes input) becomes the one plain sentence.
 */
export function plainBrowserTrouble(message: string | null | undefined): string {
  const text = (message ?? "").trim();
  const authored = AUTHORED.get(text);
  if (authored) return authored;
  const unknownBase = STREAM_REACH_MESSAGE.unknown;
  return text.startsWith(`${unknownBase} (error `) ? unknownBase : COULDNT_REACH_BROWSER;
}

/** What "Try again" does for a failed remote surface: a viewport problem is retried on the same session. */
export type SurfaceErrorKind = "mount" | "viewport";
export function retryPlan(kind: SurfaceErrorKind): "new-session" | "same-session" {
  return kind === "viewport" ? "same-session" : "new-session";
}
