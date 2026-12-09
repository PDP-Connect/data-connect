"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Button, buttonClass } from "./button.tsx";

/** The one label for reading a page's data again by hand. No page tells a person to reload or refresh. */
export const TRY_AGAIN_LABEL = "Try again";

/**
 * "Try again" for a part of a page whose data could not be read: it asks the server for the page again.
 * Put it after the sentence that says what could not be read, never in place of it. It needs no router,
 * so it also draws inside a view that is rendered on its own.
 */
export function TryAgain({ tone = "outlined" }: { tone?: "filled" | "outlined" | "quiet" }) {
  return (
    <Button onClick={() => window.location.reload()} tone={tone}>
      {TRY_AGAIN_LABEL}
    </Button>
  );
}

/**
 * "Try again" that goes to an address the page already knows (the page itself, or one query away), drawn as a button.
 * Use it where the retry must keep an exact destination; use TryAgain where asking the server for this page is enough.
 */
export function TryAgainLink({ href, tone = "outlined" }: { href: string; tone?: "filled" | "outlined" }) {
  return (
    <a className={buttonClass({ tone })} href={href}>
      {TRY_AGAIN_LABEL}
    </a>
  );
}
