// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
const blocks = [...readme.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]!);
const singleBackup = blocks.find((block) => block.includes("docker stop pdpp &&") && block.includes("Backup saved:"))!;
const composeBackup = blocks.find((block) => block.includes("pg_dump") && block.includes("Backup saved:"))!;
const singleRestore = blocks.find((block) => block.includes("Restored into the volume"))!;
const composeRestore = blocks.find((block) => block.includes("pg_restore") && block.includes("PROJECT=pdpp-restored"))!;

// No Docker daemon, real backup, or real server: each command is an inert
// shell stand-in. The exact documentation's shell operators remain under test.
function withFixture(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "backup-guide-test-"));
  try {
    writeFileSync(join(dir, ".env"), "DEMO=1\n");
    writeFileSync(join(dir, "docker-compose.yml"), "demo\n");
    writeFileSync(join(dir, "pdpp-backup-20261224-201500.tgz"), "invented archive");
    const init = spawnSync("sh", ["-c", 'mkdir pdpp-backup-20261224-201500 && printf demo > pdpp-backup-20261224-201500/.env && printf demo > pdpp-backup-20261224-201500/docker-compose.yml && printf demo > pdpp-backup-20261224-201500/database.dump && printf demo > pdpp-backup-20261224-201500/files.tgz'], { cwd: dir });
    assert.equal(init.status, 0);
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function execute(dir: string, block: string, fail: string, existingContainer = true) {
  const driver = `
date() { printf '%s\\n' 20261227_070000; }
docker() {
  printf '%s\\n' "$*" >> calls.log
  case "$*" in
    *"$FAIL"*) printf 'invented command failure\\n' >&2; return 13 ;;
  esac
  if [ "$1 $2" = "container ls" ] && [ "$EXISTING_CONTAINER" = yes ]; then
    printf '%s\\n' pdpp
  fi
  return 0
}
`;
  const run = spawnSync("sh", ["-c", driver + "\n" + block], {
    cwd: dir, env: { ...process.env, FAIL: fail, EXISTING_CONTAINER: existingContainer ? "yes" : "no" }, encoding: "utf8",
  });
  assert.ifError(run.error);
  return { status: run.status, stdout: run.stdout, stderr: run.stderr,
    calls: readFileSync(join(dir, "calls.log"), "utf8") };
}

test("backup failure never announces success", () => {
  for (const [block, fail] of [
    [singleBackup, "docker-not-a-command"], // controlled successful stop/tar below
    [singleBackup, "stop pdpp"],
    [singleBackup, "--entrypoint tar"],
    [composeBackup, "stop core"],
    [composeBackup, "pg_dump"],
    [composeBackup, "--entrypoint tar"],
  ] as const) {
    withFixture((dir) => {
      const execution = execute(dir, block, fail);
      if (fail === "docker-not-a-command") {
        assert.equal(execution.status, 0);
        assert.match(execution.stdout, /Backup saved:/);
      } else {
        assert.notEqual(execution.status, 0);
        assert.doesNotMatch(execution.stdout, /Backup saved:/);
      }
    });
  }
});

test("restore refuses to announce ready when the old named container could not be removed", () => {
  withFixture((dir) => {
    const execution = execute(dir, singleRestore, "rm -f pdpp");
    assert.match(execution.stderr, /invented command failure/);
    assert.match(execution.calls, /-xzf/);
    assert.match(execution.calls, /rm -f pdpp/);
    assert.deepEqual(
      { status: execution.status, announced: execution.stdout.includes("Restored into the volume") },
      { status: 13, announced: false },
      "volume can have been restored, but the next named-container start is not ready",
    );
  });
});

test("restore on a fresh host does not remove a nonexistent container", () => {
  withFixture((dir) => {
    const execution = execute(dir, singleRestore, "rm -f pdpp", false);
    assert.equal(execution.status, 0);
    assert.match(execution.calls, /container ls/);
    assert.doesNotMatch(execution.calls, /rm -f pdpp/);
    assert.match(execution.stdout, /Restored into the volume/);
  });
});

test("an earlier extract or database restore failure stops before final startup", () => {
  for (const [block, fail] of [[singleRestore, "-xzf"], [singleRestore, "mark-storage-restored.ts"], [composeRestore, "pg_restore"], [composeRestore, "-xzf"], [composeRestore, "mark-storage-restored.ts"]] as const) {
    withFixture((dir) => {
      const execution = execute(dir, block, fail);
      assert.notEqual(execution.status, 0);
      assert.doesNotMatch(execution.stdout, /Restored into the volume/);
      assert.doesNotMatch(execution.calls, /compose up -d\n/);
    });
  }
});
