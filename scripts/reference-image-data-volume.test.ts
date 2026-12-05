// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "vitest";

const root = path.resolve(import.meta.dirname, "..");

/** The lines of the stage that starts `FROM base AS reference`, up to the next FROM. */
function referenceStage(file: string): string[] {
  const lines = readFileSync(path.join(root, file), "utf8").replace(/\\\n/gu, " ").split("\n");
  const start = lines.findIndex((line) => /^FROM base AS reference\s*$/u.test(line));
  assert.notEqual(start, -1, `${file} has a reference stage`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^FROM /u.test(line));
  return end === -1 ? rest : rest.slice(0, end);
}

// The server's identity file lives in PDPP_DATA_DIR, so a reference image whose data folder is not on a
// volume cannot keep the identity across a redeploy.
const images = [
  { file: "Dockerfile", declaresVolume: true },
  { file: "deploy/docker/Dockerfile", declaresVolume: true },
  // Railway attaches a volume in the service settings; its README says where.
  { file: "deploy/railway/reference.Dockerfile", declaresVolume: false },
];

for (const { file, declaresVolume } of images) {
  test(`${file}: the reference image keeps its data folder at /var/lib/pdpp`, () => {
    const stage = referenceStage(file);
    assert.ok(stage.some((line) => /^\s*ENV\b.*\bPDPP_DATA_DIR=\/var\/lib\/pdpp(\s|$)/u.test(line)), "PDPP_DATA_DIR is set");
    assert.ok(stage.some((line) => /^RUN mkdir -p \/var\/lib\/pdpp\s*$/u.test(line)), "the folder exists in the image");
    const volume = stage.some((line) => /^VOLUME\s+(\["\/var\/lib\/pdpp"\]|\/var\/lib\/pdpp)\s*$/u.test(line));
    assert.equal(volume, declaresVolume, declaresVolume ? "the folder is a declared volume" : "no VOLUME line (Railway attaches its own)");
  });
}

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
  const backup = docker.indexOf('docker cp "$OLD:$DB" "backup/$NAME"');
  const restore = docker.indexOf("cp -p /in/backup/* /var/lib/pdpp/");
  const verify = docker.indexOf("The copy on the volume matches the backup.");
  const remove = docker.indexOf("Only after step 2 printed");
  assert.ok(check !== -1 && backup > check && restore > backup && verify > restore && remove > verify, "check, backup, restore, verify, then removal");
});

test("the Docker upgrade keeps the database's own name and tells the new container to look for it", () => {
  const docker = readFileSync(path.join(root, "deploy/docker/README.md"), "utf8");
  // The file is copied out and onto the volume under one name, taken from the old PDPP_DB_PATH.
  assert.match(docker, /export NAME="\$\(basename "\$DB"\)"/u);
  assert.match(docker, /docker cp "\$OLD:\$DB\$ext" "backup\/\$NAME\$ext"/u);
  assert.match(docker, /PDPP_DB_PATH=\/var\/lib\/pdpp\/<the same name>/u);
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
  // No step in the upgrade removes the old container or the backup.
  const upgrade = docker.slice(docker.indexOf("Run the steps in order"), docker.indexOf("The image installs Chromium"));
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
