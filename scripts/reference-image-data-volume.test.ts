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
  assert.match(docker, /docker cp <old-container>:\/app\/data\/instance-identity\.json/u);
  // The restore writes to the configured data folder, so a service on another volume path gets the file there.
  assert.match(railway, /\$\{PDPP_DATA_DIR:-\/var\/lib\/pdpp\}\/instance-identity\.json/u);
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
  const check = docker.indexOf("printenv PDPP_DATABASE_URL PDPP_DB_PATH");
  const backup = docker.indexOf("docker cp <old-container>:\"<PDPP_DB_PATH>\"");
  const restore = docker.indexOf("cp /in/backup/*");
  const remove = docker.indexOf("Only now remove the old container");
  assert.ok(check !== -1 && backup > check && restore > backup && remove > restore, "check, then backup, then restore, then removal");
});
