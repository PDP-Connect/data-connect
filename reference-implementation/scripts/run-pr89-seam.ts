// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertTestDatabaseMarker } from "../server/postgres-test-database-guard.ts";
import { dedicatedPostgresTestUrl } from "../test/helpers/dedicated-postgres-test-url.ts";

import {
  ARTIFACT_ROOT,
  EVIDENCE_ROOT,
  fileSetDigest,
  generateReceipt,
  parseCaseOutput,
  RECEIPT_PATH,
  REPOSITORY_ROOT,
  verifyReceipt,
} from "./check-pr89-seam-receipt.ts";
import {
  CASE_DEFINITIONS,
  CASE_EVIDENCE_SCHEMA,
  CASE_EXECUTION_ORDER,
  CASE_IDS,
  CASE_OUTPUT_SCHEMA,
  type CaseEvidence,
  type CaseId,
  type CaseOutput,
  canonicalJson,
  caseCommand,
  digest,
  exactSortedValues,
  type Json,
} from "./pr89-seam-evidence-contract.ts";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const CASE_OUTPUT_ROOT = resolve(ARTIFACT_ROOT, "case-outputs");
const EVENT_PREFIX = "PDPP_TEST_ACCOUNTING_EVENT ";
const MAX_FAILURE_OUTPUT_LENGTH = 8000;

interface ReporterEvent {
  details?: {
    name?: string;
    skip?: boolean | string;
    type?: string;
  };
  type?: string;
}

interface ChildResult {
  exitCode: number;
  output: string;
  signal: NodeJS.Signals | null;
}

function fail(message: string): never {
  throw new Error(`PR89 seam: ${message}`);
}

function parseBackend(argv: string[]): "postgresql" {
  // Exactly these two arguments: a stray "--" from a package manager's argument
  // forwarding is a wrong invocation, not something to skip.
  if (argv.length !== 2 || argv[0] !== "--backend" || argv[1] !== "postgresql") {
    fail("use exactly --backend postgresql");
  }
  return "postgresql";
}

async function requirePostgresUrl(value: string | undefined): Promise<string> {
  const url = dedicatedPostgresTestUrl(value);
  if (!url) fail("PDPP_TEST_POSTGRES_URL is required");
  await assertTestDatabaseMarker(url);
  return url;
}

function runChild(caseId: CaseId, postgresUrl: string, caseOutputPath: string, dataDir: string): Promise<ChildResult> {
  const definition = CASE_DEFINITIONS[caseId];
  // Boot-time schedule auto-enrollment stays OFF for seam cases, for the same
  // reason it is off under the main test runner: a case that seeds a connection
  // and calls `startServer` gets a live schedule it never asked for, and the
  // scheduler's interval timer holds the event loop open after the case has
  // finished every assertion. `pr89-case-2` closes both servers in a `finally`
  // but never stops the scheduler, so the child process hangs and the job is
  // cancelled at its timeout with the cases already green.
  //
  // This seam runs through `run-command.ts`, NOT `scripts/run-tests.ts`, so it
  // does not inherit that runner's default and has to set the same opt-out here.
  const env: NodeJS.ProcessEnv = {
    PDPP_SKIP_AUTO_SCHEDULE_ENROLLMENT: "1",
    ...process.env,
    // The cases share one database, and a database remembers the server identity it was first started
    // with. One data folder for all cases keeps the identity file that goes with it.
    PDPP_DATA_DIR: dataDir,
    PDPP_TEST_POSTGRES_URL: postgresUrl,
  };
  if (definition.outputRequired) {
    env.PDPP_PR89_CASE_OUTPUT_PATH = caseOutputPath;
  } else {
    env.PDPP_PR89_CASE_OUTPUT_PATH = undefined;
  }
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, caseCommand(caseId).slice(1), {
      cwd: REPOSITORY_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      resolveResult({ exitCode: code ?? 1, output, signal });
    });
  });
}

function terminalEvents(caseId: CaseId, result: ChildResult): Array<{ name: string; status: "pass" }> {
  const events: ReporterEvent[] = result.output
    .split("\n")
    .filter((line) => line.startsWith(EVENT_PREFIX))
    .map((line) => {
      try {
        return JSON.parse(line.slice(EVENT_PREFIX.length)) as ReporterEvent;
      } catch {
        return fail(`${caseId} reporter emitted malformed structured JSON`);
      }
    });
  if (result.exitCode !== 0 || result.signal) {
    const tail = result.output.slice(-MAX_FAILURE_OUTPUT_LENGTH);
    fail(`${caseId} execution failed with exit ${result.exitCode}, signal ${result.signal ?? "none"}\n${tail}`);
  }
  const tests = events.filter((event) => event.details?.type === "test");
  if (tests.length === 0) {
    fail(`${caseId} emitted no structured test events`);
  }
  for (const event of tests) {
    if (event.type !== "test:pass" || event.details?.skip !== undefined) {
      fail(`${caseId} has a failed or skipped test: ${event.details?.name ?? "unnamed"}`);
    }
  }
  const names = tests.map((event) => event.details?.name).filter((name): name is string => Boolean(name));
  if (names.length !== tests.length || new Set(names).size !== names.length) {
    fail(`${caseId} test names must be present and unique`);
  }
  for (const requiredName of CASE_DEFINITIONS[caseId].requiredTestNames) {
    if (!names.includes(requiredName)) {
      fail(`${caseId} did not execute required test: ${requiredName}`);
    }
  }
  return exactSortedValues(names).map((name) => ({ name, status: "pass" }));
}

async function readCaseOutput(caseId: CaseId, path: string): Promise<CaseOutput> {
  const definition = CASE_DEFINITIONS[caseId];
  if (!definition.outputRequired) {
    return {
      case_id: caseId,
      observations: exactSortedValues(definition.observations),
      oracle_code: definition.oracleCode,
      response_envelopes: [],
      schema: CASE_OUTPUT_SCHEMA,
    };
  }
  if (!existsSync(path)) {
    fail(`${caseId} did not write PDPP_PR89_CASE_OUTPUT_PATH`);
  }
  const raw = (await readFile(path, "utf8")).trim();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return fail(`${caseId} output is not valid JSON`);
  }
  const parsed = parseCaseOutput(value, caseId, definition);
  if (raw !== canonicalJson(parsed as unknown as Json)) {
    fail(`${caseId} output must use canonical lexicographic JSON key ordering`);
  }
  return parsed;
}

async function executeCase(caseId: CaseId, postgresUrl: string, dataDir: string): Promise<void> {
  const definition = CASE_DEFINITIONS[caseId];
  const caseOutputPath = resolve(CASE_OUTPUT_ROOT, `${caseId}.json`);
  await rm(caseOutputPath, { force: true });
  const result = await runChild(caseId, postgresUrl, caseOutputPath, dataDir);
  const events = terminalEvents(caseId, result);
  const output = await readCaseOutput(caseId, caseOutputPath);
  const evidence: CaseEvidence = {
    backend: "postgresql",
    case_id: caseId,
    case_output: output,
    case_output_digest: digest(canonicalJson(output as unknown as Json)),
    command: caseCommand(caseId),
    fixtures_digest: await fileSetDigest(REPOSITORY_ROOT, definition.fixturePaths),
    implementation_inputs_digest: await fileSetDigest(REPOSITORY_ROOT, definition.implementationInputPaths),
    oracle_code: definition.oracleCode,
    schema: CASE_EVIDENCE_SCHEMA,
    status: "pass",
    terminal_events: events,
    terminal_events_digest: digest(canonicalJson(events)),
    test_file_digest: await fileSetDigest(REPOSITORY_ROOT, [definition.testFile]),
  };
  await mkdir(EVIDENCE_ROOT, { recursive: true });
  await writeFile(resolve(EVIDENCE_ROOT, `${caseId}.json`), `${canonicalJson(evidence as unknown as Json)}\n`, "utf8");
  process.stdout.write(`${caseId}: ${events.length} structured tests passed\n`);
}

function missingInputs(caseId: CaseId): string[] {
  const definition = CASE_DEFINITIONS[caseId];
  return [definition.testFile, ...definition.fixturePaths, ...definition.implementationInputPaths].filter(
    (path) => !existsSync(resolve(REPOSITORY_ROOT, path))
  );
}

export async function runSeam(argv = process.argv.slice(2)): Promise<void> {
  parseBackend(argv);
  const postgresUrl = await requirePostgresUrl(process.env.PDPP_TEST_POSTGRES_URL);
  await rm(EVIDENCE_ROOT, { force: true, recursive: true });
  await rm(CASE_OUTPUT_ROOT, { force: true, recursive: true });
  await rm(RECEIPT_PATH, { force: true });
  await mkdir(CASE_OUTPUT_ROOT, { recursive: true });
  const missing = new Map<CaseId, string[]>();
  const dataDir = await mkdtemp(join(tmpdir(), "pdpp-pr89-seam-data-"));
  try {
    for (const caseId of CASE_EXECUTION_ORDER) {
      const absent = missingInputs(caseId);
      if (absent.length > 0) {
        missing.set(caseId, absent);
        continue;
      }
      // biome-ignore lint/performance/noAwaitInLoops: Cases share one PostgreSQL database and must not overlap.
      await executeCase(caseId, postgresUrl, dataDir);
    }
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
  if (missing.size > 0) {
    const details = [...missing.entries()].map(([caseId, paths]) => `${caseId}: ${paths.join(", ")}`).join("\n");
    fail(`receipt generation requires all ${CASE_IDS.length} executed cases; missing inputs:\n${details}`);
  }
  await generateReceipt();
  await verifyReceipt();
  process.stdout.write(`PR89 seam receipt written to ${RECEIPT_PATH}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  await runSeam();
}
