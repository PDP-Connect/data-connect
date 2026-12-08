// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { medianOf, readShardTimings, type ShardTimings } from "./run-tests-shard.ts";

const PROFILE_COUNTS = { "memory-default": 5, postgres: 6 } as const;

/** Feedback planning is weighted only. Full-suite affinity and receipts are never used. */
export function planFeedbackFiles(
  input: { files: string[]; consoleFiles: string[] },
  profile: string,
  timings: ShardTimings,
) {
  if (profile !== "memory-default" && profile !== "postgres") throw new Error("unknown feedback profile");
  if (!Array.isArray(input?.files) || !input.files.length || !Array.isArray(input.consoleFiles)
      || new Set(input.files).size !== input.files.length
      || input.files.some((file) => typeof file !== "string" || /[\r\n\0]/.test(file))
      || input.consoleFiles.some((file) => !input.files.includes(file))) {
    throw new Error("invalid feedback file selection");
  }
  const max = PROFILE_COUNTS[profile];
  const count = input.files.length >= 10 * max ? max : 1;
  const fallback = medianOf(Object.values(timings));
  const consoleFiles = new Set(input.consoleFiles);
  const weighted = input.files.map((file) => ({
    file, weight: Math.max(0.001, Object.hasOwn(timings, file) ? timings[file] as number : fallback),
  })).sort((a, b) => b.weight - a.weight || (a.file < b.file ? -1 : a.file === b.file ? 0 : 1));
  const buckets = Array.from({ length: count }, (_, shard) => ({ shard, files: [] as string[], console: false, weight: 0 }));
  for (const { file, weight } of weighted) {
    const bucket = buckets.reduce((first, next) => next.weight < first.weight ? next : first);
    bucket.files.push(file);
    bucket.weight += weight;
    bucket.console ||= consoleFiles.has(file);
  }
  return { include: buckets.map(({ shard, files, console }) => ({ shard, files, console })) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const profile = process.argv[2] ?? "";
  if (profile !== "memory-default" && profile !== "postgres") throw new Error("unknown feedback profile");
  const input = JSON.parse(await text(process.stdin));
  process.stdout.write(JSON.stringify(planFeedbackFiles(input, profile, readShardTimings(profile))) + "\n");
}
