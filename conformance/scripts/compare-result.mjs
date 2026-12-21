// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const recordPart = /^[A-Za-z0-9][A-Za-z0-9._:~-]*$/u;
const verdicts = new Set(["pass", "fail", "warning", "error", "inconclusive", "not-run"]);
const measuredPass = (row) => row?.state === "selected" && row.verdict === "pass" && row.evidenceMode !== "attested";
const failed = (row) => row?.state === "selected" && row.verdict === "fail";

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (label === "baseline" && error.code === "ENOENT") {
      throw new Error("Missing committed conformance baseline. Record a new baseline from a trusted complete run.");
    }
    throw new Error(label + ": unreadable or invalid assessment JSON");
  }
}

function rows(value, label) {
  if (!Array.isArray(value?.records) || value.records.length === 0) throw new Error(`${label}: no assessment records`);
  const map = new Map();
  for (const row of value.records) {
    const { id, role = "" } = row?.record ?? {};
    if (
      typeof id !== "string" || !recordPart.test(id) || typeof role !== "string" || (role && !recordPart.test(role)) ||
      !["selected", "not-applicable", "uncovered"].includes(row?.state) ||
      (row.state === "selected" && (!verdicts.has(row.verdict) || !["observed", "judged:maker", "judged:programme", "attested"].includes(row.evidenceMode)))
    ) {
      throw new Error(`${label}: invalid assessment row`);
    }
    const key = `${role}\0${id}`;
    if (map.has(key)) throw new Error(`${label}: duplicate record ` + id);
    map.set(key, row);
  }
  return map;
}


const same = (a, b) => typeof a === "string" && a.length > 0 && a === b;
const description = (row) => !row ? "missing" : row.state !== "selected" ? row.state :
  row.evidenceMode === "attested" ? row.verdict + " (attested)" : row.verdict;
const regressions = new Set(["REGRESSED", "LOST", "NEW FAIL"]);

export function compareResults(base, current) {
  // A suite or Core text change can change the test catalogue; compare only like for like.
  if (!same(base?.suite?.revision, current?.suite?.revision) || !same(base?.spec?.sha256, current?.spec?.sha256)) {
    throw new Error("Suite revision or Core text differs. Record a new baseline with the pin change.");
  }
  const before = rows(base, "baseline");
  const after = rows(current, "joined assessment");
  const findings = [];
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(key);
    const b = after.get(key);
    const { id, role = "" } = (a ?? b).record;
    let status;
    if (measuredPass(a) && failed(b)) status = "REGRESSED";
    else if (measuredPass(a) && !measuredPass(b)) status = "LOST";
    else if (!failed(a) && failed(b)) status = "NEW FAIL";
    else if (!measuredPass(a) && measuredPass(b)) status = "IMPROVED";
    if (status) findings.push({ id, role, prior: description(a), now: description(b), status });
  }
  return { findings, exit: findings.some(({ status }) => regressions.has(status)) ? 1 : 0 };
}

function render({ findings }) {
  return [
    "\n### Regression comparison\n",
    "| Record | Role | Baseline | New | Status |",
    "| --- | --- | --- | --- | --- |",
    ...findings.map(({ id, role, prior, now, status }) => `| ${id} | ${role || "-"} | ${prior} | ${now} | ${status} |`),
    ...(findings.length ? [] : ["| — | — | — | — | No lost passes, new failures, or new measured passes |"]),
    "",
  ].join("\n");
}

function report(text, summary) {
  if (summary) appendFileSync(summary, text);
  else process.stdout.write(text);
}

export function main(args) {
  let summary;
  try {
    const { values } = parseArgs({ args, options: {
      base: { type: "string" }, new: { type: "string" }, summary: { type: "string" },
    } });
    summary = values.summary;
    if (!values.base || !values.new) throw new Error("Expected --base FILE --new FILE [--summary FILE].");
    const result = compareResults(readJson(values.base, "baseline"), readJson(values.new, "joined assessment"));
    report(render(result), summary);
    return result.exit;
  } catch (error) {
    const message = error instanceof TypeError ? "Invalid arguments or assessment." : error.message;
    // Emit only controlled diagnostics; never dump either assessment or test output.
    console.error(message);
    if (summary) {
      try { report("\n### Regression comparison refused\n\n" + message + "\n", summary); }
      catch { console.error("Could not write the conformance summary."); }
    }
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
