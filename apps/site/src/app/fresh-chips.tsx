// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The chips of the "New" card as the build draws them: a service the catalog lists that the wall has no place for. The browser draws the same chip
// (the template in live-catalog.tsx) for a service a newer catalog brings. Every service the catalog counts has a chip, so the opening's number and the
// key above the wall are the count of chips drawn.

import { IN_DEVELOPMENT, type WallExtra } from "./catalog.ts";

export function FreshChips({ extras }: { extras: readonly WallExtra[] }) {
  return extras.map((extra) => (
    <li className="site-chip" data-key={extra.key} data-tier={extra.tier} key={extra.key}>
      <span aria-hidden="true" className="site-chip__letter">
        {Array.from(extra.name)[0]?.toUpperCase() ?? ""}
      </span>
      <span className="site-chip__name">{extra.name}</span>
      <span className="sr-only site-chip__status">, {IN_DEVELOPMENT}</span>
    </li>
  ));
}

/** The "New" card's list: empty, as the page has always drawn it, when the catalog lists nothing the wall lacks. */
export function FreshSources({ extras }: { extras: readonly WallExtra[] }) {
  return extras.length === 0 ? (
    <ul className="site-area__sources" />
  ) : (
    <ul className="site-area__sources">
      <FreshChips extras={extras} />
    </ul>
  );
}
