// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverSelectedTestFiles } from "./run-tests-discovery.ts";
import type { PostgresTestSelectionMode, SkippedBackendIndependentFile } from "./postgres-test-selection.ts";
import {
  readShardTimings,
  selectTestShard,
  shardSetupForProfile,
  type ShardSetup,
  type ShardTimings,
} from "./run-tests-shard.ts";
import { compareStrings } from "./test-accounting/inventory.ts";
import {
  assertNamedSkipMappingsFullyConsumed,
  repositoryPaths,
  riConfiguredNamedSkipMappingIdentities,
} from "./test-accounting/receipt.ts";

export interface ShardReceipt {
  index: number;
  count: number;
  profile: "memory-default" | "postgres";
  selectionMode: "all" | PostgresTestSelectionMode;
  files: string[];
  skippedBackendIndependent: SkippedBackendIndependentFile[];
  consumedMappingIdentities: string[];
}

export interface ExpectedShardSelection {
  profile: "memory-default" | "postgres";
  mode: "all" | PostgresTestSelectionMode;
  skippedBackendIndependent: readonly SkippedBackendIndependentFile[];
}

/** Reassemble the same complete-suite accounting check after every shard succeeds. */
export function verifyShardReceipts(
  fullFiles: readonly string[],
  receipts: readonly ShardReceipt[],
  expectedCount: number,
  configuredMappings: readonly string[],
  timings: ShardTimings = {},
  setup: ShardSetup = { secondsByShard: [], requiredShardByFile: {} },
  expectedSelection: ExpectedShardSelection = {
    profile: "memory-default",
    mode: "all",
    skippedBackendIndependent: [],
  }
): void {
  if (receipts.length !== expectedCount) {
    throw new Error(`missing shard receipt: expected ${expectedCount}, got ${receipts.length}`);
  }
  const seen = new Set<number>();
  for (const receipt of receipts) {
    if (
      !Number.isSafeInteger(receipt.index) ||
      receipt.index < 0 ||
      receipt.index >= expectedCount ||
      receipt.count !== expectedCount ||
      seen.has(receipt.index)
    ) {
      throw new Error("invalid or duplicate shard receipt");
    }
    seen.add(receipt.index);
    if (
      receipt.profile !== expectedSelection.profile ||
      receipt.selectionMode !== expectedSelection.mode ||
      JSON.stringify(receipt.skippedBackendIndependent) !==
        JSON.stringify(expectedSelection.skippedBackendIndependent)
    ) {
      throw new Error(`shard ${receipt.index} selection receipt differs from the selected lane`);
    }
    // A receipt lists its files in sorted order; the shard's run order is longest first.
    const expectedFiles = selectTestShard(
      fullFiles,
      receipt.index,
      expectedCount,
      timings,
      setup
    ).sort(compareStrings);
    if (JSON.stringify(receipt.files) !== JSON.stringify(expectedFiles)) {
      throw new Error(`shard ${receipt.index} file selection differs from the full suite`);
    }
    if (
      !Array.isArray(receipt.consumedMappingIdentities) ||
      !receipt.consumedMappingIdentities.every((identity) => typeof identity === "string")
    ) {
      throw new Error(`shard ${receipt.index} has invalid skip mapping identities`);
    }
  }
  assertNamedSkipMappingsFullyConsumed(
    receipts.flatMap((receipt) => receipt.consumedMappingIdentities),
    configuredMappings
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [receiptDir, countArgument, profile = "memory-default", requestedMode, ...extraArguments] = process.argv.slice(2);
  const count = Number(countArgument);
  if (!receiptDir || !Number.isSafeInteger(count) || count < 1 || extraArguments.length > 0) {
    throw new Error(
      "usage: verify-test-shards.ts RECEIPT_DIR SHARD_COUNT [memory-default|postgres] [all|postgres-sensitive-only|full]"
    );
  }
  if (profile !== "memory-default" && profile !== "postgres") {
    throw new Error("unsupported shard receipt profile");
  }
  const mode = requestedMode ?? (profile === "postgres" ? "postgres-sensitive-only" : "all");
  if (
    (profile === "memory-default" && mode !== "all") ||
    (profile === "postgres" && mode !== "postgres-sensitive-only" && mode !== "full")
  ) {
    throw new Error("unsupported shard receipt selection mode");
  }
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const discoveredFiles = await discoverSelectedTestFiles(repoRoot, join(repoRoot, "test"), undefined);
  let expectedSelection: ExpectedShardSelection = {
    profile: "memory-default",
    mode: "all",
    skippedBackendIndependent: [],
  };
  let selectedFiles = discoveredFiles;
  if (profile === "postgres") {
    const { selectPostgresTestFiles } = await import("./postgres-test-selection.ts");
    const selection = await selectPostgresTestFiles(repoRoot, discoveredFiles, mode === "full");
    selectedFiles = selection.files;
    expectedSelection = {
      profile: "postgres",
      mode: selection.mode,
      skippedBackendIndependent: selection.skippedBackendIndependent.map(({ file, reason }) => ({
        file: `reference-implementation/${file}`,
        reason,
      })),
    };
  }
  const fullFiles = repositoryPaths("reference-implementation", selectedFiles);
  const receiptNames = (await readdir(receiptDir)).filter((name) => name.endsWith(".json"));
  const receipts = await Promise.all(
    receiptNames.map(async (name) => JSON.parse(await readFile(join(receiptDir, name), "utf8")) as ShardReceipt)
  );
  // The runner keyed its timings by RI-relative path; the receipts name files from the repository root.
  const timings = Object.fromEntries(
    Object.entries(readShardTimings(profile)).map(([file, seconds]) => [`reference-implementation/${file}`, seconds])
  );
  verifyShardReceipts(
    fullFiles,
    receipts,
    count,
    riConfiguredNamedSkipMappingIdentities(profile),
    timings,
    shardSetupForProfile(profile, count),
    expectedSelection
  );
  process.stdout.write(
    `Verified ${count} shards cover ${fullFiles.length} files, skipped ${expectedSelection.skippedBackendIndependent.length} backend-independent files, and consumed all named skip mappings.\n`
  );
}
