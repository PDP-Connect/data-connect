// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("auto-update settings mount through production's session-admin policy", () => {
  // Source-only wiring check: no application, sessions, HTTP, or settings store.
  const server = readFileSync(new URL("../server/index.ts", import.meta.url), "utf8");
  const routes = readFileSync(new URL("../server/routes/owner-connector-install.ts", import.meta.url), "utf8");
  const mount = /mountOwnerConnectorInstall\(app,\s*\{([\s\S]*?)\n\s*\} as unknown as Parameters<typeof mountOwnerConnectorInstall>/.exec(server)?.[1];
  assert.ok(mount, "the production connector-install mount must be found");
  const admin = /\brequireAdmin:\s*(\w+)\s*,/.exec(mount)?.[1];
  assert.ok(admin, "production supplies an admin guard");
  const purpose = new RegExp(`\\bconst ${admin} = (\\w+)\\("([^"]+)"\\);`).exec(server);
  assert.equal(purpose?.[2], "server_page");
  const factory = purpose?.[1];
  assert.ok(factory);
  assert.match(server, new RegExp(`\\bconst ${factory} = createInstallAdminGuard<ResLike>\\(`));
  assert.match(routes, /app\.post\("\/v1\/owner\/connector-install\/auto-update\/settings",\s*options\.requireAdmin,\s*autoUpdateSettingsHandler\);/);
});
