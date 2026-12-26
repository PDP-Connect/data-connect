// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// A home that cannot be used refuses remote access, and the owner reads why: the sentence reaches the public error.
import assert from "node:assert/strict";
import test from "node:test";
import { ReachabilityError } from "../server/reachability/approvals.ts";
import { homeRefusal } from "../server/reachability/desktop-host.ts";
import { HOME_UNUSABLE } from "../server/reachability/socket-home.ts";
import { noHostReason, publicReachabilityError } from "../server/routes/owner-reachability.ts";

test("the sentence about the home reaches the owner under its own code", () => {
  const problem = Object.assign(new Error("DataConnect saved this install's remote access files at /x/home, but that folder is gone. Put it back."), { code: HOME_UNUSABLE });
  assert.deepEqual(publicReachabilityError(homeRefusal(problem)), { code: "host_home_unusable", message: problem.message });
});

test("a refusal with no sentence says nothing about the folder", () => {
  const { message, code } = publicReachabilityError(new ReachabilityError("host_home_unusable"));
  assert.equal(code, "host_home_unusable");
  assert.match(message, /could not complete/);
});

test("with no remote access host, Windows says that it has none yet; other systems say that it is not running", () => {
  assert.equal(publicReachabilityError(noHostReason("win32")).code, "host_system_unsupported");
  for (const platform of ["darwin", "linux"] as const) {
    assert.equal(publicReachabilityError(noHostReason(platform)).code, "host_runtime_unavailable");
  }
});
