// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverTestFiles } from "./run-tests-discovery.ts";
import { readShardTimings, selectTestShard, shardSetupForProfile } from "./run-tests-shard.ts";
import { repositoryPaths, riConfiguredNamedSkipMappingIdentities } from "./test-accounting/receipt.ts";
import { verifyShardReceipts, type ShardReceipt } from "./verify-test-shards.ts";

const files = ["a", "b", "c", "d"];
const receipts: ShardReceipt[] = [
  { index: 0, count: 2, files: ["a", "c"], consumedMappingIdentities: ["skip-a"] },
  { index: 1, count: 2, files: ["b", "d"], consumedMappingIdentities: ["skip-b"] },
];

test("aggregate verifies the complete file partition and whole-suite skip mapping", () => {
  assert.doesNotThrow(() => verifyShardReceipts(files, receipts, 2, ["skip-a", "skip-b"]));
  assert.throws(() => verifyShardReceipts(files, receipts.slice(0, 1), 2, ["skip-a", "skip-b"]), /missing shard/);
  assert.throws(
    () => verifyShardReceipts(files, [receipts[0]!, { ...receipts[1]!, files: ["b"] }], 2, ["skip-a", "skip-b"]),
    /file selection/
  );
  assert.throws(() => verifyShardReceipts(files, receipts, 2, ["skip-a", "skip-b", "stale"]), /stale named skip/);
});

test("aggregate checks each receipt against the split the recorded timings give", () => {
  const timings = { a: 100, b: 1, c: 1, d: 1 };
  // Longest first: a fills shard 0 alone; b, c and d share shard 1.
  const timed: ShardReceipt[] = [
    { index: 0, count: 2, files: ["a"], consumedMappingIdentities: ["skip-a"] },
    { index: 1, count: 2, files: ["b", "c", "d"], consumedMappingIdentities: ["skip-b"] },
  ];
  assert.doesNotThrow(() => verifyShardReceipts(files, timed, 2, ["skip-a", "skip-b"], timings));
  assert.throws(() => verifyShardReceipts(files, receipts, 2, ["skip-a", "skip-b"], timings), /file selection/);
  assert.throws(() => verifyShardReceipts(files, timed, 2, ["skip-a", "skip-b"]), /file selection/);
});

test("aggregate uses the same setup-aware partition as the reference runner", () => {
  const files = [
    "reference-implementation/test/composed-origin.test.ts",
    "reference-implementation/test/dashboard-proxy-redirect.test.ts",
    "a",
    "b",
    "c",
    "d",
    "e",
  ];
  // Heavier than any shard's set-up time, so that every shard is given a file.
  const timings = Object.fromEntries(files.map((file) => [file, 300]));
  const setup = shardSetupForProfile("memory-default", 5);
  const setupReceipts: ShardReceipt[] = Array.from({ length: 5 }, (_, index) => ({
    index,
    count: 5,
    files: selectTestShard(files, index, 5, timings, setup).sort(),
    consumedMappingIdentities: [],
  }));

  assert.doesNotThrow(() => verifyShardReceipts(files, setupReceipts, 5, [], timings, setup));
  assert.throws(() => verifyShardReceipts(files, setupReceipts, 5, [], timings), /file selection/);
});

test("the CLI verifies real memory and PostgreSQL profiles and rejects swapped PostgreSQL files", async (t) => {
  const riRoot = fileURLToPath(new URL("..", import.meta.url));
  const verifier = fileURLToPath(new URL("./verify-test-shards.ts", import.meta.url));
  const suite = await discoverTestFiles(riRoot, join(riRoot, "test"));

  for (const [profile, count] of [["memory-default", 5], ["postgres", 8]] as const) {
    await t.test(profile, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "verify-ri-shards-"));
      t.after(() => rm(dir, { force: true, recursive: true }));
      const setup = shardSetupForProfile(profile, count);
      const timings = readShardTimings(profile);
      const mappings = riConfiguredNamedSkipMappingIdentities(profile);
      const planned: ShardReceipt[] = Array.from({ length: count }, (_, index) => ({
        index,
        count,
        files: repositoryPaths("reference-implementation", selectTestShard(suite, index, count, timings, setup)),
        consumedMappingIdentities: mappings.filter((_identity, position) => position % count === index),
      }));
      for (const [file, shard] of Object.entries(setup.requiredShardByFile)) {
        assert.ok(planned[shard]?.files.includes(`reference-implementation/${file}`), `${file} stays on shard ${shard}`);
      }
      const write = (receipt: ShardReceipt) =>
        writeFile(join(dir, `shard-${receipt.index}.json`), JSON.stringify(receipt));
      const verify = (...args: string[]) =>
        spawnSync(process.execPath, ["--experimental-strip-types", verifier, dir, String(count), ...args], { encoding: "utf8" });
      await Promise.all(planned.map(write));

      const exact = verify(profile);
      assert.equal(exact.status, 0, exact.stderr);
      if (profile === "memory-default") {
        const defaultProfile = verify();
        assert.equal(defaultProfile.status, 0, defaultProfile.stderr);
        return;
      }

      const wrongProfile = verify("memory-default");
      assert.notEqual(wrongProfile.status, 0);
      const unknown = verify("postgress");
      assert.notEqual(unknown.status, 0);
      assert.match(unknown.stderr, /unsupported shard receipt profile/);

      const [first, second] = planned;
      assert.ok(first && second && first.files[0] && second.files[0]);
      const [firstFile, ...firstRest] = first.files;
      const [secondFile, ...secondRest] = second.files;
      assert.ok(firstFile && secondFile);
      await Promise.all([
        write({ ...first, files: [secondFile, ...firstRest].sort() }),
        write({ ...second, files: [firstFile, ...secondRest].sort() }),
      ]);
      const swapped = verify(profile);
      assert.notEqual(swapped.status, 0);
      assert.match(swapped.stderr, /shard 0 file selection differs from the full suite/);
    });
  }
});
