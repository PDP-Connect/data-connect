// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { STARTUP_PROFILE_PHASE, STARTUP_TEST_PROFILE_NAMES } from "../../server/startup-profile.ts";
import accountingReporter from "./node-reporter.ts";
import { lastStartedTestName, PROGRESS_EVENT_LINE, withoutProgressEvents } from "./receipt.ts";

async function collect(events: { data?: Record<string, unknown>; type: string }[]): Promise<string[]> {
  async function* source() {
    yield* events;
  }
  const lines: string[] = [];
  for await (const line of accountingReporter(source())) {
    lines.push(line);
  }
  return lines;
}

test("a running test is announced by name, and arbitrary test output stays hidden", async () => {
  const lines = await collect([
    { data: { name: "hangs" }, type: "test:dequeue" },
    { data: { message: "Authorization: Bearer SYNTHETIC-SECRET\n" }, type: "test:stderr" },
    { data: { message: "stdout text\n" }, type: "test:stdout" },
    { data: { message: "a diagnostic\n" }, type: "test:diagnostic" },
  ]);
  // The output only shows as one content-free progress event (at most one a second).
  assert.deepEqual(lines, [
    'PDPP_TEST_ACCOUNTING_EVENT {"type":"test:running","details":{"name":"hangs"}}\n',
    `${PROGRESS_EVENT_LINE}\n`,
  ]);
});

for (const type of ["test:stdout", "test:stderr", "test:diagnostic"]) {
  test(`${type} output is shown to the watchdog as a content-free progress event`, async () => {
    const lines = await collect([{ data: { message: "SYNTHETIC-PROGRESS-SECRET\n" }, type }]);
    assert.deepEqual(lines, [`${PROGRESS_EVENT_LINE}\n`]);
    assert.equal(PROGRESS_EVENT_LINE, 'PDPP_TEST_ACCOUNTING_EVENT {"type":"test:progress"}');
  });
}

test("startup profile lines pass through only with timing enabled and keep other output hidden", async () => {
  const bootLine = `PDPP_TEST_SERVER_BOOT ${JSON.stringify({
    file: "test/example.test.ts",
    ms: 12.5,
    bootstrapSkipped: false,
    runId: "0123456789abcdef",
  })}\n`;
  const dropLine = `PDPP_TEST_DB_DROP ${JSON.stringify({
    file: "test/example.test.ts",
    ms: 3,
    runId: "0123456789abcdef",
  })}\n`;
  const phaseLine = `PDPP_TEST_STARTUP_PHASES ${JSON.stringify({
    file: "test/example.test.ts",
    phases: Object.fromEntries(Object.values(STARTUP_PROFILE_PHASE).map((name, index) => [name, index + 1])),
    ports: { as: 1234, rs: 1235 },
    profile: STARTUP_TEST_PROFILE_NAMES[0],
    totalMs: 12.5,
  })}\n`;
  const routeLine = `PDPP_TEST_ROUTE_REGISTRATION ${JSON.stringify({
    app: "as",
    fastifyRouteMs: 1,
    registrationMs: 2,
    routeCount: 3,
    setupMs: 1,
  })}\n`;
  const unexpectedLine = `PDPP_TEST_STARTUP_PHASES ${JSON.stringify({ file: "test/example.test.ts", password: "private" })}\n`;
  const unexpectedBootLine = `PDPP_TEST_SERVER_BOOT ${JSON.stringify({
    file: "test/example.test.ts",
    password: "private",
    ms: 12.5,
    bootstrapSkipped: false,
    runId: "0123456789abcdef",
  })}\n`;
  const previousTiming = process.env.PDPP_TEST_TIMING;
  const previousPhases = process.env.PDPP_TEST_STARTUP_PHASES;
  try {
    delete process.env.PDPP_TEST_TIMING;
    delete process.env.PDPP_TEST_STARTUP_PHASES;
    const hidden = await collect([{ data: { message: phaseLine }, type: "test:stdout" }]);
    assert.equal(hidden.some((line) => line.includes("PDPP_TEST_STARTUP_PHASES")), false);
    assert.equal(
      (await collect([{ data: { message: bootLine }, type: "test:stdout" }])).includes(bootLine),
      false
    );

    process.env.PDPP_TEST_TIMING = "1";
    const lines = await collect([
      { data: { message: "private test output\n" }, type: "test:stdout" },
      { data: { message: bootLine }, type: "test:stdout" },
      { data: { message: dropLine }, type: "test:stdout" },
      { data: { message: phaseLine.slice(0, 24) }, type: "test:stdout" },
      {
        data: { message: phaseLine.slice(24) + routeLine + unexpectedLine + unexpectedBootLine },
        type: "test:stdout",
      },
    ]);
    assert.deepEqual(lines.filter((line) => line.startsWith("PDPP_TEST_STARTUP_PHASES ") || line.startsWith("PDPP_TEST_ROUTE_REGISTRATION ")), []);
    assert.equal(lines.includes(bootLine), true);
    assert.equal(lines.includes(dropLine), true);
    assert.equal(lines.some((line) => line.includes("private test output") || line.includes("\"password\"")), false);

    process.env.PDPP_TEST_STARTUP_PHASES = "1";
    const profiled = await collect([
      { data: { message: phaseLine }, type: "test:stdout" },
      { data: { message: routeLine }, type: "test:stdout" },
    ]);
    assert.deepEqual(
      profiled.filter((line) => line.startsWith("PDPP_TEST_STARTUP_PHASES ") || line.startsWith("PDPP_TEST_ROUTE_REGISTRATION ")),
      [phaseLine, routeLine]
    );
  } finally {
    if (previousTiming === undefined) delete process.env.PDPP_TEST_TIMING;
    else process.env.PDPP_TEST_TIMING = previousTiming;
    if (previousPhases === undefined) delete process.env.PDPP_TEST_STARTUP_PHASES;
    else process.env.PDPP_TEST_STARTUP_PHASES = previousPhases;
  }
});

test("child CPU and RSS receipts pass through only as validated timing output", async () => {
  const valid = `PDPP_TEST_CHILD_RUSAGE ${JSON.stringify({ file: "test/example.test.ts", userMs: 12.5, systemMs: 2, maxRssKb: 4096 })}\n`;
  const malformed = `PDPP_TEST_CHILD_RUSAGE ${JSON.stringify({ file: "test/example.test.ts", userMs: 12.5, systemMs: 2, maxRssKb: 4096, password: "private" })}\n`;
  const previousTiming = process.env.PDPP_TEST_TIMING;
  try {
    delete process.env.PDPP_TEST_TIMING;
    assert.equal((await collect([{ data: { message: valid }, type: "test:stdout" }])).includes(valid), false);
    process.env.PDPP_TEST_TIMING = "1";
    const lines = await collect([
      { data: { message: valid + malformed }, type: "test:stdout" },
    ]);
    assert.equal(lines.includes(valid), true);
    assert.equal(lines.some((line) => line.includes("PDPP_TEST_CHILD_RUSAGE") && line.includes("password")), false);
  } finally {
    if (previousTiming === undefined) delete process.env.PDPP_TEST_TIMING;
    else process.env.PDPP_TEST_TIMING = previousTiming;
  }
});

test("malformed startup timing identifiers, phases, profiles, and numbers are rejected", async () => {
  const validProfile = {
    file: "test/example.test.ts",
    phases: Object.fromEntries(Object.values(STARTUP_PROFILE_PHASE).map((name) => [name, 4.2])),
    ports: { as: 1234, rs: 1235 },
    profile: "memory-default",
    totalMs: 12.5,
  };
  const malformed = [
    `PDPP_TEST_SERVER_BOOT ${JSON.stringify({ file: "test/example.test.ts", ms: 1, bootstrapSkipped: false, runId: "abc123" })}\n`,
    `PDPP_TEST_SERVER_BOOT ${JSON.stringify({ file: "../private.test.ts", ms: 1, bootstrapSkipped: false, runId: "0123456789abcdef" })}\n`,
    `PDPP_TEST_SERVER_BOOT ${JSON.stringify({ file: "\\\\private\\secret.test.ts", ms: 1, bootstrapSkipped: false, runId: "0123456789abcdef" })}\n`,
    `PDPP_TEST_SERVER_BOOT ${JSON.stringify({ file: "test/\u0001file.test.ts", ms: 1, bootstrapSkipped: false, runId: "0123456789abcdef" })}\n`,
    `PDPP_TEST_SERVER_BOOT ${JSON.stringify({ file: "a".repeat(513), ms: 1, bootstrapSkipped: false, runId: "0123456789abcdef" })}\n`,
    `PDPP_TEST_SERVER_BOOT ${JSON.stringify({ file: "test/example.test.ts", ms: -1, bootstrapSkipped: false, runId: "0123456789abcdef" })}\n`,
    `PDPP_TEST_SERVER_BOOT ${JSON.stringify({ file: "test/example.test.ts", ms: 86_400_001, bootstrapSkipped: false, runId: "0123456789abcdef" })}\n`,
    `PDPP_TEST_SERVER_BOOT ${JSON.stringify({ file: "a".repeat(500), ms: 1, bootstrapSkipped: false, runId: "0123456789abcdef" }).slice(0, -1)}${" ".repeat(4096)}}\n`,
    `PDPP_TEST_STARTUP_PHASES ${JSON.stringify({ ...validProfile, phases: { arbitrary_secret_field: 1 } })}\n`,
    `PDPP_TEST_STARTUP_PHASES ${JSON.stringify({ ...validProfile, phases: { as_route_registration: "4.2" } })}\n`,
    `PDPP_TEST_STARTUP_PHASES ${JSON.stringify({ ...validProfile, profile: "unknown-profile" })}\n`,
    `PDPP_TEST_STARTUP_PHASES ${JSON.stringify({ ...validProfile, totalMs: -1 })}\n`,
    `PDPP_TEST_STARTUP_PHASES ${JSON.stringify({ ...validProfile, ports: { as: 0, rs: 1235 } })}\n`,
    `PDPP_TEST_STARTUP_PHASES ${JSON.stringify({ ...validProfile, ports: { as: -1, rs: 1235 } })}\n`,
    `PDPP_TEST_STARTUP_PHASES ${JSON.stringify({ ...validProfile, ports: { as: 65_536, rs: 1235 } })}\n`,
    `PDPP_TEST_STARTUP_PHASES ${JSON.stringify({ ...validProfile, phases: { as_route_registration: Number.NaN } })}\n`,
    `PDPP_TEST_ROUTE_REGISTRATION ${JSON.stringify({ app: "as", fastifyRouteMs: -1, registrationMs: 1, routeCount: 3, setupMs: 1 })}\n`,
    `PDPP_TEST_ROUTE_REGISTRATION ${JSON.stringify({ app: "as", fastifyRouteMs: 1, registrationMs: 1, routeCount: 100_001, setupMs: 1 })}\n`,
  ];
  const previousTiming = process.env.PDPP_TEST_TIMING;
  const previousPhases = process.env.PDPP_TEST_STARTUP_PHASES;
  try {
    process.env.PDPP_TEST_TIMING = "1";
    process.env.PDPP_TEST_STARTUP_PHASES = "1";
    const lines = await collect(malformed.map(message => ({ data: { message }, type: "test:stdout" })));
    assert.deepEqual(
      lines.filter(line => line.startsWith("PDPP_TEST_SERVER_BOOT ") || line.startsWith("PDPP_TEST_STARTUP_PHASES ") || line.startsWith("PDPP_TEST_ROUTE_REGISTRATION ")),
      []
    );
  } finally {
    if (previousTiming === undefined) delete process.env.PDPP_TEST_TIMING;
    else process.env.PDPP_TEST_TIMING = previousTiming;
    if (previousPhases === undefined) delete process.env.PDPP_TEST_STARTUP_PHASES;
    else process.env.PDPP_TEST_STARTUP_PHASES = previousPhases;
  }
});

test("a file that exits on its own prints no progress or running events", () => {
  const output = [
    'PDPP_TEST_ACCOUNTING_EVENT {"type":"test:running","details":{"name":"a"}}',
    PROGRESS_EVENT_LINE,
    'PDPP_TEST_ACCOUNTING_EVENT {"type":"test:pass","details":{"type":"test","name":"a"}}',
    "",
  ].join("\n");
  assert.equal(
    withoutProgressEvents(output),
    'PDPP_TEST_ACCOUNTING_EVENT {"type":"test:pass","details":{"type":"test","name":"a"}}\n'
  );
});

test("a forged running event is cut to 200 characters when read", () => {
  const forged = `PDPP_TEST_ACCOUNTING_EVENT {"type":"test:running","details":{"name":"${"f".repeat(5000)}"}}\n`;
  assert.equal(lastStartedTestName(forged)?.length, 200);
});

test("a started test name is cut to 200 characters", async () => {
  const [line] = await collect([{ data: { name: "n".repeat(500) }, type: "test:dequeue" }]);
  assert.equal(lastStartedTestName(line ?? "")?.length, 200);
});

test("the last started test is the last start event, read past passes and a cut-off line", () => {
  const output = [
    'PDPP_TEST_ACCOUNTING_EVENT {"type":"test:running","details":{"name":"a"}}',
    'PDPP_TEST_ACCOUNTING_EVENT {"type":"test:running","details":{"name":"b"}}',
    'PDPP_TEST_ACCOUNTING_EVENT {"type":"test:pass","details":{"type":"test","name":"b"}}',
    'PDPP_TEST_ACCOUNTING_EVENT {"type":"test:running","details":{"na',
  ].join("\n");
  assert.equal(lastStartedTestName(output), "b");
  assert.equal(lastStartedTestName("no events here\n"), undefined);
});
