// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readlink, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const launch = promisify(execFile);
const source = fileURLToPath(new URL("../scripts/suite.sh", import.meta.url));
const count = 16;

// Exercise the replacement semantics where forced ln unlinks before creating,
// even on systems whose ln optimizes this into a rename. Hold open that
// ordinary interleaving until all processes have reached it, then let the
// filesystem decide who can create the destination. No synthetic exit errors.
const unlinkFirstLn = String.raw`#!/usr/bin/env bash
set -euo pipefail
if [[ "$#" != 3 || "$1" != -sfn ]]; then exec "$REAL_LN" "$@"; fi
if [[ -L "$3" ]]; then rm -f "$3"; fi
: > "$LINK_GATE/$$"
for ((poll=0; poll<500; poll++)); do
  set -- "$@" "$LINK_GATE"/*
  if (( $# - 3 == LINK_COUNT )); then
    exec "$REAL_LN" -sn "$2" "$3"
  fi
  set -- "$1" "$2" "$3"
  sleep 0.01
done
printf 'not every replacement reached the concurrent unlink window\n' >&2
exit 71
`;

test("suite-link concurrency: every parallel resolver publishes a valid suite symlink", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "conformance-suite-link-"));
  t.after(() => rm(scratch, { force: true, recursive: true }));

  const checkout = join(scratch, "suite checkout");
  const suite = join(checkout, "packages", "conformance-suite");
  await mkdir(join(suite, "node_modules"), { recursive: true });
  await writeFile(join(suite, "package.json"), "{}\n");

  const previous = join(scratch, "previous suite");
  await mkdir(previous);
  const bin = join(scratch, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "ln"), unlinkFirstLn, { mode: 0o700 });
  const realLn = execFileSync("sh", ["-c", "command -v ln"], { encoding: "utf8" }).trim();

  const failures: string[] = [];
  for (let round = 0; round < 3; round++) {
    const work = join(scratch, "target checkout " + round);
    const parent = join(work, "node_modules", "@pdpp");
    const link = join(parent, "conformance-suite");
    const gate = join(scratch, "gate " + round);
    await mkdir(parent, { recursive: true });
    await mkdir(gate);
    await symlink(previous, link, "dir");
    const env = { ...process.env, LINK_COUNT: String(count), LINK_GATE: gate, PATH: bin + ":" + (process.env.PATH ?? "/usr/bin:/bin"), REAL_LN: realLn };
    const results = await Promise.allSettled(Array.from({ length: count }, () => launch(
      "bash",
      ["-e", "-u", "-o", "pipefail", "-c", [
        'conformance=$1; . "$2"; resolve_suite "$3" yes',
        'test "$(readlink "$conformance/node_modules/@pdpp/conformance-suite")" = "$suite"',
      ].join("\n"), "--", work, source, checkout],
      { env, timeout: 15_000 },
    )));
    const losingRuns = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    if (losingRuns.length) {
      const first = losingRuns[0];
      failures.push("round " + round + ": " + losingRuns.length + " of " + count + " failed: " + String(first?.reason));
    }
    assert.equal(await readlink(link), suite, "the published path references the chosen checkout");
    assert.deepEqual(await readdir(parent), ["conformance-suite"], "no staging links are left");
  }
  assert.deepEqual(failures, []);
});
