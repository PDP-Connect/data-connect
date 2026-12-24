// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  __setLocalCollectorProfilesDirectoryForTest,
  __setLocalCollectorReleaseForTest,
  listLocalCollectorProfileKeys,
  storedDeviceOnlyProfileKeys,
  readPinnedLocalCollectorManifest,
  readLocalCollectorArtifactDigest,
  readLocalCollectorProfile,
  readLocalCollectorRelease,
} from "../server/local-collector-profiles.ts";

const ARTIFACT_DIGEST = /^sha256:[a-f0-9]{64}$/;

test("a pinned local-collector connector resolves to its pinned Collection Profile", () => {
  const profile = readLocalCollectorProfile("claude-code");
  assert.ok(profile);
  assert.equal(profile.connector_key, "claude-code");
  assert.ok(Array.isArray(profile.streams) && profile.streams.length > 0);
  assert.match(readLocalCollectorArtifactDigest("claude-code") ?? "", ARTIFACT_DIGEST);
  const release = readLocalCollectorRelease("claude-code");
  assert.ok(release);
  assert.equal(release.artifactDigest, readLocalCollectorArtifactDigest("claude-code"));
  assert.deepEqual(release.manifest, profile);
});

test("a connector the local collector does not install has no local-collector profile", () => {
  // google-messages has a local-collector definition but no published
  // Collection Profile, so the collector cannot run it.
  assert.equal(readLocalCollectorProfile("google-messages"), null);
  assert.equal(readLocalCollectorProfile("gmail"), null);
  assert.equal(readLocalCollectorArtifactDigest("gmail"), null);
  assert.equal(readLocalCollectorRelease("gmail"), null);
});

test("a key that is not a connector key never reaches the filesystem", () => {
  assert.equal(readLocalCollectorProfile("../local-collector-profiles/claude-code"), null);
  assert.equal(readLocalCollectorProfile("claude_code"), null);
  assert.equal(readLocalCollectorProfile(""), null);
});


test("the pin directory and release override enumerate keys once, without opening arbitrary files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "local-profile-keys-"));
  __setLocalCollectorProfilesDirectoryForTest(dir);
  __setLocalCollectorReleaseForTest("fixture-valid", { artifactDigest: `sha256:${"a".repeat(64)}`, manifest: { display_name: "Fixture" } });
  t.after(() => {
    __setLocalCollectorReleaseForTest("fixture-valid", null);
    __setLocalCollectorProfilesDirectoryForTest(null);
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "fixture-valid.pin.json"), "invalid");
  writeFileSync(join(dir, "fixture-invalid.pin.json"), "invalid");
  writeFileSync(join(dir, "not-a-pin.json"), "{}");
  assert.deepEqual(listLocalCollectorProfileKeys(), ["fixture-invalid", "fixture-valid"]);
  assert.equal(readPinnedLocalCollectorManifest("fixture-invalid").kind, "invalid_pin");
  assert.deepEqual(readPinnedLocalCollectorManifest("fixture-valid"), {
    kind: "verified", manifest: { connector_id: "fixture-valid", display_name: "Fixture" },
  });
});

test("only stored profiles not already handled by the installed set are selected", () => {
  assert.deepEqual(storedDeviceOnlyProfileKeys(
    ["one", "one", "two", "three"], new Set(["one", "two"]), new Set(["two"])
  ), ["one"]);
});
