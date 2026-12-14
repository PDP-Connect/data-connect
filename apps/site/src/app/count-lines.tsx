// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The two places the page says how many services there are: the line under the opening sentence, and the legend above the wall. Each is
// written for "some services offered" and, beside it, for none (a line that counts none as a number of services is wrong), and only one shows
// (hiddenAt). The build chooses by the catalog it is built with; live-catalog.tsx chooses again when the browser learns of a newer one.

import type { WallTier } from "./catalog.ts";
import { hiddenAt, IN_DEVELOPMENT } from "./catalog.ts";
import { BUILT_WALL, Count } from "./built-catalog.tsx";

type Counts = Readonly<Record<WallTier, number>>;

/** The line under the opening sentence. */
export function OpeningCount({ counts = BUILT_WALL.counts }: { counts?: Counts }) {
  return (
    <span className="site-open__count">
      <span data-counts="some" hidden={hiddenAt("some", counts.offered)}>
        It works with <Count counts={counts} tier="offered" /> services today; <Count counts={counts} tier="development" /> more are {IN_DEVELOPMENT}.
      </span>
      <span data-counts="none" hidden={hiddenAt("none", counts.offered)}>
        <Count counts={counts} tier="development" /> services are {IN_DEVELOPMENT}.
      </span>
    </span>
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
