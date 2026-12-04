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

export interface ReceiptSelection {
  files: string[];
  expectedSelection: ExpectedShardSelection;
}

/** Use unanimous shard receipts for selection; the full-matrix lane checks classifier accuracy. */
export function selectionFromShardReceipts(
  allFiles: readonly string[],
  receipts: readonly ShardReceipt[],
  profile: ShardReceipt["profile"],
  mode: ShardReceipt["selectionMode"]
): ReceiptSelection {
  if (new Set(allFiles).size !== allFiles.length) {
    throw new Error("discovered test-file list contains duplicate paths");
  }
  if (
    (profile === "memory-default" && mode !== "all") ||
    (profile === "postgres" && mode !== "postgres-sensitive-only" && mode !== "full")
  ) {
    throw new Error("unsupported shard receipt selection mode");
  }
  const firstReceipt = receipts[0];
  if (!firstReceipt) {
    throw new Error("missing shard receipt: cannot derive the selected file list");
  }
  const skipped = firstReceipt.skippedBackendIndependent;
  if (!Array.isArray(skipped)) {
    throw new Error(`shard ${firstReceipt.index} has invalid skipped-file metadata`);
  }
  if (mode !== "postgres-sensitive-only" && skipped.length > 0) {
    throw new Error(`shard ${firstReceipt.index} skips backend-independent files in ${mode} mode`);
  }

  const allFileSet = new Set(allFiles);
  const skippedFiles = new Set<string>();
  for (const entry of skipped) {
    if (
      !entry ||
      typeof entry.file !== "string" ||
      typeof entry.reason !== "string" ||
      entry.reason.trim() === ""
    ) {
      throw new Error(`shard ${firstReceipt.index} has invalid skipped-file metadata`);
    }
    if (!allFileSet.has(entry.file)) {
      throw new Error(`shard ${firstReceipt.index} skips an undiscovered test file ${JSON.stringify(entry.file)}`);
    }
    if (skippedFiles.has(entry.file)) {
      throw new Error(`shard ${firstReceipt.index} repeats skipped test file ${JSON.stringify(entry.file)}`);
    }
    skippedFiles.add(entry.file);
  }

  for (const receipt of receipts) {
    if (JSON.stringify(receipt.skippedBackendIndependent) !== JSON.stringify(skipped)) {
      throw new Error(`shard ${receipt.index} skipped-file receipt differs from shard ${firstReceipt.index}`);
    }
  }

  return {
    files: allFiles.filter((file) => !skippedFiles.has(file)),
    expectedSelection: { profile, mode, skippedBackendIndependent: skipped },
  };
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
  const requestedSelectionMode = requestedMode ?? (profile === "postgres" ? "postgres-sensitive-only" : "all");
  if (
    (profile === "memory-default" && requestedSelectionMode !== "all") ||
    (profile === "postgres" &&
      requestedSelectionMode !== "postgres-sensitive-only" &&
      requestedSelectionMode !== "full")
  ) {
    throw new Error("unsupported shard receipt selection mode");
  }
  const mode = requestedSelectionMode as ShardReceipt["selectionMode"];
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const discoveredFiles = await discoverSelectedTestFiles(repoRoot, join(repoRoot, "test"), undefined);
  const allFiles = repositoryPaths("reference-implementation", discoveredFiles);
  const receiptNames = (await readdir(receiptDir)).filter((name) => name.endsWith(".json"));
  const receipts = await Promise.all(
    receiptNames.map(async (name) => JSON.parse(await readFile(join(receiptDir, name), "utf8")) as ShardReceipt)
  );
  const { files: selectedFiles, expectedSelection } = selectionFromShardReceipts(
    allFiles,
    receipts,
    profile,
    mode
  );
  // The runner keyed its timings by RI-relative path; the receipts name files from the repository root.
  const timings = Object.fromEntries(
    Object.entries(readShardTimings(profile)).map(([file, seconds]) => [`reference-implementation/${file}`, seconds])
  );
  verifyShardReceipts(
    selectedFiles,
    receipts,
    count,
    riConfiguredNamedSkipMappingIdentities(profile),
    timings,
    shardSetupForProfile(profile, count),
    expectedSelection
  );
  process.stdout.write(
    `Verified ${count} shards cover ${selectedFiles.length} files, skipped ${expectedSelection.skippedBackendIndependent.length} backend-independent files, and consumed all named skip mappings.\n`
  );
}
