// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { navTrail } from "../components/navigation-trail.ts";
import { developersTrail, settingsTrail } from "./settings-trail.ts";

const APP = fileURLToPath(new URL("..", import.meta.url));
const SUB_PAGES = [
  "settings/password-and-sign-in/page.tsx",
  "settings/remote-access/page.tsx",
  "settings/troubleshooting/page.tsx",
  "settings/data-source-updates/page.tsx",
  "privacy/page.tsx",
];

test("the trail uses the current Settings menu label, then the page", () => {
  assert.deepEqual(settingsTrail("Privacy"), navTrail("/settings", { label: "Privacy" }));
});

test("the pages For developers lists go back through For developers to Settings", async () => {
  assert.deepEqual(developersTrail({ label: "Webhooks" }), navTrail("/settings", { href: "/settings/for-developers", label: "For developers" }, { label: "Webhooks" }));
  for (const rel of ["settings/for-developers/page.tsx", "server-checks/access-for-scripts-and-tools/page.tsx", "server-checks/sign-in-apps-for-data-sources/page.tsx", "webhooks/page.tsx", "device-exporters/page.tsx"]) {
    const source = await readFile(`${APP}${rel}`, "utf8");
    assert.match(source, /developersTrail\(|settingsTrail\("For developers"\)/, `${rel} needs the For developers trail`);
  }
});

test("every Settings sub-page has the same way back, and no page has a second one", async () => {
  for (const rel of SUB_PAGES) {
    const source = await readFile(`${APP}${rel}`, "utf8");
    assert.match(source, /settingsTrail\(/, `${rel} needs the Settings trail`);
    assert.doesNotMatch(source, /Back to Settings/, `${rel} keeps one way back, the trail`);
  }
});

test("the release link is one full row on the Updates page, and Settings names the version in its Updates line", async () => {
  const updates = await readFile(`${APP}settings/data-source-updates/page.tsx`, "utf8");
  // GRAMMAR.md 3 (round 2): the version is one external link row; "See the latest version" is its second line.
  assert.match(updates, /<Row external href="https:\/\/github.com\/PDP-Connect\/data-connect\/releases" name=\{`DataConnect \$\{getProductIdentity\(\)\.version\}`\} second="See the latest version" \/>/);
  const settings = await readFile(`${APP}settings/page.tsx`, "utf8");
  assert.match(settings, /name="Data source updates" second=\{`DataConnect \$\{identity\.version\} · /);
});
