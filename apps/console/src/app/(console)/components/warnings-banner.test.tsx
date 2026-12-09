// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WarningsBanner } from "./warnings-banner.tsx";

Object.assign(globalThis, { React });

test("the advisory banner keeps the unnumbered heading for one warning", () => {
  const html = renderToStaticMarkup(<WarningsBanner warnings={[{ code: "count_downgraded" }]} />);
  assert.match(html, />Read warning</u);
});
