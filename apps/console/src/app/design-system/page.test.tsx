// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import InkCarbonShowcase from "./page.tsx";

Object.assign(globalThis, { React });

test("the console specimens show the approved relative time and kept promises", () => {
  const html = renderToStaticMarkup(<InkCarbonShowcase />);
  assert.match(html, />4 minutes ago</u);
  assert.match(html, /Syncing stops\. Your records are kept\./u);
  assert.match(html, /Your records and sign-in are kept\./u);
});
