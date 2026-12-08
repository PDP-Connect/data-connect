"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { buttonClass } from "./button.tsx";

/** The one label for reading a page's data again by hand. No page tells a person to reload or refresh. */
export const TRY_AGAIN_LABEL = "Try again";

/**
 * "Try again" for a part of a page whose data could not be read: it asks the server for the page again.
 * Put it after the sentence that says what could not be read, never in place of it. It needs no router,
 * so it also draws inside a view that is rendered on its own.
 */
export function TryAgain({ tone = "outlined" }: { tone?: "filled" | "outlined" | "quiet" }) {
  return (
    <button className={buttonClass({ tone })} onClick={() => window.location.reload()} type="button">
      {TRY_AGAIN_LABEL}
    </button>
  );
}
