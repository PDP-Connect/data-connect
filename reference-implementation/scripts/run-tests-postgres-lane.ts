// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { riConfiguredNamedSkipMappingIdentities } from "./test-accounting/receipt.ts";

/**
 * Set to "1", the PostgreSQL shards leave out the files whose run there would only repeat their run in the default
 * lane. Unset, they run every file, as the nightly run does.
 */
export const POSTGRES_FILES_ONLY_ENV = "PDPP_TEST_SHARD_POSTGRES_FILES_ONLY";

// The two lanes differ only in these settings. The product takes PostgreSQL from an address it is given
// (resolveStorageBackend in server/postgres-storage.ts), so a test reaches PostgreSQL only if test or script code
// reads one of them, or names a server itself. run-tests-postgres-lane.test.ts pins the product files that read them.
const LANE_SETTING =
  /PDPP_TEST_(?:POSTGRES|PROFILE|PGVECTOR|SANDBOX_PG)|TEST_SANDBOX_PG|\bPG(?:HOST|PORT|USER|DATABASE)\b|postgres(?:ql)?:\/\/|\btest:postgres\b/;

/** Test and script code, from the repository root. Everything else is the product, which is not followed. */
export const TEST_CODE_DIRS = ["reference-implementation/test", "reference-implementation/scripts", "scripts", "e2e"];

const CODE_FILE = /\.(?:ts|tsx|mts|mjs|js|cjs|sh)$/;
const CODE_PATH = /[\w@./-]*[\w-]\.(?:ts|tsx|mts|mjs|js|cjs|sh)\b/g;
const COMMENT_LINE = /^[ \t]*(?:\/\/|\/?\*).*$/gm;
// What this cannot follow: a module or a script whose path is put together at run time, and a setting whose name is.
const COMPUTED =
  /\b(?:import|require)\(\s*(?:[^"'`\s)]|`[^`]*\$\{)|`[^`\n]*\$\{[^`\n]*\.(?:ts|tsx|mts|mjs|js|cjs|sh)\b|\bprocess\.env\[\s*[^"'\s]/;
const RELATIVE_IMPORT = /^\s*(?:import|export)\b[^"'`;]*["'](\.{1,2}\/[^"']+)["']/gm;

function codeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : codeFiles(path);
    return entry.isFile() && CODE_FILE.test(entry.name) ? [path] : [];
  });
}

/**
 * The files that must run in the PostgreSQL lane: all but those that can be shown not to notice the lane. From each
 * test file this follows every word that looks like a path of test or script code, comment lines aside, and keeps the
 * file if anything on the way reads a lane setting. A word that is no exact path stands for every file of that name. What
 * cannot be known counts as noticing: a path or a setting's name that the code computes, an import that leads to no
 * file. A file also stays if it holds a skip that the lane's receipt must account for. Nothing is stored: each run
 * works this out from the code as it is, so a file that starts to use PostgreSQL is back in the lane at once.
 */
export function postgresLaneFiles(repoRoot: string, files: readonly string[]): string[] {
  const repository = dirname(repoRoot);
  const dirs = TEST_CODE_DIRS.map((dir) => join(repository, dir));
  const byName = new Map<string, string[]>();
  for (const path of dirs.flatMap(codeFiles)) {
    byName.set(basename(path), [...(byName.get(basename(path)) ?? []), path]);
  }
  const mappedSkips = riConfiguredNamedSkipMappingIdentities("postgres");

  const named = (from: string, word: string): string[] => {
    const spellings = [word, word.replace(/\.js$/, ".ts")];
    for (const base of word.includes("/") ? [dirname(from), repoRoot, repository] : []) {
      const exact = spellings
        .map((spelling) => resolve(base, spelling.replace(/^\/+/, "")))
        .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
      if (exact.length > 0) return exact.filter((path) => dirs.some((dir) => path.startsWith(dir + sep)));
    }
    return spellings.flatMap((spelling) => byName.get(basename(spelling)) ?? []);
  };

  const leadsNowhere = (from: string, specifier: string) => {
    const path = resolve(dirname(from), specifier);
    return ![path, path.replace(/\.js$/, ".ts"), `${path}.ts`, `${path}.tsx`].some((spelling) =>
      statSync(spelling, { throwIfNoEntry: false })?.isFile()
    );
  };

  const read = new Map<string, { noticesLane: boolean; next: string[] }>();
  const inspect = (path: string) => {
    let known = read.get(path);
    if (!known) {
      const source = readFileSync(path, "utf8").replace(COMMENT_LINE, "");
      const noticesLane =
        LANE_SETTING.test(source) ||
        COMPUTED.test(source) ||
        [...source.matchAll(RELATIVE_IMPORT)].some((found) => leadsNowhere(path, found[1] as string));
      const words = noticesLane ? [] : [...new Set(source.match(CODE_PATH) ?? [])];
      known = { noticesLane, next: words.flatMap((word) => named(path, word)) };
      read.set(path, known);
    }
    return known;
  };

  return files.filter((file) => {
    const start = join(repoRoot, file);
    const source = readFileSync(start, "utf8");
    if (mappedSkips.some((name) => source.includes(name))) return true;
    const seen = new Set([start]);
    for (const path of seen) {
      const { noticesLane, next } = inspect(path);
      if (noticesLane) return true;
      for (const following of next) seen.add(following);
    }
    return false;
  });
}

/** The files a sharded run splits. The runner and the receipt check must both use this. */
export function shardedFiles(
  repoRoot: string,
  files: readonly string[],
  profile: string,
  env: Readonly<Record<string, string | undefined>>
): string[] {
  return profile === "postgres" && env[POSTGRES_FILES_ONLY_ENV] === "1" ? postgresLaneFiles(repoRoot, files) : [...files];
}
