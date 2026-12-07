// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { followLegacyDeveloperModeLink } from "./legacy-developer-mode-link.tsx";

test("only the old Developer mode fragment replaces the Settings address", () => {
  const destinations: string[] = [];
  const replace = (href: string) => destinations.push(href);
  for (const hash of ["", "#about", "#developer-mode-other", "#developer-mode"]) {
    followLegacyDeveloperModeLink({ hash, replace });
  }
  assert.deepEqual(destinations, ["/settings/for-developers#developer-mode"]);
});
