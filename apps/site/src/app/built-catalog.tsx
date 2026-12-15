// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The catalog the page is built with (public/catalog.json, written by `pnpm run catalog:refresh`; for a preview build, pinned/catalog.json), and the wall it
// gives. Every service count in the page's copy is a <Count>, so the copy cannot disagree with the catalog; in the
// browser live-catalog.tsx updates the same spans when the published catalog has moved on.

import pinnedCatalog from "../../pinned/catalog.json";
import publishedCatalog from "../../public/catalog.json";
import { isPinnedBuild, pickBuiltCatalog } from "./catalog-source.ts";
import { byOffered, readCatalog, type WallTier, wallState } from "./catalog.ts";
import { LIFE_AREAS, type LifeArea, SAME_SERVICE, type Source } from "./life.ts";
import { offeredIds } from "./stage-live.ts";

/** A build from the pinned catalog (SITE_PINNED_CATALOG=1), for a release whose services are not yet in the published catalog, and asking no newer one. The page reads like any other; the Worker tells it apart by the marker file. */
export const PINNED_BUILD = isPinnedBuild(process.env.SITE_PINNED_CATALOG);

/** The catalog the whole page is built with: every mark, card, count, chip and sentence reads it, and this is the one place that picks the copy. */
export const BUILT_CATALOG = readCatalog(pickBuiltCatalog(process.env.SITE_PINNED_CATALOG, publishedCatalog, pinnedCatalog));

export const BUILT_WALL = wallState(BUILT_CATALOG, LIFE_AREAS, SAME_SERVICE);

/**
 * The wall's areas as built: only the services the catalog lists, no area left empty, and the areas with the most services
 * offered today first (byOffered). LIFE_AREAS keeps the grouping and the order the ties fall back to.
 */
export const wallAreas = (areas: readonly LifeArea[], tiers: Readonly<Record<string, WallTier>>): LifeArea[] =>
  byOffered(
    areas.map((area) => ({ ...area, sources: area.sources.filter((source) => tiers[source.id] !== undefined) })).filter((area) => area.sources.length > 0),
    (area) => area.sources.filter((source) => tiers[source.id] === "offered").length,
  );

/** The ids of the services the built catalog offers: what the marks, the cards and the sentences' kinds are all held to. */
export const BUILT_OFFERED: ReadonlySet<string> = new Set(offeredIds(BUILT_WALL.tiers));

export const BUILT_AREAS = wallAreas(LIFE_AREAS, BUILT_WALL.tiers);

/** A count of services from the catalog, marked so the live catalog can change it. */
export function Count({ counts = BUILT_WALL.counts, tier }: { counts?: Readonly<Record<WallTier, number>>; tier: WallTier }) {
  return (
    <span className="site-count" data-count={tier}>
      {counts[tier]}
    </span>
  );
}

/** The services a person can add today, in the order LIFE_AREAS lists them: the marks around the opening's card. */
export const stageServices = (areas: readonly LifeArea[], tiers: Readonly<Record<string, WallTier>>): Source[] =>
  areas.flatMap((area) => area.sources).filter((source) => tiers[source.id] === "offered");

export const STAGE_SERVICES = stageServices(LIFE_AREAS, BUILT_WALL.tiers);
