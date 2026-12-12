// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The catalog the page is built with (public/catalog.json, written by `pnpm run catalog:refresh`), and the wall it
// gives. Every service count in the page's copy is a <Count>, so the copy cannot disagree with the catalog; in the
// browser live-catalog.tsx updates the same spans when the published catalog has moved on.

import builtCatalog from "../../public/catalog.json";
import { readCatalog, type WallTier, wallState } from "./catalog.ts";
import { LIFE_AREAS, type LifeArea, SAME_SERVICE, type Source } from "./life.ts";

export const BUILT_CATALOG = readCatalog(builtCatalog);

export const BUILT_WALL = wallState(BUILT_CATALOG, LIFE_AREAS, SAME_SERVICE);

/** The wall's areas as built: only the services the catalog lists, and no area left empty. LIFE_AREAS keeps the grouping. */
export const wallAreas = (areas: readonly LifeArea[], tiers: Readonly<Record<string, WallTier>>): LifeArea[] =>
  areas.map((area) => ({ ...area, sources: area.sources.filter((source) => tiers[source.id] !== undefined) })).filter((area) => area.sources.length > 0);

export const BUILT_AREAS = wallAreas(LIFE_AREAS, BUILT_WALL.tiers);

/** A count of services from the catalog, marked so the live catalog can change it. */
export function Count({ tier }: { tier: WallTier }) {
  return (
    <span className="site-count" data-count={tier}>
      {BUILT_WALL.counts[tier]}
    </span>
  );
}

/** The services a person can add today, in the wall's order: the marks around the opening's card. */
export const stageServices = (areas: readonly LifeArea[], tiers: Readonly<Record<string, WallTier>>): Source[] =>
  areas.flatMap((area) => area.sources).filter((source) => tiers[source.id] === "offered");

export const STAGE_SERVICES = stageServices(LIFE_AREAS, BUILT_WALL.tiers);
