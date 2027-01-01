// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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

test("the Compose secret helper refuses and never prints an unsafe kept Postgres password", () => {
  const helper = fileURLToPath(new URL("../../deploy/docker/generate-secrets.sh", import.meta.url));
  withFixture((dir) => {
    const envPath = join(dir, ".env");
    const rejected = "fake-password@42";
    const contents = `PDPP_CREDENTIAL_ENCRYPTION_KEY=\nPDPP_POSTGRES_PASSWORD=${rejected}\n`;
    writeFileSync(envPath, contents);
    const run = spawnSync("bash", [helper, "--write", envPath], { encoding: "utf8" });
    assert.ifError(run.error);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /leave it empty for the helper, or use only letters, digits and \. _ ~ -/);
    assert.ok(!`${run.stdout}${run.stderr}`.includes(rejected));
    assert.equal(readFileSync(envPath, "utf8"), contents);

    writeFileSync(envPath, contents.replace(rejected, "SafeExample123"));
    const allowed = spawnSync("bash", [helper, "--write", envPath], { encoding: "utf8" });
    assert.ifError(allowed.error);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(readFileSync(envPath, "utf8"), /^PDPP_POSTGRES_PASSWORD=SafeExample123$/m);
    assert.ok(!`${allowed.stdout}${allowed.stderr}`.includes("SafeExample123"));

    // Spellings that Compose reads as the same safe value stay as they are.
    for (const line of [
      'PDPP_POSTGRES_PASSWORD="Safe-Example_1"',
      "PDPP_POSTGRES_PASSWORD='Safe.Example~1' # mine",
      "PDPP_POSTGRES_PASSWORD=Safe-Example_1 # mine",
      "export PDPP_POSTGRES_PASSWORD=SafeExample123",
    ]) {
      writeFileSync(envPath, `PDPP_CREDENTIAL_ENCRYPTION_KEY=\n${line}\n`);
      const kept = spawnSync("bash", [helper, "--write", envPath], { encoding: "utf8" });
      assert.equal(kept.status, 0, kept.stderr);
      const lines = readFileSync(envPath, "utf8").split("\n").filter((one) => one.includes("PDPP_POSTGRES_PASSWORD"));
      assert.deepEqual(lines, [line]);
    }
    for (const line of ['PDPP_POSTGRES_PASSWORD="fake@42"', "PDPP_POSTGRES_PASSWORD=fake#42", "PDPP_POSTGRES_PASSWORD=fake$42"]) {
      writeFileSync(envPath, `${line}\n`);
      assert.equal(spawnSync("bash", [helper, "--write", envPath]).status, 1, line);
    }
  });
});

const hostedGuides = (["flyio", "railway"] as const).map((host) => [
  host,
  readFileSync(new URL(`../../deploy/${host}/README.md`, import.meta.url), "utf8").split("\n## Rollback")[1]!,
] as const);

test("the Fly.io and Railway guides mark the restored database before the server starts on it", () => {
  const starts = { flyio: "fly deploy ", railway: "Restore the backup of the volume of `core`, and click **Deploy**" };
  for (const [host, goingBack] of hostedGuides) {
    const mark = goingBack.indexOf("mark-storage-restored.ts");
    const start = goingBack.indexOf(starts[host]);
    assert.ok(mark > 0 && start > 0, host);
    assert.ok(mark < start, `${host}: the server starts first`);
  }
});

test("the command of the Fly.io guide uses the database address under either name", () => {
  const block = [...hostedGuides[0]![1].matchAll(/```sh\n([\s\S]*?)```/g)]
    .map((m) => m[1]!)
    .find((candidate) => candidate.includes("mark-storage-restored.ts"))!;
  // Runs what Fly would run on the machine; node only prints the address it was given.
  const driver = `
fly() {
  [ "$1 $2" = "machine run" ] || return 0
  while [ "$1" != -- ]; do shift; done
  shift
  PATH="$STAND_INS:$PATH" "$@"
}
`;
  const dir = mkdtempSync(join(tmpdir(), "fly-guide-test-"));
  try {
    writeFileSync(join(dir, "node"), "#!/bin/sh\nprintf '%s\\n' \"$PDPP_DATABASE_URL\" \"$3\"\n", { mode: 0o755 });
    for (const [names, used] of [
      [{ DATABASE_URL: "postgres://fly" }, "postgres://fly"],
      [{ DATABASE_URL: "postgres://fly", PDPP_DATABASE_URL: "postgres://own" }, "postgres://own"],
    ] as const) {
      const script = `${driver}\n${block.replace("<prior-version>", "0.10.0")}`;
      const env = { PATH: process.env.PATH, APP: "demo", STAND_INS: dir, ...names };
      const run = spawnSync("sh", ["-c", script], { encoding: "utf8", env });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout, `${used}\nreference-implementation/scripts/mark-storage-restored.ts\n`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
