// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { attestVerifiedRelease, resumableRelease } from "./verified-release.ts";

const entrypoint = "/store/release/dist/entry.mjs";

test("an attested release is resumable for a run that launches its verified file", () => {
  const release = attestVerifiedRelease({ digest: "sha256:aaa", entrypoint });
  assert.equal(resumableRelease(release, ["--flag", entrypoint]), release);
});

test("a release the resolver did not attest is not resumable, however it is built", () => {
  const forged = { digest: "sha256:aaa", entrypoint };
  const copied = { ...attestVerifiedRelease({ digest: "sha256:aaa", entrypoint }) };
  assert.equal(resumableRelease(forged, [entrypoint]), null);
  assert.equal(resumableRelease(copied, [entrypoint]), null);
  assert.equal(resumableRelease(undefined, [entrypoint]), null);
});

test("an attested release does not cover a run that launches a different file", () => {
  const release = attestVerifiedRelease({ digest: "sha256:aaa", entrypoint });
  assert.equal(resumableRelease(release, ["/home/me/script.mjs"]), null);
});
