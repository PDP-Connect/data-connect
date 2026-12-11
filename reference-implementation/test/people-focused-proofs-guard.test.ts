// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { focusedProofFaults } from "./helpers/people/focused-proofs.ts";

// The real registry is empty, so these tests give the guard a non-empty one: real child runs of small proof files.
const dir = mkdtempSync(join(tmpdir(), "pdpp-focused-proofs-"));
after(() => rmSync(dir, { force: true, recursive: true }));
// Outside the package, a .ts file loads as CommonJS unless its folder says otherwise.
writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
const backends = pathToFileURL(new URL("./helpers/people/both-backends.ts", import.meta.url).pathname).href;
const KEY = "AS POST /example/route";

function proofFile(name: string, body: string): string {
  writeFileSync(join(dir, name), `import { test } from "node:test";\nimport { eachBackend } from ${JSON.stringify(backends)};\n// sameRefusal\n${body}\n`);
  return name;
}

function faults(file: string, extra: { unproven?: Record<string, string>[]; key?: string; postgres?: boolean; privateNetworkFiles?: string[]; postgresUnproven?: Record<string, string>; scope?: "shared" | "private" } = {}): string[] {
  return focusedProofFaults({
    registry: { [extra.key ?? KEY]: file },
    routeKeys: [KEY],
    unproven: extra.unproven ?? [{}],
    testDir: pathToFileURL(`${dir}/`),
    postgresConfigured: extra.postgres ?? false,
    privateNetworkFiles: extra.privateNetworkFiles ?? [],
    ...(extra.postgresUnproven ? { postgresUnproven: extra.postgresUnproven } : {}),
    ...(extra.scope ? { scope: extra.scope } : {}),
  });
}

test("a proof that runs the route through eachBackend and passes is accepted", () => {
  const file = proofFile("good.test.ts", `eachBackend(${JSON.stringify(KEY)}, async () => {});`);
  assert.deepEqual(faults(file), []);
});

test("a proof titled with the route alone, as a people-world test is, is accepted", () => {
  const file = proofFile("world-style.test.ts", `// startPeopleWorld supplies the store here.\ntest(${JSON.stringify(KEY)}, async () => {});`);
  assert.deepEqual(faults(file), []);
  assert.deepEqual(faults(file, { postgres: true }), []);
});

test("a bare route title counts only in a file that starts a people world", () => {
  const file = proofFile("bare.test.ts", `test(${JSON.stringify(KEY)}, async () => {});`);
  assert.match(faults(file).join("\n"), /starts a people world/);
});

test("a proof whose leaf is skipped, or titled for another route, is refused", () => {
  const skipped = proofFile("skipped.test.ts", `test(${JSON.stringify(`${KEY} (SQLite)`)}, { skip: "later" }, async () => {});`);
  assert.match(faults(skipped).join("\n"), /no passed, unskipped test titled "AS POST \/example\/route"/);
  const other = proofFile("other.test.ts", `eachBackend("AS GET /another/route", async () => {});`);
  assert.match(faults(other).join("\n"), /no passed, unskipped test titled/);
});

test("a proof that fails, or whose PostgreSQL leaf is missing when PostgreSQL is configured, is refused", () => {
  const failing = proofFile("failing.test.ts", `eachBackend(${JSON.stringify(KEY)}, async () => { throw new Error("leaks"); });`);
  assert.match(faults(failing).join("\n"), /must pass/);
  const sqliteOnly = proofFile("sqlite-only.test.ts", `test(${JSON.stringify(`${KEY} (SQLite)`)}, async () => {});`);
  assert.match(faults(sqliteOnly, { postgres: true }).join("\n"), /through eachBackend/);
});

test("a registered route must exist, leave the unproven lists, and not pin a backend", () => {
  const file = proofFile("pinned.test.ts", `const backend = "sqlite";\neachBackend(${JSON.stringify(KEY)}, async () => {});`);
  assert.match(faults(file).join("\n"), /do not pin one backend/);
  assert.match(faults(file, { key: "AS GET /gone" }).join("\n"), /no longer lists/);
  assert.match(faults(file, { unproven: [{ [KEY]: "reason" }] }).join("\n"), /leaves every unproven list/);
});

test("a proof that needs the loopback sign-in service must be in the private-network list; the shared guard does not run it", () => {
  const file = proofFile("provider.test.ts", `// from "./helpers/people/provider-world.ts"\nimport { eachBackend } from "x";\ntest(${JSON.stringify(KEY)}, async () => { throw new Error("only the private-network step may run this"); });`);
  assert.match(faults(file).join("\n"), /PRIVATE_NETWORK_TEST_FILES/);
  const listed = { privateNetworkFiles: [`test/${file}`] };
  assert.deepEqual(faults(file, listed), []);
  assert.match(faults(file, { ...listed, postgresUnproven: { [KEY]: "stale gap" } }).join("\n"), /leaves every unproven list/);
  // A route that runs on PostgreSQL must not sit in that list.
  const plain = proofFile("plain.test.ts", `eachBackend(${JSON.stringify(KEY)}, async () => {});`);
  assert.match(faults(plain, { postgresUnproven: { [KEY]: "x" } }).join("\n"), /leaves every unproven list/);
});

test("the private-network guard runs a listed proof and requires its passed, unskipped SQLite leaf", () => {
  const listed = (file: string) => ({ privateNetworkFiles: [`test/${file}`], scope: "private" as const });
  const good = proofFile("private-good.test.ts", `eachBackend(${JSON.stringify(KEY)}, async () => {});`);
  assert.deepEqual(faults(good, listed(good)), []);
  const renamed = proofFile("private-renamed.test.ts", `eachBackend("AS POST /other/route", async () => {});`);
  assert.match(faults(renamed, listed(renamed)).join("\n"), /through eachBackend/);
  const skipped = proofFile("private-skipped.test.ts", `test.skip(${JSON.stringify(`${KEY} (SQLite)`)}, async () => {});`);
  assert.match(faults(skipped, listed(skipped)).join("\n"), /through eachBackend/);
  // A comment that mentions the service does not take a file out of the shard run.
  const comment = proofFile("private-comment.test.ts", `// provider-world\neachBackend(${JSON.stringify(KEY)}, async () => {});`);
  assert.match(faults(comment, { scope: "private" }).join("\n"), /PRIVATE_NETWORK_TEST_FILES/);
});

test("the private-network guard requires a PostgreSQL leaf when the runner supplies PostgreSQL", () => {
  const file = proofFile("private-pg.test.ts", `eachBackend(${JSON.stringify(KEY)}, async () => {});`);
  const input = {
    registry: { [KEY]: file }, routeKeys: [KEY], unproven: [],
    testDir: pathToFileURL(`${dir}/`), postgresConfigured: true,
    privateNetworkFiles: [`test/${file}`], scope: "private" as const,
  };
  const sqlite = `${KEY} (SQLite)`;
  const postgres = `${KEY} (PostgreSQL)`;
  assert.match(focusedProofFaults(input, () => new Set([sqlite])).join("\n"), /through eachBackend/);
  assert.deepEqual(focusedProofFaults(input, () => new Set([sqlite, postgres])), []);
});

test("each registered file's run is reported as it ends, so a long list never goes silent", () => {
  const first = proofFile("progress-first.test.ts", `eachBackend(${JSON.stringify(KEY)}, async () => {});`);
  const second = proofFile("progress-second.test.ts", `eachBackend("AS GET /second/route", async () => {});`);
  const seen: string[] = [];
  const result = focusedProofFaults({
    registry: { [KEY]: first, "AS GET /second/route": second },
    routeKeys: [KEY, "AS GET /second/route"],
    unproven: [{}],
    testDir: pathToFileURL(`${dir}/`),
    postgresConfigured: false,
    privateNetworkFiles: [],
    progress: (message) => seen.push(message),
  });
  assert.deepEqual(result, []);
  assert.deepEqual(seen, [`focused proof ran: ${first}\n`, `focused proof ran: ${second}\n`]);
  // A file that fails to run is reported too: the wait for it is over either way.
  const broken = proofFile("progress-broken.test.ts", `throw new Error("broken");`);
  const failedSeen: string[] = [];
  const failed = focusedProofFaults({
    registry: { [KEY]: broken },
    routeKeys: [KEY],
    unproven: [{}],
    testDir: pathToFileURL(`${dir}/`),
    postgresConfigured: false,
    privateNetworkFiles: [],
    progress: (message) => failedSeen.push(message),
  });
  assert.match(failed.join("\n"), /must pass/);
  assert.deepEqual(failedSeen, [`focused proof ran: ${broken}\n`]);
});
