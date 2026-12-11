// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ConsoleNotFoundPage } from "./components/console-not-found-page.tsx";

/**
 * Console not-found page (App Router convention). Any page in the console
 * that calls `notFound()` renders this inside the shared frame, so the menu
 * stays and the person has one way back. Addresses that match no route at
 * all, and pages outside the console group (for example `/consent`), use the
 * root not-found instead.
 */
export default function ConsoleNotFound() {
  return <ConsoleNotFoundPage href="/" label="Go to Home" />;
}
