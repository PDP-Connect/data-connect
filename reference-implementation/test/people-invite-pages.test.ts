// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { startPeopleWorld } from "./helpers/people/world.ts";

test("the hosted sign-in page for several people explains recovery inline", async () => {
  const world = await startPeopleWorld();
  try {
    const response = await fetch(new URL("/owner/login", world.asUrl), {
      headers: { Accept: "text/html" },
      redirect: "manual",
    });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.equal(html.match(/Forgot password\?/gu)?.length, 1);
    assert.match(html, /Forgot password\? <a href="\/owner\/recover">Use your recovery code<\/a> to choose a new password/u);
    assert.match(html, /Need an invite\? Ask the person who manages this DataConnect\./u);
    // Admin help is not built yet, so the page must not offer it.
    assert.doesNotMatch(html, /turned on help|ask them\./iu);
    assert.doesNotMatch(html, /Ask whoever installed DataConnect/u);
  } finally {
    await world.close();
  }
});
