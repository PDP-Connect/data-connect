// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The person-isolation sweep: every server route of the access manifest, each over a fresh two-person world.
 * One file took nine to eleven minutes of the PostgreSQL lane, so the routes are dealt over
 * `test/people-server-isolation-routes-<part>.test.ts`. `test/people-server-isolation.test.ts` checks that every
 * route is in exactly one part and that every part has its file.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { dedicatedPostgresTestUrl } from "../dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "../postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "../postgres-test-urls.ts";
import { redDrift } from "./server-isolation.ts";
import { datasetControl, type IsolationRow, RS_REASON, routeFamily, runIsolationRow } from "./server-isolation-cases.ts";
import { type PeopleWorld, type PeopleWorldOptions, startPeopleWorld } from "./world.ts";

const manifest = JSON.parse(
  readFileSync(new URL("../../fixtures/people/access-manifest.json", import.meta.url), "utf8")
) as {
  entries: Record<string, unknown>;
};
export const serverKeys = Object.keys(manifest.entries)
  .filter((key) => key.startsWith("AS ") || key.startsWith("RS "))
  .sort();
const ownerBearerPersonRoutes = new Set(
  Object.entries(manifest.entries)
    .filter(([key, entry]) => {
      const route = entry as { class?: string; evidence?: string; result?: string };
      return key.startsWith("RS ") && route.class === "person" &&
        (route.result === "claimed_not_tested" || (route.result === "green_guard" && route.evidence === "isolation"));
    })
    .map(([key]) => key),
);
interface ExpectedFinding {
  key: string;
  kind: "content" | "existence";
  evidence: string;
}
type Backend = "sqlite" | "postgres";
type BackendExpectations<T> = Record<Backend | "both", T>;

const expectedRed = JSON.parse(
  readFileSync(new URL("../../fixtures/people/server-expected-red.json", import.meta.url), "utf8")
) as BackendExpectations<ExpectedFinding[]>;
const expectedGreen = JSON.parse(
  readFileSync(new URL("../../fixtures/people/server-expected-green.json", import.meta.url), "utf8")
) as BackendExpectations<ExpectedFinding[]>;
export const unprovenControls = JSON.parse(
  readFileSync(new URL("../../fixtures/people/server-unproven-controls.json", import.meta.url), "utf8")
) as BackendExpectations<Record<string, string>>;
// A route the sweep cannot drive (its fixture world has no runnable connector, provider or pending request) is proven by a
// focused test instead: key -> test file, whose source must hold a test titled with the route key. Never also listed above.
export const focusedProofs = JSON.parse(
  readFileSync(new URL("../../fixtures/people/server-focused-proofs.json", import.meta.url), "utf8")
) as Record<string, string>;
export const postgresUrl = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
export const backend: Backend = postgresUrl ? "postgres" : "sqlite";
const expectedRows = [...expectedRed.both, ...expectedRed[backend]];
const expectedGreenRows = [...expectedGreen.both, ...expectedGreen[backend]];
// A route the green list names is driven here even when the access manifest's replay already covers it.
const driveWithOwnerBearer = new Set([
  ...ownerBearerPersonRoutes,
  ...expectedGreenRows.map(({ key }) => key).filter((key) => key.startsWith("RS ")),
]);
const expected = expectedRows.map(({ key }) => key);
const allowedUnproven = { ...unprovenControls.both, ...unprovenControls[backend] };
// The generic sweep still reports these rows "unproven"; the focused test is what proves them.
const sweepUnproven = [...Object.keys(allowedUnproven), ...Object.keys(focusedProofs)];

let databaseUrl: string | undefined;

/** Runs `body` over a new two-person world, in a database of its own when PostgreSQL is configured. */
export async function freshWorld(body: (world: PeopleWorld) => Promise<void>, options?: PeopleWorldOptions): Promise<void> {
  async function run() {
    const world = await startPeopleWorld(databaseUrl ? { ...options, databaseUrl } : options);
    try {
      await body(world);
    } finally {
      await world.close();
    }
  }
  if (!postgresUrl) {
    return run();
  }
  await withTemporaryPostgresDatabase(
    { connectionString: postgresUrl, databaseName: `pdpp_test_isolation_${randomBytes(4).toString("hex")}_1` },
    async (url) => {
      databaseUrl = url;
      try {
        await run();
      } finally {
        databaseUrl = undefined;
      }
    }
  );
}

export const publicRsRoutes: Record<string, string> = {
  "RS GET /": "public landing and discovery",
  "RS GET /.well-known/oauth-protected-resource": "public OAuth discovery",
  "RS GET /.well-known/oauth-protected-resource/mcp": "public OAuth discovery",
  "RS GET /__pdpp/fonts/InterVariable-Italic.d6f1f6a172d9e588.ttf": "public static font",
  "RS GET /__pdpp/fonts/InterVariable.4989b125924991b9.ttf": "public static font",
  "RS GET /__pdpp/hosted-ui.css": "public landing stylesheet",
  "RS POST /_ref/source-webhooks/:sourceId": "webhooks authenticate with a signature, not a bearer",
};

export const ISOLATION_PARTS = 4;

/** Whether the sweep sends requests for this route; the others are recorded with the reason they cannot be reached. */
function isDriven(key: string): boolean {
  return !key.startsWith("RS ") || driveWithOwnerBearer.has(key);
}

/** The routes of one part (1 to ISOLATION_PARTS). Driven routes are dealt in turn, because only they cost time. */
export function serverKeysOfPart(part: number): string[] {
  const dealt = [...serverKeys.filter(isDriven), ...serverKeys.filter((key) => !isDriven(key))];
  return dealt.filter((_, index) => index % ISOLATION_PARTS === part - 1).sort();
}

/** The reviewed lists themselves: every finding is kept, with evidence, once. */
export function assertReviewedFindings(): void {
  assert.deepEqual(Object.keys(expectedRed).sort(), ["both", "postgres", "sqlite"]);
  assert.deepEqual(Object.keys(expectedGreen).sort(), ["both", "postgres", "sqlite"]);
  assert.deepEqual(Object.keys(unprovenControls).sort(), ["both", "postgres", "sqlite"]);
  assert.ok(Object.values(allowedUnproven).every((reason) => reason.trim()), "every unproven control needs a reason");
  const findings = [...expectedRows, ...expectedGreenRows];
  assert.ok(findings.every(({ evidence, kind }) => evidence.trim() && (kind === "content" || kind === "existence")));
  assert.equal(findings.length, 79, "keep every reviewed finding for this backend");
  assert.equal(new Set(findings.map(({ key }) => key)).size, findings.length, "no duplicate findings");
  // Each part compares only its own routes, so a name that is no route would be compared by none.
  const reviewed = [...expected, ...expectedGreenRows.map(({ key }) => key), ...sweepUnproven];
  assert.deepEqual(reviewed.filter((key) => !serverKeys.includes(key)), [], "every reviewed finding names a server route");
}

export async function sweepServerRoutes(t: TestContext, part: number): Promise<void> {
  const keys = serverKeysOfPart(part);
  const inPart = (key: string) => keys.includes(key);
  const rows: IsolationRow[] = [];
  for (const key of keys) {
    // biome-ignore lint/performance/noAwaitInLoops: The backend and storage modules are process-wide; independent worlds must run sequentially.
    await t.test(key, async (routeTest) => {
      if (!isDriven(key)) {
        const reason = key === "RS POST /v1/owner/recovery-kit/export" || key === "RS POST /v1/owner/recovery-key/export"
          ? "recovery export accepts an active admin session with CSRF proof or an admin bearer; covered by the focused recovery test"
          : publicRsRoutes[key] ?? RS_REASON;
        rows.push({ family: routeFamily(key), key, reason, result: "not-reachable" });
      } else {
        let ownRecordCount: number | null | undefined;
        const beforeSecondPersonData = datasetControl(key, (count) => {
          ownRecordCount = count;
        });
        await freshWorld(
          async (world) => {
            if (key === "AS GET /_ref/explore/records") {
              routeTest.mock.timers.enable({ apis: ["Date"], now: Date.now() });
            }
            const row = await runIsolationRow(world, key, ownRecordCount);
            if (driveWithOwnerBearer.has(key)) {
              assert.equal(row.result, "green", `${key}: a person's owner bearer sees only that person's data`);
            }
            const exception = row.result === "unproven" && allowedUnproven[key];
            rows.push(exception ? { ...row, reason: `${row.reason}; ${exception}` } : row);
          },
          {
            ...(beforeSecondPersonData ? { beforeSecondPersonData } : {}),
            credentialCaptureTest: key.endsWith("/static-secret-credential"),
          }
        );
      }
    });
  }
  const counts: Record<string, { green: number; red: number; unproven: number; "not-reachable": number }> = {};
  for (const row of rows) {
    const count = counts[row.family] ?? { green: 0, "not-reachable": 0, red: 0, unproven: 0 };
    count[row.result] += 1;
    counts[row.family] = count;
  }
  const report = {
    backend,
    part,
    console: Object.keys(manifest.entries).filter((key) => key.startsWith("console ")).length,
    counts,
    jobs: Object.keys(manifest.entries).filter((key) => key.startsWith("job ")).length,
    rows,
  };
  console.log("PEOPLE_SERVER_ISOLATION", JSON.stringify(report));
  if (process.env.PEOPLE_ISOLATION_REPORT) {
    writeFileSync(`${process.env.PEOPLE_ISOLATION_REPORT}.${part}`, `${JSON.stringify(report, null, 2)}\n`);
  }
  assert.deepEqual(
    rows.map((row) => row.key).sort(),
    keys,
    "server routes without a row fail; fixture failures never become not-reachable"
  );
  const unproven = rows.filter((row) => row.result === "unproven").map((row) => row.key);
  const red = rows.filter((row) => row.result === "red").map((row) => row.key);
  assert.deepEqual(
    {
      red: redDrift(expected.filter(inPart), red),
      unproven: redDrift(sweepUnproven.filter(inPart), unproven),
    },
    { red: { newRed: [], noLongerRed: [] }, unproven: { newRed: [], noLongerRed: [] } },
    "unexpected or stale red findings and unproven controls must be reviewed"
  );
  for (const expectedRow of expectedGreenRows.filter(({ key }) => inPart(key))) {
    const observed = rows.find((row) => row.key === expectedRow.key);
    assert.equal(observed?.result, "green", `${expectedRow.key}: the ownership regression must stay green`);
  }
  for (const expectedRow of expectedRows.filter(({ key }) => inPart(key))) {
    const observed = rows.find((row) => row.key === expectedRow.key);
    assert.equal(observed?.result, "red", `${expectedRow.key}: expected-red row must remain proven RED`);
    assert.equal(observed?.leak, expectedRow.kind, `${expectedRow.key}: observed RED kind changed`);
  }
}
