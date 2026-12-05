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

// The server's identity file lives in PDPP_DATA_DIR and the database remembers it, so a reference image
// whose data folder is not on a volume cannot keep the identity across a redeploy.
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
  assert.match(readme, /Attach a Railway volume at\s+that path/u);
  assert.match(readme, /\/var\/lib\/pdpp/u);
});
