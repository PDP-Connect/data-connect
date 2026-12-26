// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The one place the page says how many services there are: the opening paragraph; and the key above the wall. The words that count go when there is none (hiddenAt). The build
// chooses by the catalog it is built with; live-catalog.tsx chooses again when the browser learns of a newer one.

import type { WallTier } from "./catalog.ts";
import { COMING_NEXT, hiddenAt } from "./catalog.ts";
import { BUILT_WALL, builtKinds, Count } from "./built-catalog.tsx";
import { KindsSentence } from "./kinds-sentence.tsx";
import { OPENING_END } from "./sentences.ts";

type Counts = Readonly<Record<WallTier, number>>;

/** The opening paragraph: what the app gathers, from how many services, and what for. */
export function OpeningParagraph({ counts = BUILT_WALL.counts }: { counts?: Counts }) {
  return (
    <>
      <KindsSentence kinds={builtKinds("opening")} which="opening" />{" "}
      <span data-counts="some" hidden={hiddenAt("some", counts.offered)}>
        from <Count counts={counts} tier="offered" /> services{" "}
      </span>
      {OPENING_END}
    </>
  );
}

/** The key above the wall: what the lighter chip means. */
export function Legend() {
  return (
    <p className="site-legend">
      <span className="site-legend__item">
        <span aria-hidden="true" className="site-legend__swatch" />
        {COMING_NEXT}
      </span>
    </p>
  );
}
