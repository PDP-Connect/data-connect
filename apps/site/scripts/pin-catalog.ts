// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Write pinned/catalog.json: the connector catalog as a pending change in the connectors repository will make it, for the password-gated preview.
//   pnpm --dir apps/site run catalog:pin -- --repo <path to a data-connectors checkout> --commit <sha> [--pull-request 822] [--out <file>]
// It starts from the published catalog (public/catalog.json, which stays what the public page is built from) and, for each connector in it, takes the
// listing tier (capabilities.public_listing.tier, "development" when absent: what build-connector-oci-artifact.mjs publishes) and the display name from
// that connector's manifest at the commit, read with `git show <sha>:connectors/<key>/manifest.json` (nothing is checked out). A connector with no
// manifest at the commit is left out and reported. The file records the repository, the commit, the pull request and when it was written.
// A build with SITE_PINNED_CATALOG=1 reads it instead of the published copy (src/app/catalog-source.ts); the public deploy is built without it. See README.md.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type Catalog, normaliseKey, readCatalog, type Tier } from "../src/app/catalog.ts";

export const CONNECTORS_REPOSITORY = "https://github.com/PDP-Connect/data-connectors";

export interface PinnedFrom {
  readonly repository: string;
  readonly commit: string;
  readonly pull_request: number;
  readonly written_at: string;
  /** The published catalog the pin started from. */
  readonly base: { readonly generated_at: string; readonly source_commit: string };
}

export interface Change {
  readonly key: string;
  readonly from: { readonly name: string; readonly tier: Tier };
  readonly to: { readonly name: string; readonly tier: Tier };
}

export interface Pin {
  readonly catalog: Catalog & { readonly pinned_from: PinnedFrom };
  readonly changed: readonly Change[];
  /** In the published catalog, with no manifest at the commit: left out of the pin. */
  readonly gone: readonly string[];
  /** A manifest at the commit that the published catalog does not list. */
  readonly unlisted: readonly string[];
}

/** What a manifest says about a connector's listing: its name and tier. Throws on a manifest it does not understand. */
export function listingOf(manifest: unknown, key: string): { name: string; tier: Tier } {
  const record = manifest as { display_name?: unknown; connector_key?: unknown; capabilities?: { public_listing?: { tier?: unknown } } } | null;
  if (typeof record?.display_name !== "string" || record.display_name === "") throw new Error(`${key}: manifest has no display_name`);
  if (typeof record.connector_key !== "string" || normaliseKey(record.connector_key) !== key) throw new Error(`${key}: manifest connector_key is ${JSON.stringify(record.connector_key)}`);
  const tier = record.capabilities?.public_listing?.tier ?? "development";
  if (tier !== "supported" && tier !== "preview" && tier !== "development") throw new Error(`${key}: manifest has unknown tier ${JSON.stringify(tier)}`);
  return { name: record.display_name, tier };
}

/** The pin, given the published catalog, a reader of manifests (null when a connector has none) and the keys that have one. */
export function pinCatalog(published: Catalog, readManifest: (key: string) => unknown | null, manifestKeys: readonly string[], from: Omit<PinnedFrom, "base" | "written_at">, writtenAt: string): Pin {
  const connectors: Catalog["connectors"][number][] = [];
  const changed: Change[] = [];
  const gone: string[] = [];
  for (const entry of published.connectors) {
    const manifest = readManifest(entry.key);
    if (manifest === null) {
      gone.push(entry.key);
      continue;
    }
    const to = listingOf(manifest, entry.key);
    connectors.push({ key: entry.key, name: to.name, tier: to.tier });
    if (to.name !== entry.name || to.tier !== entry.tier) changed.push({ from: { name: entry.name, tier: entry.tier }, key: entry.key, to });
  }
  const listed = new Set(published.connectors.map((entry) => entry.key));
  return {
    catalog: {
      connectors,
      generated_at: writtenAt,
      pinned_from: { ...from, base: { generated_at: published.generated_at, source_commit: published.source_commit }, written_at: writtenAt },
      source_commit: from.commit,
    },
    changed,
    gone,
    unlisted: manifestKeys.filter((key) => !listed.has(key)),
  };
}

const git = (repo: string, ...args: string[]): string => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });

function main(): void {
  const { values } = parseArgs({ args: process.argv.slice(2).filter((arg) => arg !== "--"), options: { commit: { type: "string" }, out: { type: "string" }, "pull-request": { default: "822", type: "string" }, repo: { type: "string" } } });
  const { commit, repo } = values;
  if (!repo || !commit || !/^[0-9a-f]{40}$/.test(commit)) throw new Error("usage: catalog:pin -- --repo <data-connectors checkout> --commit <40-character sha> [--pull-request 822] [--out <file>]");
  const pullRequest = Number(values["pull-request"]);
  if (!Number.isInteger(pullRequest) || pullRequest < 1) throw new Error("--pull-request is not a number");
  const target = values.out ?? new URL("../pinned/catalog.json", import.meta.url).pathname;
  const published = readCatalog(JSON.parse(readFileSync(new URL("../public/catalog.json", import.meta.url), "utf8")));
  git(repo, "cat-file", "-e", `${commit}^{commit}`);
  // Folders under connectors/ that hold a manifest at the commit; a folder is named for its connector's key, hyphens made underscores.
  const manifestKeys = git(repo, "ls-tree", "-d", "--name-only", commit, "connectors/")
    .split("\n")
    .filter(Boolean)
    .map((path) => path.replace(/^connectors\//, ""))
    .filter((key) => {
      try {
        git(repo, "cat-file", "-e", `${commit}:connectors/${key}/manifest.json`);
        return true;
      } catch {
        return false;
      }
    });
  const readManifest = (key: string): unknown | null => (manifestKeys.includes(key) ? JSON.parse(git(repo, "show", `${commit}:connectors/${key}/manifest.json`)) : null);
  const pin = pinCatalog(published, readManifest, manifestKeys, { commit, pull_request: pullRequest, repository: CONNECTORS_REPOSITORY }, new Date().toISOString());
  writeFileSync(target, `${JSON.stringify(pin.catalog, null, 2)}\n`);

  const tiers = (tier: Tier) => pin.catalog.connectors.filter((entry) => entry.tier === tier).length;
  const offered = pin.catalog.connectors.filter((entry) => entry.tier === "supported").map((entry) => entry.key);
  console.log(`pinned/catalog.json: ${pin.catalog.connectors.length} connectors from ${commit} (pull request ${pullRequest}); written ${pin.catalog.pinned_from.written_at}`);
  console.log(`offered (supported): ${offered.length}: ${offered.join(", ")}`);
  console.log(`preview: ${tiers("preview")}; development: ${tiers("development")}`);
  console.log(`changed from the published catalog (${pin.changed.length}):`);
  for (const change of pin.changed) console.log(`  ${change.key}: ${change.from.tier} -> ${change.to.tier}${change.from.name === change.to.name ? "" : ` (name ${JSON.stringify(change.from.name)} -> ${JSON.stringify(change.to.name)})`}`);
  console.log(`in the published catalog, no manifest at the commit (left out): ${pin.gone.join(", ") || "none"}`);
  console.log(`manifest at the commit, not in the published catalog: ${pin.unlisted.join(", ") || "none"}`);
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) main();
