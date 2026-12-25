// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultProfileRoot } from "./browser-launch.ts";

// Only asks for the folder. A broken guard must not open or create anything in the real home.
test("a test, or a connector a test started, is refused the browser sign-ins of the person running it", (t) => {
  const { HOME, NODE_TEST_CONTEXT, PDPP_TEST_PROCESS } = process.env;
  t.after(() => {
    for (const [name, value] of Object.entries({ HOME, NODE_TEST_CONTEXT, PDPP_TEST_PROCESS })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const refused = /browser sign-ins of the person running it.*Set HOME, or PDPP_BROWSER_PROFILE_ROOT, to a scratch folder/;
  const real = userInfo().homedir;

  process.env.HOME = real;
  assert.throws(defaultProfileRoot, refused);
  process.env.HOME = "/scratch";
  assert.equal(defaultProfileRoot(), join("/scratch", ".pdpp", "profiles"));

  delete process.env.NODE_TEST_CONTEXT;
  process.env.HOME = real;
  process.env.PDPP_TEST_PROCESS = "1";
  assert.throws(defaultProfileRoot, refused);
  delete process.env.PDPP_TEST_PROCESS;
  assert.equal(defaultProfileRoot(), join(real, ".pdpp", "profiles"));
});
