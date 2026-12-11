// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { focusedProofFaults } from "./helpers/people/focused-proofs.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

// The sharded guard (people-server-isolation.test.ts) cannot start a proof that needs the loopback sign-in service. This file is
// in PRIVATE_NETWORK_TEST_FILES, so it runs in the runner's private-network step, where it can: it runs each registered private
// proof in its own process and requires a passed, unskipped leaf titled with the route, so a renamed, emptied or skipped
// proof turns this red. The PostgreSQL private-network step starts its disposable database in the same namespace.
const read = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/people/${name}`, import.meta.url), "utf8"));
const manifest = read("access-manifest.json") as { entries: Record<string, unknown> };
const unproven = read("server-unproven-controls.json") as Record<"both" | "sqlite" | "postgres", Record<string, string>>;

test("every registered proof that needs the private network runs here, and its route's leaf passed", () => {
  const postgresConfigured = Boolean(configuredPostgresTestUrl);
  if (process.env.PDPP_TEST_PROFILE === "postgres") {
    assert.ok(postgresConfigured, "the PostgreSQL private-network run needs its disposable database");
  }
  const faults = focusedProofFaults({
    registry: read("server-focused-proofs.json"),
    routeKeys: Object.keys(manifest.entries).filter((key) => key.startsWith("AS ") || key.startsWith("RS ")),
    unproven: [unproven.both, unproven.sqlite],
    postgresUnproven: unproven.postgres,
    testDir: new URL("./", import.meta.url),
    postgresConfigured,
    scope: "private",
    progress: (message) => process.stderr.write(message),
  });
  assert.deepEqual(faults, []);
});
