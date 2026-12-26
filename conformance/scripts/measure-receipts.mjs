// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const put = (path, value) => writeFileSync(path, JSON.stringify(value) + "\n");
const planIds = (file) => readFileSync(file, "utf8").trim().split(/\r?\n/u);
const same = (a, b) => Array.isArray(a) && a.length === b.length &&
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const complete = (run, suite, product) => run.format === "pdpp-run/1" &&
  run.executor === "suite" && run.status === "complete" && run.cleanup?.ok === true &&
  [0, 1, 2].includes(run.exit) && run.suite?.revision === suite &&
  run.subject?.pins?.product === product;

export function stageSlice(source, out, planFile, suite, product) {
  const run = read(join(source, "run.json"));
  const records = read(join(source, "records.json"));
  const assessment = read(join(source, "executor", "assessment.json"));
  const planned = planIds(planFile);
  if (!planned[0] || new Set(planned).size !== planned.length ||
      !complete(run, suite, product) || run.built?.reported?.product !== product ||
      run.partial !== true || !same(run.select, planned) ||
      records.format !== "pdpp-run-records/1" || assessment.suite?.revision !== suite) {
    throw new Error("Slice lacks a complete receipt for its exact plan, pins and cleanup");
  }
  mkdirSync(join(out, "executor"), { recursive: true });
  // Do not stage raw run steps, private logs, context, response transcripts, or evidence packs.
  const { format, executor, status, suite: measured, subject, digests, select, partial, started, finished, exit, counts, coverage } = run;
  put(join(out, "run.json"), { format, executor, status, suite: measured, subject, digests, select, partial, started, finished, exit, counts, coverage, cleanup: { ok: true } });
  put(join(out, "records.json"), records);
  put(join(out, "executor", "assessment.json"), assessment);
}

// The suite reports these as rules that were not run, although the part itself could not be set up: no test client had
// its public document address, the port for the client's callback was taken, or its set-up for authorization was
// missing. Other `control:` reasons are normal.
const setupReasons = new Set(["control:clients.client", "control:client-callback", "control:families.authorization"]);

// P4-7 stops the server between keeping a request and finishing it. When no stop falls into those few milliseconds, the
// rule was not measured by chance, and the suite asks for a statement instead of a result.
const missedMoment = ({ code, text = "" }) => code === "input:statement-list" && text.includes("no kill landed between");

/**
 * Why this part has to be measured again, one line per cause: its own set-up failed, or a stop missed its moment.
 * Empty when it need not, or when the run left no assessment. Also empty when a rule failed: a second run could pass by
 * chance and hide that failure, so this first receipt stands, and what its set-up left unmeasured shows as lost.
 */
export function setupFailures(source) {
  const file = join(source, "executor", "assessment.json");
  if (!existsSync(file)) return [];
  const { records } = read(file);
  if (records.some((row) => row.state === "selected" && row.verdict === "fail")) return [];
  const reasons = records.flatMap((row) => row.reasons ?? [])
    .filter((reason) => setupReasons.has(reason.code) || missedMoment(reason));
  return [...new Set(reasons.map(({ code, text }) => `${code}: ${text}`.replaceAll(/\s+/gu, " ")))];
}

export function checkedParts(plan, parts, suite, product) {
  const indices = read(join(plan, "slices.json"));
  if (!Array.isArray(indices) || !indices.length || indices.length > 8 ||
      !indices.every((value, i) => value === i)) throw new Error("Invalid slice plan");
  const names = indices.map((n) => "dc-conformance-part-" + n);
  if (!same(readdirSync(parts), names)) throw new Error("Missing or extra slice artifact");
  const all = new Set();
  return names.map((name, i) => {
    const dir = join(parts, name);
    const run = read(join(dir, "run.json"));
    const planned = planIds(join(plan, "slice-" + i + ".txt"));
    if (!planned[0] || planned.some((id) => all.has(id) || !all.add(id)) ||
        !complete(run, suite, product) || run.partial !== true || !same(run.select, planned) ||
        read(join(dir, "records.json")).format !== "pdpp-run-records/1" ||
        read(join(dir, "executor", "assessment.json")).suite?.revision !== suite) {
      throw new Error("Incorrect planned selection, pins, or slice receipt");
    }
    return dir;
  });
}

export function stageJoined(source, out, suite, product) {
  const run = read(join(source, "run.json"));
  const assessment = read(join(source, "assessment.json"));
  if (!complete(run, suite, product) || run.partial !== false || assessment.suite?.revision !== suite) {
    throw new Error("The joined assessment is not complete for the measured pins");
  }
  const markdown = readFileSync(join(source, "assessment.md"), "utf8");
  if (!markdown.trim()) throw new Error("The joined public Markdown assessment is empty");
  mkdirSync(out, { recursive: true });
  put(join(out, "assessment.json"), assessment);
  // The assessment names no commit, so what adds signatures to it reads the build here.
  put(join(out, "run.json"), { format: run.format, status: run.status, partial: run.partial, suite: run.suite, subject: run.subject });
  writeFileSync(join(out, "assessment.md"), markdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [mode, ...args] = process.argv.slice(2);
    if (mode === "slice") stageSlice(...args);
    else if (mode === "setup") process.stdout.write(setupFailures(...args).map((line) => line + "\n").join(""));
    else if (mode === "parts") process.stdout.write(checkedParts(...args).join("\n") + "\n");
    else if (mode === "joined") stageJoined(...args);
    else throw new Error("Unknown receipt operation");
  } catch {
    // File contents and product diagnostics never go to the Actions log.
    console.error("DataConnect conformance receipt did not meet the measurement contract");
    process.exitCode = 1;
  }
}
