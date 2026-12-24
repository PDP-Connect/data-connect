// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The catalog the page is built with (public/catalog.json, written by `pnpm run catalog:refresh`; for a preview build, pinned/catalog.json), and the wall it
// gives. Every service count in the page's copy is a <Count>, so the copy cannot disagree with the catalog; in the
// browser live-catalog.tsx updates the same spans when the published catalog has moved on.

import pinnedCatalog from "../../pinned/catalog.json";
import publishedCatalog from "../../public/catalog.json";
import { isPinnedBuild, pickBuiltCatalog } from "./catalog-source.ts";
import { byOffered, type CountName, countOf, readCatalog, type WallTier, wallState } from "./catalog.ts";
import { LIFE_AREAS, type LifeArea, openingMarks, SAME_SERVICE, type Source } from "./life.ts";
import { bundledIconIdentities, hasConnectorIcon } from "../../../console/src/app/(console)/lib/resolve-connector-icon.ts";
import { onWallIds, offeredIds } from "./stage-live.ts";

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

/** The ids of the services the built catalog offers: what the wall's own sentence is held to. */
export const BUILT_OFFERED: ReadonlySet<string> = new Set(offeredIds(BUILT_WALL.tiers));

/** The ids of every service the wall shows, offered or in development: what the opening's marks and cards are held to. */
export const BUILT_ON_WALL: ReadonlySet<string> = new Set(onWallIds(BUILT_WALL.tiers));

export const BUILT_AREAS = wallAreas(LIFE_AREAS, BUILT_WALL.tiers);

/** A count of services from the catalog, marked so the live catalog can change it. */
export function Count({ counts = BUILT_WALL.counts, tier }: { counts?: Readonly<Record<WallTier, number>>; tier: CountName }) {
  return (
    <span className="site-count" data-count={tier}>
      {countOf(counts, tier)}
    </span>
  );
}

/**
 * The services the opening draws a mark for, one per place of its stage (STAGE_TILES in life.ts, with the replacements for a service the wall
 * does not show or the app has no icon for): any service on the wall, offered or in development.
 */
export const stageServices = (areas: readonly LifeArea[], tiers: Readonly<Record<string, WallTier>>): Source[] => {
  const icons = bundledIconIdentities();
  const named = new Map(areas.flatMap((area) => area.sources).map((source) => [source.id, source] as const));
  return openingMarks((id) => tiers[id] !== undefined && named.has(id) && hasConnectorIcon(icons, [id])).flatMap((id) => named.get(id) ?? []);
};

export const STAGE_SERVICES = stageServices(LIFE_AREAS, BUILT_WALL.tiers);
