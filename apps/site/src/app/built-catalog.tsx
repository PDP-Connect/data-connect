// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The catalog the page is built with (public/catalog.json, written by `pnpm run catalog:refresh`), and the wall it
// gives. Every service count in the page's copy is a <Count>, so the copy cannot disagree with the catalog; in the
// browser live-catalog.tsx updates the same spans when the published catalog has moved on.

import builtCatalog from "../../public/catalog.json";
import { readCatalog, type WallTier, wallState } from "./catalog.ts";
import { LIFE_AREAS, SAME_SERVICE } from "./life.ts";

export const BUILT_CATALOG = readCatalog(builtCatalog);

export const BUILT_WALL = wallState(BUILT_CATALOG, LIFE_AREAS, SAME_SERVICE);

/** A count of services from the catalog, marked so the live catalog can change it. */
export function Count({ tier }: { tier: WallTier }) {
  return (
    <span className="site-count" data-count={tier}>
      {BUILT_WALL.counts[tier]}
    </span>
  );
}
