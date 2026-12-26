// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The places the page says how many services there are: the opening paragraph (how many are offered) and the legend above the wall (how many are
// offered and how many are in development). The words that count what is offered go when none is (hiddenAt). The build chooses by the catalog it is
// built with; live-catalog.tsx chooses again when the browser learns of a newer one.

import type { WallTier } from "./catalog.ts";
import { hiddenAt, IN_DEVELOPMENT } from "./catalog.ts";
import { BUILT_WALL, builtKinds, Count } from "./built-catalog.tsx";
import { KindsSentence } from "./kinds-sentence.tsx";
import { MORE, WORK_TODAY } from "./sentences.ts";

type Counts = Readonly<Record<WallTier, number>>;

/** The opening paragraph: what the app does, naming services a person can add today, how many there are, and that more are in development. */
export function OpeningParagraph({ counts = BUILT_WALL.counts }: { counts?: Counts }) {
  return (
    <>
      <KindsSentence kinds={builtKinds("opening")} which="opening" />{" "}
      <span data-counts="some" hidden={hiddenAt("some", counts.offered)}>
        <Count counts={counts} tier="offered" /> {WORK_TODAY}{" "}
      </span>
      {MORE}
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
