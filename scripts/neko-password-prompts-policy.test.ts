// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The remote browser must never show a save-password or breach prompt: on a phone the prompt covers the page and
// cannot be reached. Chrome for Testing (the browser that runs) reads machine policy only from its own directory,
// so the policy must be installed in every directory a browser in the n.eko image may read.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "vitest";

const REPO_ROOT = path.join(import.meta.dirname, "..");
const POLICY_FILE = "docker/neko/password-prompts-policy.json";
const POLICY_DIRECTORIES = [
  "/etc/opt/chrome_for_testing/policies/managed",
  "/etc/opt/chrome/policies/managed",
  "/etc/chromium/policies/managed",
];

function read(file: string): string {
  return readFileSync(path.join(REPO_ROOT, file), "utf8");
}

test("the policy turns off the password manager and breach warnings", () => {
  assert.deepEqual(JSON.parse(read(POLICY_FILE)), {
    PasswordLeakDetectionEnabled: false,
    PasswordManagerEnabled: false,
  });
});

test("the n.eko image installs the policy for every browser it may launch", () => {
  const dockerfile = read("docker/neko/Dockerfile").replaceAll("\\\n", " ");
  const install = dockerfile.split("\n").find((line) => line.includes(`source=${POLICY_FILE}`));
  assert.ok(install, "the Dockerfile mounts the password-prompts policy");
  for (const directory of POLICY_DIRECTORIES) {
    assert.ok(install.includes(directory), `installed under ${directory}`);
  }
});

test("policies.json does not repeat the password setting, so there is one source", () => {
  assert.equal("PasswordManagerEnabled" in JSON.parse(read("docker/neko/policies.json")), false);
});
