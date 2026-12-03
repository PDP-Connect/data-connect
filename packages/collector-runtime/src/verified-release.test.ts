// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { attestVerifiedRelease, resumableRelease } from "./verified-release.ts";

const entrypoint = "/store/release/dist/entry.mjs";
const command = "/usr/bin/node";

test("an attested release is resumable for a run that launches its verified file", () => {
  const release = attestVerifiedRelease({ command, digest: "sha256:aaa", entrypoint });
  assert.equal(resumableRelease(release, { args: [entrypoint], command }), release);
});

test("a release the resolver did not attest is not resumable, however it is built", () => {
  const forged = { command, digest: "sha256:aaa", entrypoint };
  const copied = { ...attestVerifiedRelease({ command, digest: "sha256:aaa", entrypoint }) };
  assert.equal(resumableRelease(forged, { args: [entrypoint], command }), null);
  assert.equal(resumableRelease(copied, { args: [entrypoint], command }), null);
  assert.equal(resumableRelease(undefined, { args: [entrypoint], command }), null);
});

test("an attested release does not cover a run that launches a different file", () => {
  const release = attestVerifiedRelease({ command, digest: "sha256:aaa", entrypoint });
  assert.equal(resumableRelease(release, { args: ["/home/me/script.mjs"], command }), null);
});

// The verified file must be the whole program the run launches, not one argument
// among others: a mutable script can run first, or load the verified file as data.
test("an attested release does not cover a launch that names the verified file as anything but the only argument", () => {
  const release = attestVerifiedRelease({ command, digest: "sha256:aaa", entrypoint });
  const mutable = "/home/me/mutable.mjs";
  assert.equal(resumableRelease(release, { args: [mutable, entrypoint], command }), null, "entry file not first");
  assert.equal(
    resumableRelease(release, { args: ["--import", mutable, entrypoint], command }),
    null,
    "preloaded script"
  );
  assert.equal(resumableRelease(release, { args: [entrypoint, "--flag"], command }), null, "extra arguments");
  assert.equal(resumableRelease(release, { args: [entrypoint], command: "/home/me/wrapper" }), null, "another command");
});
