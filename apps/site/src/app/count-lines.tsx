// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The places the page says how many services there are: the opening paragraph (every service the wall shows) and the legend above the wall
// (how many are offered and how many are in development). The legend is written for "some services offered" and, beside it, for none, and only
// one shows (hiddenAt). The build chooses by the catalog it is built with; live-catalog.tsx chooses again when the browser learns of a newer one.

import type { WallTier } from "./catalog.ts";
import { hiddenAt, IN_DEVELOPMENT } from "./catalog.ts";
import { BUILT_WALL, Count } from "./built-catalog.tsx";
import { OPENING } from "./sentences.ts";

type Counts = Readonly<Record<WallTier, number>>;

/** The opening paragraph: the kinds of data in fixed words, and how many services the wall shows (offered and in development together). */
export function OpeningParagraph({ counts = BUILT_WALL.counts }: { counts?: Counts }) {
  return (
    <>
      {OPENING.before}
      <Count counts={counts} tier="total" />
      {OPENING.after}
    </>
  );
}

/** The legend above the wall: the two looks of a chip, explained once, with how many of each. With none offered, the half that counts them goes. */
export function Legend({ counts = BUILT_WALL.counts }: { counts?: Counts }) {
  return (
    <p className="site-legend">
      <span className="site-legend__item" data-counts="some" hidden={hiddenAt("some", counts.offered)}>
        <span aria-hidden="true" className="site-legend__swatch" data-tier="offered" />
        <span>
          <Count counts={counts} tier="offered" /> data sources today
        </span>
      </span>
      <span className="site-legend__item">
        <span aria-hidden="true" className="site-legend__swatch" data-tier="development" />
        <span>
          <Count counts={counts} tier="development" /> {IN_DEVELOPMENT}
        </span>
      </span>
    </p>
  );
}
