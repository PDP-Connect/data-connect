// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The published connector catalog, in the small shape the page needs, and what it means for the wall of services.
// The catalog lists connectors; the wall shows services. Pure: no DOM and no fetch, so the build, the browser, the
// Worker and the refresh script all read the catalog the same way.

import { isSourceOfferedInAdd } from "../../../console/src/app/(console)/lib/source-setup-development.ts";

export type Tier = "supported" | "preview" | "development";

/** How a person sets a connector up, as far as the page needs it: a command on the computer that has the data, a file they export, or their account. */
export type Setup = "computer" | "file" | "account";

/** What the page knows of a service: released or in preview, so it counts, or still being built. A chip still being built is drawn lighter, and the key above the wall says what that means (COMING_NEXT). */
export type WallTier = "offered" | "development";

/** What the page calls a service still being built, in the key above the wall and on its chip for a screen reader. */
export const COMING_NEXT = "Coming next";

/** The names a <Count> may carry. */
export const isWallTier = (value: string | undefined): value is WallTier => value === "offered" || value === "development";

export interface CatalogEntry {
  /** The connector key, hyphens made underscores to match the wall's ids. */
  readonly key: string;
  readonly name: string;
  readonly tier: Tier;
  readonly setup: Setup;
}

export interface Catalog {
  readonly generated_at: string;
  readonly source_commit: string;
  readonly connectors: readonly CatalogEntry[];
}

/** The part of a wall area the catalog is matched against: ids and names only, so it can travel to the browser. */
export interface WallArea {
  readonly sources: readonly { readonly id: string; readonly name: string }[];
}

export interface WallExtra {
  readonly key: string;
  readonly name: string;
  readonly tier: WallTier;
}

export interface WallState {
  /** The tier of every wall service the catalog lists, by its id. A wall service the catalog has no connector for is absent: it is neither shown nor counted. */
  readonly tiers: Readonly<Record<string, WallTier>>;
  /** Services in the catalog the wall does not know yet. */
  readonly extras: readonly WallExtra[];
  readonly counts: Readonly<Record<WallTier, number>>;
  /** The ids of the offered wall services that work from a file the person exports. */
  readonly files: readonly string[];
}

const TIERS: readonly Tier[] = ["supported", "preview", "development"];
const SETUPS: readonly Setup[] = ["computer", "file", "account"];

/** The catalog writes keys with hyphens; the wall and its marks use underscores. The one place they meet. */
export const normaliseKey = (key: string): string => key.replace(/-/g, "_");

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") throw new Error(`catalog: ${what} is not a string`);
  return value;
}

function tier(value: unknown, what: string): Tier {
  if (!TIERS.includes(value as Tier)) throw new Error(`catalog: ${what} has unknown tier ${JSON.stringify(value)}`);
  return value as Tier;
}

function setup(value: unknown, what: string): Setup {
  if (!SETUPS.includes(value as Setup)) throw new Error(`catalog: ${what} has unknown setup ${JSON.stringify(value)}`);
  return value as Setup;
}

/** The names a manifest may give to a setup by file, as the server reads them (reference-implementation/server/connection-setup-plan.ts). */
const FILE_MODALITIES: ReadonlySet<unknown> = new Set(["manual_or_upload", "manual-upload", "manual_upload", "file_import", "upload"]);

/**
 * How the app sets a connector up, from its registry entry or its manifest: the same answer as the server's classifyConnectorSetupModality, cut
 * down to the three the page tells apart. catalog.test.ts holds the two together over every shipped connector.
 */
export function setupOf(item: Readonly<Record<string, unknown>>): Setup {
  const modality = isRecord(item.setup) ? item.setup.modality : undefined;
  if (FILE_MODALITIES.has(modality)) return "file";
  const bindings = isRecord(item.runtime_requirements) && isRecord(item.runtime_requirements.bindings) ? item.runtime_requirements.bindings : {};
  return modality !== "static_secret" && Object.hasOwn(bindings, "filesystem") ? "computer" : "account";
}

function build(raw: unknown, entry: (item: Record<string, unknown>, index: number) => CatalogEntry): Catalog {
  if (!isRecord(raw) || !Array.isArray(raw.connectors)) throw new Error("catalog: no connectors list");
  const connectors = raw.connectors.map((item: unknown, index) => {
    if (!isRecord(item)) throw new Error(`catalog: connector ${index} is not an object`);
    return entry(item, index);
  });
  return {
    connectors: [...connectors].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    generated_at: text(raw.generated_at, "generated_at"),
    source_commit: text(raw.source_commit, "source_commit"),
  };
}

/** The registry's catalog, checked and cut down to what the page needs. Throws on a shape it does not know. */
export function trimCatalog(raw: unknown): Catalog {
  return build(raw, (item, index) => ({
    key: normaliseKey(text(item.connector_key, `connector ${index} key`)),
    name: text(item.display_name, `connector ${index} name`),
    setup: setupOf(item),
    tier: tier(item.tier, `connector ${index}`),
  }));
}

/** A catalog already in the page's shape (public/catalog.json, or the Worker's answer), checked. */
export function readCatalog(raw: unknown): Catalog {
  return build(raw, (item, index) => ({
    key: normaliseKey(text(item.key, `connector ${index} key`)),
    name: text(item.name, `connector ${index} name`),
    setup: setup(item.setup, `connector ${index}`),
    tier: tier(item.tier, `connector ${index}`),
  }));
}

const RANK: Readonly<Record<Tier, number>> = { development: 2, preview: 1, supported: 0 };
/** What decides whether a connector is offered: its tier and how it is set up. */
type Listing = Pick<CatalogEntry, "tier" | "setup">;
/** Counted when a person can add it in the app and it is past development: released and preview services alike (Tim, 25 December). */
const isOffered = (listing: Listing): boolean => listing.tier !== "development" && isSourceOfferedInAdd({ onThisComputer: listing.setup === "computer", tier: listing.tier }, { deviceSources: true, earlyFeatures: true });
const wallTier = (listing: Listing): WallTier => (isOffered(listing) ? "offered" : "development");
/** The better of two connectors for one service: one the app offers, then the better tier; the first when they tie. */
const best = <T extends Listing>(a: T, b: T): T => {
  if (isOffered(a) !== isOffered(b)) return isOffered(a) ? a : b;
  return RANK[b.tier] < RANK[a.tier] ? b : a;
};

const listingOf = ({ setup, tier }: Listing): Listing => ({ setup, tier });

/** What the page says over the "New" card: the one line both the build and the browser show, since the card holds services of either. */
export const NEW_CARD_LINE = "Newly added to the catalog.";

/** A connector's name without its way of collecting: "Oura (Browser Sign-In)" is Oura. */
export const serviceName = (name: string): string => name.replace(/\s*\([^)]*\)/g, "").trim();

/**
 * The catalog's entries with a key listed more than once made one, before anything is told apart as a wall service or an extra: the tier and setup of the
 * better entry (best), and one name, the first name the wall knows (it matches a wall service) when any does, else the first. So a service listed twice under names
 * that would be classified differently is still one service, on the wall or in "New", never both. A key listed under two names that the wall knows as two
 * different services is an AmbiguousKeyError: the build stops, and the browser refuses that catalog (newerWall). The build and the browser both read the catalog
 * through wallState, which does this first, so they cannot differ.
 */
export function collapseConnectors(catalog: Catalog, areas: readonly WallArea[], sameService: Readonly<Record<string, string>>): CatalogEntry[] {
  const index = wallIndex(areas, sameService);
  const one = new Map<string, { entry: CatalogEntry; service: string | undefined }>();
  for (const connector of catalog.connectors) {
    const service = index.of(connector);
    const have = one.get(connector.key);
    if (!have) {
      one.set(connector.key, { entry: connector, service });
      continue;
    }
    // Two names the wall knows as two different services: never guess which one the key is.
    if (service !== undefined && have.service !== undefined && service !== have.service) throw new AmbiguousKeyError(connector.key, have.entry.name, connector.name, have.service, service);
    const known = service !== undefined && have.service === undefined;
    one.set(connector.key, { entry: { ...(known ? connector : have.entry), ...listingOf(best(have.entry, connector)) }, service: have.service ?? service });
  }
  return [...one.values()].map((value) => value.entry);
}

/** One key listed under two names that the wall knows as two different services. The catalog cannot say which service the key is, so nothing is drawn from it. */
export class AmbiguousKeyError extends Error {
  constructor(readonly key: string, readonly firstName: string, readonly secondName: string, readonly firstService: string, readonly secondService: string) {
    super(`the catalog lists the key "${key}" as both "${firstName}" (the wall's ${firstService}) and "${secondName}" (the wall's ${secondService}), two different services`);
    this.name = "AmbiguousKeyError";
  }
}

/** Which wall service a connector is, if any: its own key, else the one it is another way to collect (sameService), else the one its name says. */
function wallIndex(areas: readonly WallArea[], sameService: Readonly<Record<string, string>>) {
  const ids = areas.flatMap((area) => area.sources.map((source) => source.id));
  const byName = new Map(areas.flatMap((area) => area.sources.map((source) => [source.name.toLowerCase(), source.id] as const)));
  const of = (connector: CatalogEntry): string | undefined => {
    const id = ids.includes(connector.key) ? connector.key : sameService[connector.key] ?? byName.get(serviceName(connector.name).toLowerCase());
    return id !== undefined && ids.includes(id) ? id : undefined;
  };
  return { ids, of };
}

/**
 * What the catalog says about each service on the wall. A service is offered when one of its connectors is (isOffered):
 * released or in preview, whichever way it is set up. A wall service the catalog has no connector for is not in `tiers` at all: the wall
 * shows only what the catalog lists, and a service returns by itself when a catalog lists it. A connector neither on the wall
 * nor in sameService is matched by name to a wall service (another way to collect it), else it is an extra service.
 * A key listed twice is one connector first (collapseConnectors).
 */
export function wallState(catalog: Catalog, areas: readonly WallArea[], sameService: Readonly<Record<string, string>>): WallState {
  const { ids, of } = wallIndex(areas, sameService);
  const found = new Map<string, Listing>();
  const extras = new Map<string, CatalogEntry>();
  for (const connector of collapseConnectors(catalog, areas, sameService)) {
    const id = of(connector);
    if (id !== undefined) {
      const have = found.get(id);
      found.set(id, have ? best(have, connector) : connector);
      continue;
    }
    const name = serviceName(connector.name) || connector.name;
    const extra = extras.get(name.toLowerCase());
    extras.set(name.toLowerCase(), extra ? { ...extra, ...listingOf(best(extra, connector)) } : { ...connector, name });
  }
  const tiers: Record<string, WallTier> = Object.fromEntries(ids.flatMap((id) => {
    const listing = found.get(id);
    return listing ? [[id, wallTier(listing)] as const] : [];
  }));
  const extraList = [...extras.values()].map((extra) => ({ key: extra.key, name: extra.name, tier: wallTier(extra) }));
  const all = [...Object.values(tiers), ...extraList.map((extra) => extra.tier)];
  return {
    counts: { development: all.filter((value) => value === "development").length, offered: all.filter((value) => value === "offered").length },
    extras: extraList,
    files: ids.filter((id) => tiers[id] === "offered" && found.get(id)?.setup === "file"),
    tiers,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a fetched catalog may replace the built one: only when both can be dated, it is not older, and it is not dated later than a day from now (a
 * catalog from the future would outrank every real one). A date that does not parse on either side is "cannot tell", and the page keeps the catalog it
 * was built with rather than swap to one it cannot show to be newer.
 */
export function isNewer(live: Catalog, built: { readonly generated_at: string }, now: number = Date.now()): boolean {
  const at = Date.parse(live.generated_at);
  const was = Date.parse(built.generated_at);
  return !Number.isNaN(at) && !Number.isNaN(was) && at >= was && at <= now + DAY_MS;
}

/**
 * What a fetched catalog makes of the wall, or null when the page keeps what it was built with: the catalog is not newer (isNewer), or it lists no service
 * the wall draws, so taking it would leave the wall with no chip at all.
 */
export function newerWall(live: Catalog, built: { readonly generated_at: string }, areas: readonly WallArea[], sameService: Readonly<Record<string, string>>, now: number = Date.now()): WallState | null {
  if (!isNewer(live, built, now)) return null;
  let state: WallState;
  try {
    state = wallState(live, areas, sameService);
  } catch (error) {
    // A key that is two different services cannot be drawn: the catalog is refused whole, and the built page stands.
    if (error instanceof AmbiguousKeyError) return null;
    throw error;
  }
  return Object.keys(state.tiers).length > 0 ? state : null;
}

/** What to do to the chips already on the wall (by key) to show a wall state: the tier each keeps, the keys that go, and the chips to add, in order. */
export interface ChipPlan {
  readonly keep: Readonly<Record<string, WallTier>>;
  readonly remove: readonly string[];
  readonly arrivals: readonly WallExtra[];
}

/**
 * One chip for every service the wall state counts: each service the catalog lists for the wall (named by `names`, else by its key) and each extra, once
 * by key. A chip on the wall that is none of them goes; one that is keeps its place and takes its tier; a service with no chip yet is an arrival. So the
 * chips left are exactly the services the counts count, which the page's copy relies on (the opening's number and the key above the wall).
 */
export function planChips(state: WallState, names: ReadonlyMap<string, string>, shown: readonly string[]): ChipPlan {
  const wanted = new Map<string, WallExtra>();
  for (const [key, tier] of Object.entries(state.tiers)) wanted.set(key, { key, name: names.get(key) ?? key, tier });
  for (const extra of state.extras) if (!wanted.has(extra.key)) wanted.set(extra.key, extra);
  const have = new Set(shown);
  return {
    arrivals: [...wanted.values()].filter((entry) => !have.has(entry.key)),
    keep: Object.fromEntries([...have].flatMap((key) => (wanted.has(key) ? [[key, wanted.get(key)?.tier ?? "development"] as const] : []))),
    remove: [...have].filter((key) => !wanted.has(key)),
  };
}

/**
 * Whether a piece of copy is hidden for a number of offered services. Copy that counts what is offered ("when" some) reads wrongly at zero
 * ("0 data sources today"), so a second wording for none sits beside it and only one shows. The build and the browser both ask this.
 */
export const hiddenAt = (when: "some" | "none", offered: number): boolean => (when === "none") === offered > 0;

/** The time between one chip and the next, so the whole wall fills in `duration` however many chips it has. */
export const fillStep = (total: number, duration: number): number => (total > 1 ? duration / (total - 1) : 0);

/** The legend's counts when the first `shown` chips (document order) are in. */
export function countsAt(tiers: readonly WallTier[], shown: number): Record<WallTier, number> {
  const counts: Record<WallTier, number> = { development: 0, offered: 0 };
  for (const value of tiers.slice(0, Math.max(0, shown))) counts[value] += 1;
  return counts;
}

/**
 * The parts of life in the order the wall shows them: the part with the most services offered today first, and parts that
 * tie keep the order they came in, so a part with none follows every part with some. The page is built with it, and the
 * browser uses it again when a newer catalog arrives, so the two can never order the wall differently.
 */
export function byOffered<T>(parts: readonly T[], offered: (part: T) => number): T[] {
  return parts
    .map((part, index) => ({ count: offered(part), index, part }))
    .sort((a, b) => b.count - a.count || a.index - b.index)
    .map((entry) => entry.part);
}
