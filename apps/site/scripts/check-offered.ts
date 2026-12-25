// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Runs last in the build (package.json "build"). The page may offer only what the app offers, so the services the built page shows as offered, and every
// number it gives of them, must be those of the catalog published now, read by the app's own rule (wallState). When they differ the build fails:
// refresh the catalog and build again. A published catalog that offers nothing fails too. When the published catalog cannot be read nothing is known, and the build fails too. A preview build shows
// another catalog on purpose and is not checked; the Worker serves it only under a gate that says so.

import { readFileSync } from "node:fs";
import { fetchPublishedCatalog } from "../edge/registry.ts";
import { type WallState, wallState } from "../src/app/catalog.ts";
import { isPinnedBuild } from "../src/app/catalog-source.ts";
import { LIFE_AREAS, SAME_SERVICE } from "../src/app/life.ts";

const attribute = (tag: string, name: string): string | undefined => new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1];

/** What is wrong with a built page's offered services, as lines to print: none when they are the catalog's. */
export function offeredProblems(html: string, state: WallState): string[] {
  const chips = (html.match(/<li class="site-chip"[^>]*>/g) ?? []).filter((tag) => attribute(tag, "data-tier") === "offered");
  const shown = chips.map((tag) => attribute(tag, "data-key") ?? "").sort();
  const offered = [...Object.entries(state.tiers).map(([key, tier]) => ({ key, tier })), ...state.extras].filter((entry) => entry.tier === "offered").map((entry) => entry.key).sort();
  const numbers = [...html.matchAll(/data-count="offered">(\d+)</g)].map((match) => Number(match[1]));
  const over = shown.filter((key) => !offered.includes(key));
  const missing = offered.filter((key) => !shown.includes(key));
  return [
    // The app always offers some. None means the catalog was published or read wrongly, and the page would say so to everyone.
    ...(offered.length === 0 ? ["the published catalog offers no service"] : []),
    ...(over.length > 0 ? [`the page offers what the app does not: ${over.join(", ")}`] : []),
    ...(missing.length > 0 ? [`the page does not offer what the app does: ${missing.join(", ")}`] : []),
    ...(numbers.length > 0 && numbers.every((number) => number === offered.length) ? [] : [`the page says ${numbers.join(" and ") || "no number"}; the app offers ${offered.length}`]),
  ];
}

async function check(): Promise<void> {
  if (isPinnedBuild(process.env.SITE_PINNED_CATALOG)) {
    console.log("preview build: its services are not checked against the published catalog");
    return;
  }
  const state = wallState(await fetchPublishedCatalog(fetch), LIFE_AREAS, SAME_SERVICE);
  const problems = offeredProblems(readFileSync(new URL("../out/index.html", import.meta.url), "utf8"), state);
  if (problems.length > 0) throw new Error(`${problems.join("; ")}. If the published catalog is right, run "pnpm --dir apps/site run catalog:refresh" and build again.`);
  console.log(`offered services: the ${state.counts.offered} the app offers`);
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  check().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
