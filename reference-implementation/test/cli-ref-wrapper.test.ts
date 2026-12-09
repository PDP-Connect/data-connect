// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { legacyAliasHint, main, __test as wrapperInternals } from "../cli/index.ts";

const execFile = promisify(execFileCallback);

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "cli/index.ts");
const PACKAGE_ROOT = join(__dirname, "..");

// A workspace link reaches the CLI through a symlinked package directory
// (node_modules/<name> -> the package). pnpm links this package nowhere, so the
// test makes the same link in a scratch directory.
function linkPackageEntrypoint(): { entrypoint: string; cleanup: () => void } {
  const scratch = mkdtempSync(join(tmpdir(), "pdpp-cli-package-link-"));
  mkdirSync(join(scratch, "node_modules"));
  symlinkSync(PACKAGE_ROOT, join(scratch, "node_modules", "pdpp-reference-implementation"), "dir");
  return {
    entrypoint: join(scratch, "node_modules", "pdpp-reference-implementation", "cli/index.ts"),
    cleanup: () => rmSync(scratch, { force: true, recursive: true }),
  };
}

// ---- unit: legacy alias map -------------------------------------------------

test("legacyAliasHint maps each legacy operator alias to its canonical ref command", () => {
  assert.equal(legacyAliasHint("run", "timeline"), "pdpp ref run timeline");
  assert.equal(legacyAliasHint("grant", "timeline"), "pdpp ref grant timeline");
  assert.equal(legacyAliasHint("trace", "show"), "pdpp ref trace show");
  assert.equal(legacyAliasHint("run", "unrelated"), null);
  assert.equal(legacyAliasHint("connect", undefined), null);
});

test("wrapper delegates public CLI namespaces (including ref) to @pdpp/cli", () => {
  const delegated = wrapperInternals.PUBLIC_DELEGATED_COMMANDS;
  assert.ok(delegated.has("ref"), "ref must be delegated to @pdpp/cli");
  assert.ok(delegated.has("package-info"));
  assert.ok(delegated.has("connect"));
  assert.ok(delegated.has("token"));
});

// ---- integration: spawn the wrapper for help-only smoke ---------------------

test("pdpp --help mentions delegation to @pdpp/cli and ref namespace", async () => {
  const { stdout, stderr } = await execFile(process.execPath, [CLI_PATH, "--help"]);
  assert.equal(stderr, "");
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.match(stdout, /Public commands delegated/);
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.match(stdout, /@pdpp\/cli/);
  // The wrapper's own legacy aliases stay documented for now, but the canonical
  // surface is owned by @pdpp/cli.
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.match(stdout, /pdpp run timeline/);
});

test("pdpp ref --help is served by the @pdpp/cli delegate and advertises login", async () => {
  const { stdout } = await execFile(process.execPath, [CLI_PATH, "ref", "--help"]);
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.match(stdout, /ref login/);
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.match(stdout, /ref run timeline/);
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.match(stdout, /ref grant timeline/);
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.match(stdout, /ref trace show/);
});

test("workspace package entrypoint runs through the real CLI guard", async () => {
  const link = linkPackageEntrypoint();
  try {
    const { stdout, stderr } = await execFile(process.execPath, [link.entrypoint, "ref", "--help"]);
    assert.equal(stderr, "");
    // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
    assert.match(stdout, /ref login/);
    // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
    assert.match(stdout, /ref run timeline/);
  } finally {
    link.cleanup();
  }
});

test('pdpp run timeline (legacy alias) emits a deprecation hint pointing at "pdpp ref run timeline"', async () => {
  // Missing --as-url ensures the command exits non-zero quickly without
  // requiring a live reference server.
  const result = await execFile(process.execPath, [CLI_PATH, "run", "timeline", "run-abc"]).catch((e) => e);

  const stderr = result.stderr || "";
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.match(stderr, /deprecated/);
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.match(stderr, /pdpp ref run timeline/);
});

test("pdpp grant timeline (legacy alias) emits a deprecation hint", async () => {
  const result = await execFile(process.execPath, [CLI_PATH, "grant", "timeline", "grant-x"]).catch((e) => e);

  const stderr = result.stderr || "";
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.match(stderr, /deprecated/);
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.match(stderr, /pdpp ref grant timeline/);
});

test("pdpp trace show (legacy alias) emits a deprecation hint", async () => {
  const result = await execFile(process.execPath, [CLI_PATH, "trace", "show", "trace-y"]).catch((e) => e);

  const stderr = result.stderr || "";
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.match(stderr, /deprecated/);
  // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
  assert.match(stderr, /pdpp ref trace show/);
});

/** This fixture runs the legacy CLI entry point with no real output, network, sleeps or cache files. */
function captureIntegrityOutput(t: TestContext) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  // The CLI writes strings; the test runner's own binary frames pass through.
  function capture(stream: NodeJS.WriteStream, into: string[]) {
    const write = stream.write.bind(stream) as (chunk: Uint8Array) => boolean;
    return (chunk: string | Uint8Array) => {
      if (typeof chunk !== "string") return write(chunk);
      into.push(chunk);
      return true;
    };
  }
  t.mock.method(process.stdout, "write", capture(process.stdout, stdout));
  t.mock.method(process.stderr, "write", capture(process.stderr, stderr));
  return { stderr, stdout };
}

const RECEIPT_ORIGIN = "https://reference.invalid";
const RECORD_ARGS = ["--rs-url", RECEIPT_ORIGIN, "--token", "inert"] as const;
const badPage = { object: "list", has_more: false };
const terminalPage = { object: "list", data: [{ data: { value: "last" } }], has_more: false };

test("CLI integrity: an export with a malformed later page emits no partial result", async (t) => {
  const { stderr, stdout } = captureIntegrityOutput(t);
  const responses = [
    { object: "list", data: [{ data: { value: "first" } }], has_more: true, next_cursor: "page-two" },
    badPage,
  ];
  const request = t.mock.method(globalThis, "fetch", async () => Response.json(responses.shift()));
  assert.equal(await main(["owner", "export", "samples", ...RECORD_ARGS]), 1);
  assert.equal(request.mock.callCount(), 2);
  assert.equal(stdout.join(""), "");
  assert.equal(stderr.join(""), "Invalid list response\n");
});

test("CLI integrity: export stops at a repeated continuation before fetching it again", async (t) => {
  const { stdout } = captureIntegrityOutput(t);
  const responses = [
    { ...terminalPage, has_more: true, next_cursor: "second" },
    { ...terminalPage, has_more: true, next_cursor: "first" },
    terminalPage,
  ];
  const request = t.mock.method(globalThis, "fetch", async () => Response.json(responses.shift()));
  assert.equal(await main(["owner", "export", "samples", "--cursor", "first", ...RECORD_ARGS]), 1);
  assert.equal(request.mock.callCount(), 2);
  assert.equal(stdout.join(""), "");
});

test("CLI integrity: malformed or stalled single-page queries do not write a success", async (t) => {
  const { stdout } = captureIntegrityOutput(t);
  const responses = [
    { ...terminalPage, has_more: true },
    { ...terminalPage, has_more: true, next_cursor: "current" },
    { ...terminalPage, next_cursor: 1 },
  ];
  t.mock.method(globalThis, "fetch", async () => Response.json(responses.shift()));
  const exits = [
    await main(["owner", "query", "samples", ...RECORD_ARGS]),
    await main(["query", "records", "samples", "--cursor", "current", ...RECORD_ARGS]),
    await main(["owner", "records", "samples", ...RECORD_ARGS]),
  ];
  assert.deepEqual(exits, [1, 1, 1]);
  assert.equal(stdout.join(""), "");
});

test("CLI integrity: valid results keep ordering, deliberate export limit and query metadata", async (t) => {
  const { stdout } = captureIntegrityOutput(t);
  const first = { ...terminalPage, data: [{ data: { value: "first" } }], has_more: true, next_cursor: "second" };
  const responses = [first, terminalPage, first, terminalPage];
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json(responses.shift(), { headers: { "Request-Id": "fixture-request" } })
  );

  assert.equal(await main(["owner", "export", "samples", ...RECORD_ARGS]), 0);
  assert.equal(stdout.join(""), '{"data":{"value":"first"}}\n{"data":{"value":"last"}}\n');
  stdout.length = 0;
  assert.equal(await main(["owner", "export", "samples", "--limit", "1", ...RECORD_ARGS]), 0);
  assert.equal(request.mock.callCount(), 3);
  assert.equal(stdout.join(""), '{"data":{"value":"first"}}\n');
  stdout.length = 0;
  assert.equal(await main(["query", "records", "samples", ...RECORD_ARGS]), 0);
  assert.deepEqual(JSON.parse(stdout.join("")), { ...terminalPage, request_id: "fixture-request" });
});

test("CLI integrity: device login never sleeps or polls past the caller's deadline", async (t) => {
  const { stderr } = captureIntegrityOutput(t);
  let now = 100;
  const sleeps: number[] = [];
  t.mock.method(Date, "now", () => now);
  // Advance only this fake clock and resolve on a microtask, never wait on real time.
  t.mock.method(globalThis, "setTimeout", (complete: () => void, delay = 0) => {
    sleeps.push(delay);
    now += delay;
    queueMicrotask(complete);
  });
  const request = t.mock.method(globalThis, "fetch", async (input: string) => {
    if (input.endsWith("/oauth/device_authorization")) {
      return Response.json({ device_code: "fixture-code", interval: 1, user_code: "FIXTURE" });
    }
    assert.equal(input, `${RECEIPT_ORIGIN}/oauth/token`);
    return Response.json({ error: "slow_down" }, { status: 400 });
  });
  assert.equal(await main(["auth", "login", "--as-url", RECEIPT_ORIGIN, "--timeout-seconds", "2"]), 1);
  assert.equal(now, 2100);
  assert.deepEqual(sleeps, [1000, 1000]);
  assert.equal(request.mock.callCount(), 2);
  assert.ok(stderr.join("").endsWith("Timed out waiting for owner approval\n"));
});
