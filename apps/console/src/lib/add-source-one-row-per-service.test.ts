// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { groupAddSourceWays } from "../app/(console)/sources/add/add-source-service-rows.ts";

test("distinct setup paths meet only at an authored service identity", () => {
  const ways = [
    { connectorKey: "github-browser", displayName: "GitHub (browser)", serviceId: "https://registry.pdpp.dev/sources/github", serviceName: "GitHub" },
    { connectorKey: "github", displayName: "GitHub", serviceId: "https://registry.pdpp.dev/sources/github", serviceName: "GitHub" },
    { connectorKey: "github-tool", displayName: "GitHub Tool", serviceId: "https://registry.pdpp.dev/sources/github-tool" },
    { connectorKey: "unknown", displayName: "GitHub" },
  ];
  const groups = groupAddSourceWays(ways);
  assert.deepEqual(groups.map((group) => group.name), ["GitHub", "GitHub Tool", "GitHub"]);
  assert.deepEqual(groups.map((group) => group.ways.map((way) => way.connectorKey)), [
    ["github-browser", "github"], ["github-tool"], ["unknown"],
  ]);
});
