// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A service held to the letter tile in life.ts (`letterTile`) is drawn as the letter tile wherever the page draws its mark, and that tile is
// the one a service with no logo gets. The Calendar entry is held: it reads any calendar, and the app's icon for its connector is still Apple's logo.

import assert from "node:assert/strict";
import test from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LETTER_TILE_IDS, LIFE_AREAS } from "./life.ts";

const entries = LIFE_AREAS.flatMap((area) => area.sources);
async function drawn(id: string, name: string): Promise<string> {
  // The console's files draw with the classic JSX transform, which reads React from the global scope (as the example's test does).
  Object.assign(globalThis, { React });
  const { ServiceMark } = await import("./service-mark.tsx");
  return renderToStaticMarkup(createElement(ServiceMark, { id, name }));
}

test("a service held to the letter tile is drawn as the letter tile, the same one a service with no logo gets", async () => {
  const held = entries.filter((entry) => entry.letterTile);
  assert.ok(held.length > 0, "no entry is held to the letter tile");
  for (const entry of held) {
    const markup = await drawn(entry.id, entry.name);
    assert.match(markup, /class="pdpp-monogram"/u, `${entry.name} is not drawn as a letter tile`);
    assert.doesNotMatch(markup, /<svg|mask-image|<img/u, `${entry.name} is drawn with a picture`);
    assert.equal(markup, await drawn("a-service-with-no-logo", entry.name), `${entry.name}'s tile is not the one a service with no logo gets`);
  }
  assert.deepEqual([...LETTER_TILE_IDS].sort(), held.map((entry) => entry.id).sort());
});

test("the Calendar entry is held: no brand's mark stands for a service that reads any calendar", async () => {
  const calendar = entries.find((entry) => entry.id === "ical");
  assert.ok(calendar, "the wall has no entry for the calendar connector");
  assert.equal(calendar.name, "Calendar");
  assert.equal(calendar.letterTile, true, "remove this hold only when the connector's own icon is no longer Apple's logo");
  assert.match(await drawn(calendar.id, calendar.name), />C</u);
});
