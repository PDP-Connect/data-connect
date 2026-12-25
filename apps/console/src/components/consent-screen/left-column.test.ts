// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { LEFT_COLUMN, leftColumnStays, leftColumnVariables } from "./left-column.ts";

const identity = 300;
const foot = 90;
const taken = identity + foot + LEFT_COLUMN.top + LEFT_COLUMN.gap + LEFT_COLUMN.below;

test("the left column stays only while its lower part keeps a usable height under everything the styles take away", () => {
  const stays = (viewport: number) => leftColumnStays({ identity, foot, after: 600, viewport });
  assert.equal(stays(taken + LEFT_COLUMN.usable), true);
  assert.equal(stays(taken + LEFT_COLUMN.usable - 1), false);
  // A foot that is in the flow takes nothing from the window.
  assert.equal(leftColumnStays({ identity, foot: 0, after: 600, viewport: taken - foot + LEFT_COLUMN.usable }), true);
});

test("a lower part shorter than the usable height needs only its own", () => {
  assert.equal(leftColumnStays({ identity, foot, after: 40, viewport: taken + 40 }), true);
  assert.equal(leftColumnStays({ identity, foot, after: 40, viewport: taken + 39 }), false);
});

test("the styles take from the window exactly the lengths the decision subtracts", () => {
  const variables = leftColumnVariables({ identity, foot });
  assert.equal(Number.parseInt(variables["--stick-reserved"] ?? "", 10) + identity + foot, taken);
  const css = readFileSync(new URL("./consent-screen.module.css", import.meta.url), "utf8");
  const sticky = css.slice(css.indexOf(".pickerGrid[data-stick] .who"), css.indexOf("@media (max-width: 959px)"));
  for (const name of Object.keys(variables)) assert.ok(sticky.includes(`var(${name})`), name);
  assert.ok(sticky.includes("max-height: calc(100dvh - var(--identity-height) - var(--foot-height) - var(--stick-reserved));"));
  assert.doesNotMatch(sticky, /\d+px|--scale-/u, "no second copy of a length");
});
