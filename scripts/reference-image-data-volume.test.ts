// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "vitest";

const root = path.resolve(import.meta.dirname, "..");

interface Stage {
  readonly name: string;
  /** The stage this one is built FROM, when that is another stage of the same file. */
  readonly parent: string | undefined;
  readonly lines: string[];
}

/** Every stage of a Dockerfile, with its own lines (continuations joined, comments dropped). */
function stages(file: string): Stage[] {
  const lines = readFileSync(path.join(root, file), "utf8")
    .replace(/\\\n/gu, " ")
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line));
  const found: Stage[] = [];
  const names = new Set<string>();
  for (const line of lines) {
    const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?\s*$/iu.exec(line);
    if (from) {
      const name = from[2] ?? from[1] ?? "";
      found.push({ lines: [], name, parent: names.has(from[1] ?? "") ? from[1] : undefined });
      names.add(name);
    } else {
      found.at(-1)?.lines.push(line);
    }
  }
  return found;
}

/** The stage's own lines after those of every stage it is built on, oldest first. */
function effectiveLines(all: readonly Stage[], stage: Stage): string[] {
  const parent = stage.parent ? all.find((candidate) => candidate.name === stage.parent) : undefined;
  return [...(parent ? effectiveLines(all, parent) : []), ...stage.lines];
}

const lastCommand = (lines: readonly string[]) => lines.filter((line) => /^CMD\b/u.test(line)).at(-1) ?? "";
const runsServer = (lines: readonly string[]) => /reference-implementation\/server\/index\.ts/u.test(lastCommand(lines));
const runsSupervisor = (lines: readonly string[]) => /core-supervisor\.ts/u.test(lastCommand(lines));

// The server's identity file lives in PDPP_DATA_DIR, so a runnable image that starts the server with a data
// folder that is not on a volume cannot keep the identity across a redeploy. Every such stage is checked:
// this walks the files' stages, so a new one is covered without being added to a list.
const images = [
  { file: "Dockerfile", declaresVolume: true },
  { file: "deploy/docker/Dockerfile", declaresVolume: true },
  // Railway attaches a volume in the service settings; its README says where.
  { file: "deploy/railway/reference.Dockerfile", declaresVolume: false },
];

for (const { file, declaresVolume } of images) {
  test(`${file}: every stage that starts the server keeps its data folder at /var/lib/pdpp`, () => {
    const all = stages(file);
    const servers = all.filter((stage) => runsServer(effectiveLines(all, stage)));
    assert.ok(servers.length > 0, `${file} has a runnable stage that starts the server`);
    for (const stage of servers) {
      const lines = effectiveLines(all, stage);
      const where = `${file} stage ${stage.name}`;
      assert.ok(lines.some((line) => /^\s*ENV\b.*\bPDPP_DATA_DIR=\/var\/lib\/pdpp(\s|$)/u.test(line)), `${where}: PDPP_DATA_DIR is set`);
      assert.ok(lines.some((line) => /^RUN mkdir -p \/var\/lib\/pdpp\s*$/u.test(line)), `${where}: the folder exists in the image`);
      const volume = lines.some((line) => /^VOLUME\s+(\["\/var\/lib\/pdpp"\]|\/var\/lib\/pdpp)\s*$/u.test(line));
      assert.equal(volume, declaresVolume, `${where}: ${declaresVolume ? "the folder is a declared volume" : "no VOLUME line (Railway attaches its own)"}`);
    }
  });

  test(`${file}: a stage run by the Core supervisor leaves the data folder to the supervisor`, () => {
    // core-first-boot.ts picks the folder next to the database only when PDPP_DATA_DIR is empty or unset, so a
    // supervisor stage built on a server stage must clear what that stage set.
    const all = stages(file);
    for (const stage of all.filter((candidate) => runsSupervisor(effectiveLines(all, candidate)))) {
      const lines = effectiveLines(all, stage);
      const assigned = lines.flatMap((line) => (/^\s*ENV\b/u.test(line) ? [...line.matchAll(/\bPDPP_DATA_DIR=(\S*)/gu)].map((match) => match[1] ?? "") : []));
      assert.equal(assigned.at(-1) ?? "", "", `${file} stage ${stage.name} leaves PDPP_DATA_DIR empty`);
    }
  });
}

test("the stage walk finds the stages that start the server", () => {
  const servers = (file: string) => {
    const all = stages(file);
    return all.filter((stage) => runsServer(effectiveLines(all, stage))).map((stage) => stage.name).sort();
  };
  assert.deepEqual(servers("Dockerfile"), ["reference", "reference-browser"]);
  assert.deepEqual(servers("deploy/docker/Dockerfile"), ["reference", "reference-browser"]);
  assert.deepEqual(servers("deploy/railway/reference.Dockerfile"), ["reference"]);
});

test("the Railway runbook tells the operator to attach a volume at the data folder", () => {
  const readme = readFileSync(path.join(root, "deploy/railway/README.md"), "utf8");
  assert.match(readme, /attach a volume at `\/var\/lib\/pdpp`/u);
  assert.match(readme, /\/var\/lib\/pdpp/u);
});

test("the upgrade steps copy the old identity file from where the old image kept it", () => {
  // Before this change the file sat in the container's working folder, /app/data, because PDPP_DATA_DIR was unset.
  const railway = readFileSync(path.join(root, "deploy/railway/README.md"), "utf8");
  const docker = readFileSync(path.join(root, "deploy/docker/README.md"), "utf8");
  assert.match(railway, /\/app\/data\/instance-identity\.json/u);
  assert.match(docker, /docker cp "\$OLD:\/app\/data\/instance-identity\.json"/u);
  // The restore writes to the configured data folder, so a service on another volume path gets the file there.
  assert.match(railway, /d="\$\{PDPP_DATA_DIR:-\/var\/lib\/pdpp\}".*f="\$d\/instance-identity\.json"/u);
  assert.doesNotMatch(railway, /> \/var\/lib\/pdpp\/instance-identity\.json/u);
});

test("the Docker docs show a named mount, not only the image's anonymous VOLUME", () => {
  const docker = readFileSync(path.join(root, "deploy/docker/README.md"), "utf8");
  assert.match(docker, /docker run -v pdpp-data:\/var\/lib\/pdpp /u);
});

test("the Railway SQLite example puts the database on the volume that holds the identity", () => {
  const example = readFileSync(path.join(root, "deploy/railway/reference.env.example"), "utf8");
  assert.match(example, /^# PDPP_DB_PATH=\/var\/lib\/pdpp\/pdpp\.sqlite$/mu);
  assert.doesNotMatch(example, /PDPP_DB_PATH=\/data\//u);
});

test("the Docker upgrade checks where the SQLite database lives before the old container is removed", () => {
  const docker = readFileSync(path.join(root, "deploy/docker/README.md"), "utf8");
  const check = docker.indexOf("printenv PDPP_DATABASE_URL PDPP_DB_PATH DB_PATH");
  const backup = docker.indexOf('docker cp "$OLD:$(dirname "$DB")/." backup-scan');
  const restore = docker.indexOf("cp -p /backup/* /var/lib/pdpp/");
  const verify = docker.indexOf("The copy on the volume matches the backup.");
  const remove = docker.indexOf("Only after step 2 printed");
  assert.ok(check !== -1 && backup > check && restore > backup && verify > restore && remove > verify, "check, backup, restore, verify, then removal");
});

test("the Docker upgrade keeps the database's own name and tells the new container to look for it", () => {
  const docker = readFileSync(path.join(root, "deploy/docker/README.md"), "utf8");
  // The file is copied out and onto the volume under one name, taken from the old PDPP_DB_PATH.
  assert.match(docker, /export NAME="\$\(basename "\$DB"\)"/u);
  assert.match(docker, /docker cp "\$OLD:\$\(dirname "\$DB"\)\/\." backup-scan/u);
  assert.match(docker, /cp -p "backup-scan\/\$NAME\$ext" "backup\/\$NAME\$ext"/u);
  // A failed copy of the -wal file stops the script; it is never read as "no -wal file".
  assert.doesNotMatch(docker, /docker cp "\$OLD:\$DB\$ext"[^\n]*2>\/dev\/null/u);
  assert.match(docker, /-e PDPP_DB_PATH=\/var\/lib\/pdpp\/"\$NAME"/u);
  // No step tells the new server to look for a fixed name that the copy may not have.
  assert.doesNotMatch(docker, /needs `PDPP_DB_PATH=\/var\/lib\/pdpp\/pdpp\.sqlite`/u);
});

test("the Docker upgrade opens the copy and stops, keeping the old container and the backup, when it does not match", () => {
  const docker = readFileSync(path.join(root, "deploy/docker/README.md"), "utf8");
  assert.match(docker, /fileMustExist: true/u);
  assert.match(docker, /integrity_check/u);
  assert.match(docker, /process\.exit\(1\)/u);
  assert.match(docker, /set -euo pipefail/u);
  assert.match(docker, /not overwriting it/u);
  // Steps 1 and 2 remove neither the old container nor the backup; step 3 removes the old container once, after its checks.
  const upgrade = docker.slice(docker.indexOf("Run the steps in order"), docker.indexOf("3. Only after step 2 printed"));
  assert.doesNotMatch(upgrade, /docker rm\b|rm -rf|docker container rm/u);
});

test("the Railway restore is one command that checks the mount, and runs before the server can start", () => {
  const railway = readFileSync(path.join(root, "deploy/railway/README.md"), "utf8");
  const restore = railway.split("\n").find((line) => line.includes("railway ssh") && line.includes("base64 -d"));
  assert.ok(restore, "there is one restore command");
  assert.match(restore, /\/proc\/mounts/u, "the mount check is in the same command");
  assert.ok(restore.indexOf("/proc/mounts") < restore.indexOf("base64 -d"), "the check comes before the write");
  assert.match(restore, /exit 1/u, "a missing mount stops the command");
  // The server must not start (and record a new identity) before the file is back.
  const holdStart = railway.indexOf("sleep 86400");
  assert.ok(holdStart !== -1 && holdStart < railway.indexOf(restore), "the start command is held before the restore");
  assert.ok(railway.indexOf("Remove the start command and redeploy") > railway.indexOf(restore), "and released after it");
});

test("the Docker upgrade checks that the volume does not exist before it writes anything", () => {
  const docker = readFileSync(path.join(root, "deploy/docker/README.md"), "utf8");
  const step = docker.slice(docker.indexOf("IMAGE=ghcr.io/pdp-connect/data-connect/reference:main"), docker.indexOf("3. Only after step 2 printed"));
  const check = step.indexOf('docker volume inspect "$VOLUME"');
  assert.ok(check !== -1, "step 2 checks whether the volume exists");
  // Nothing that writes (a copy, the volume's creation, any container that mounts it) comes before the check.
  const writes = [...step.matchAll(/docker (cp|volume create|run)\b/gu)].map((match) => match.index ?? 0);
  assert.ok(writes.length >= 3, "step 2 has its writes");
  assert.ok(writes.every((index) => index > check), "every write comes after the existence check");
  assert.match(step, /\bexit 1\b/u, "an existing volume stops the step");
});

test("the Docker upgrade removes only a volume it created: never a named one, and only after the mark it made matches", () => {
  const docker = readFileSync(path.join(root, "deploy/docker/README.md"), "utf8");
  const step = docker.slice(docker.indexOf("IMAGE=ghcr.io/pdp-connect/data-connect/reference:main"), docker.indexOf("3. Only after step 2 printed"));
  // The text around the step must not tell the reader to remove a volume by name either.
  const removals = [...step.matchAll(/docker volume rm\b[^\n]*/gu)];
  assert.equal(removals.length, 1, "one removal, in the undo function");
  assert.match(removals[0]?.[0] ?? "", /^docker volume rm "\$VOLUME"/u, "it names $VOLUME, not a literal volume");
  assert.doesNotMatch(step, /docker volume rm\s+(?!"\$VOLUME")/u);
  // The volume is made with a mark generated in the step, and the removal is inside the branch that checks it.
  assert.match(step, /MARK="pdpp-migration-\$\(date \+%s\)-\$\$-\$RANDOM"/u);
  assert.match(step, /docker volume create --label "pdpp-migration=\$MARK" "\$VOLUME"/u);
  const guarded = step.indexOf('if [ "$(label_of)" = "$MARK" ]; then');
  assert.ok(guarded !== -1 && guarded < (removals[0]?.index ?? 0), "the removal comes after the mark check");
  assert.ok(step.indexOf("trap undo ERR") > step.indexOf("label_of)\" = \"$MARK\" ] ||"), "the undo is armed only after the volume is confirmed to be this step's");
  assert.ok(step.indexOf("trap - ERR") > step.indexOf("trap undo ERR"), "and disarmed once the step has finished");
});

test("the Docker upgrade stages the private identity in a private temp folder of its own, and deletes only what it made", () => {
	const docker = readFileSync(path.join(root, "deploy/docker/README.md"), "utf8");
	const step = docker.slice(docker.indexOf("IMAGE=ghcr.io/pdp-connect/data-connect/reference:main"), docker.indexOf("3. Only after step 2 printed"));
	assert.match(step, /STAGE="\$\(mktemp -d\)"/u, "a new private folder (mktemp -d is mode 0700)");
	// No fixed path in the reader's folder, and no mount of the reader's whole folder.
	assert.doesNotMatch(step, /\.\/instance-identity\.json/u);
	assert.doesNotMatch(step, /-v "\$PWD":/u);
	assert.match(step, /-v "\$STAGE":\/in:ro/u, "only the private folder is mounted");
	// The only file deleted is the one this run staged, and the folder is removed with rmdir (never recursively).
	const removals = [...step.matchAll(/(?<![\w-])(?<!volume )rm\b(?! \.\.\.)[^\n;}]*/gu)].map((match) => match[0].trim()).filter((line) => !line.startsWith("rmdir"));
	assert.ok(removals.length > 0 && removals.every((line) => line === 'rm -f "$STAGE/instance-identity.json"'), `rm only names the staged file: ${removals.join(" | ")}`);
	assert.doesNotMatch(step, /rm -r/u);
	assert.match(step, /rmdir "\$STAGE"/u);
	// It is cleaned up on a failure too, and again on success.
	assert.match(step, /trap drop_stage EXIT/u);
	assert.match(step, /trap - ERR EXIT\n\s+drop_stage/u);
});

test("the Docker upgrade tries the new container with a plain docker run and checks it before anything replaces the old one", () => {
	const docker = readFileSync(path.join(root, "deploy/docker/README.md"), "utf8");
	const intro = docker.slice(docker.indexOf("Run the steps in order"), docker.indexOf("1. Find where the old container"));
	assert.match(intro, /nobody else changes these containers or volumes/u, "states the exclusive-maintenance assumption");
	const step = docker.slice(docker.indexOf("3. Only after step 2 printed"), docker.indexOf("## Revision drift monitoring"));
	const start = step.indexOf('docker run -d --name "$NEW" -v "$VOLUME":/var/lib/pdpp');
	const mounts = step.indexOf("docker inspect -f '{{range .Mounts}}");
	const identity = step.indexOf('echo "same identity"');
	const removeOld = step.indexOf('docker rm "$OLD"');
	const composeUp = step.indexOf("docker compose -f docker-compose.yml -f volume.override.yml up -d");
	assert.ok(start !== -1 && mounts > start && identity > mounts, "start, then the mount and identity checks");
	// Nothing that can remove the old container (docker rm of it, or a Compose recreate) comes before the checks pass.
	assert.ok(removeOld > identity && composeUp > identity, "removal and the Compose switch come after the identity check");
	assert.equal([...step.matchAll(/docker compose\b[^\n]* up\b/gu)].length, 1, "one Compose start, after the checks");
	assert.match(step, /name: \$\{VOLUME\}/u, "an alternate VOLUME is carried into Compose by an override");
	assert.doesNotMatch(step, /`docker compose up`/u);
	assert.equal([...step.matchAll(/docker rm "\$OLD"/gu)].length, 1);
});

test("the Docker upgrade's identity comparison fails loudly when either read fails or returns nothing, and keeps no key in a variable", () => {
	const docker = readFileSync(path.join(root, "deploy/docker/README.md"), "utf8");
	const step = docker.slice(docker.indexOf("3. Only after step 2 printed"), docker.indexOf("## Revision drift monitoring"));
	// Each read is its own pipeline with a failure branch, in a pipefail shell: a read that fails, or finds no private key, fails the step.
	assert.match(step, /set -o pipefail/u);
	assert.match(step, /OLD_SUM="\$\(docker cp "\$OLD:\/app\/data\/instance-identity\.json" - \| tar -xO \| grep -o "\$KEY" \| sha256sum \| cut -d' ' -f1\)" \|\| \{[^}]*exit 1;/u);
	assert.match(step, /NEW_SUM="\$\(docker exec "\$NEW" cat \/var\/lib\/pdpp\/instance-identity\.json \| grep -o "\$KEY" \| sha256sum \| cut -d' ' -f1\)" \|\| \{[^}]*exit 1;/u);
	assert.match(step, /KEY='"private_key":"\[\^"\]\*"'/u);
	// Both digests must be non-empty and not the digest of no input; only then are they compared.
	assert.match(step, /EMPTY=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855/u);
	assert.match(step, /\[ -n "\$OLD_SUM" \] && \[ -n "\$NEW_SUM" \] && \[ "\$OLD_SUM" != "\$EMPTY" \] && \[ "\$NEW_SUM" != "\$EMPTY" \] \|\| \{[^}]*exit 1;/u);
	assert.match(step, /\[ "\$OLD_SUM" = "\$NEW_SUM" \] \|\| \{[^}]*exit 1;/u);
	assert.ok(step.indexOf('echo "same identity"') > step.indexOf('[ "$OLD_SUM" = "$NEW_SUM" ]'), "success is printed only after every check");
	// No variable holds the identity file itself, and operators are told not to trace.
	assert.doesNotMatch(step, /(OLD|NEW)_ID=/u);
	assert.match(step, /Do not run these steps with xtrace/u);
});
