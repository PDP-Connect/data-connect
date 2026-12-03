// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { attestVerifiedRelease, resumableRelease, withoutCodeLoadingEnv } from "./verified-release.ts";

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

// The environment a verified run starts with. A denylist of names cannot define what the run may depend on, so
// whole families are removed (NODE_*, LD_*, DYLD_*) except the few Node variables Node documents as neither
// loading code nor changing which file a specifier resolves to.
test("a verified run's environment has no variable of the code-loading families, whatever its name or case", () => {
  const env = withoutCodeLoadingEnv({
    DYLD_SOMETHING_NEW: "x",
    GCONV_PATH: "/tmp/gconv",
    HOME: "/home/me",
    LANG: "en_US.UTF-8",
    LD_FUTURE_LOADER_VARIABLE: "x",
    ld_preload: "/tmp/inject.so",
    NODE_FUTURE_FLAG: "x",
    NODE_OPTIONS: "--import /tmp/mutable.mjs",
    NODE_REPL_EXTERNAL_MODULE: "/tmp/repl.mjs",
    OPENSSL_CONF: "/tmp/openssl.cnf",
    PATH: "/usr/bin",
  });
  assert.deepEqual(env, { HOME: "/home/me", LANG: "en_US.UTF-8", PATH: "/usr/bin" });
});

test("a verified run keeps the Node variables that load no code and do not change resolution", () => {
  const kept = {
    NODE_DISABLE_COLORS: "1",
    NODE_EXTRA_CA_CERTS: "/etc/ssl/corp.pem",
    NODE_NO_WARNINGS: "1",
    NODE_PENDING_DEPRECATION: "1",
    NODE_TLS_REJECT_UNAUTHORIZED: "1",
    NODE_USE_SYSTEM_CA: "1",
  };
  assert.deepEqual(withoutCodeLoadingEnv(kept), kept);
});
