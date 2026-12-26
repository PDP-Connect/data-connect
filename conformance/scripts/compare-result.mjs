// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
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
const regressions = new Set(["REGRESSED", "LOST", "NEW FAIL", "NEW ERROR", "DROPPED FAIL"]);
const compactFormat = "pdpp-regression-baseline/1";
const tracked = new Set(["pass", "fail", "error"]);
const informational = ["not-applicable", "warning", "uncovered", "inconclusive", "not-run", "attested-pass"];
const severity = ["not-applicable", "attested-pass", "warning", "uncovered", "inconclusive", "not-run"];
const lexical = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const stateOf = (row) => row.state !== "selected" ? row.state :
  row.verdict === "pass" && row.evidenceMode === "attested" ? "attested-pass" : row.verdict;

export function createBaseline(assessment) {
  if (!same(assessment?.suite?.revision, assessment?.suite?.revision) ||
      !same(assessment?.spec?.sha256, assessment?.spec?.sha256)) throw new Error("Missing suite revision or Core digest.");
  const records = [], byKind = new Map();
  for (const [key, row] of [...rows(assessment, "joined assessment")].sort(([a], [b]) => lexical(a, b))) {
    const { id, role = "" } = row.record;
    const verdict = stateOf(row);
    if (tracked.has(verdict)) records.push({ role, id, verdict });
    else {
      const group = JSON.stringify([role, verdict]);
      const ids = byKind.get(group) ?? [];
      ids.push(key.slice(key.indexOf("\0") + 1));
      byKind.set(group, ids);
    }
  }
  const other = [...byKind].sort(([a], [b]) => lexical(a, b)).map(([group, ids]) => {
    const [role, verdict] = JSON.parse(group);
    return { role, verdict, ids: ids.join(" ") };
  });
  return { format: compactFormat, suite: { revision: assessment.suite.revision },
    spec: { sha256: assessment.spec.sha256 }, records, other };
}

export function formatBaseline({ format, suite, spec, records, other }) {
  const block = (key, entries) => [`  "${key}": [`, entries.map((row) => "    " + JSON.stringify(row)).join(",\n"), "  ]"].filter(Boolean).join("\n");
  return ["{", `  "format": ${JSON.stringify(format)},`, `  "suite": ${JSON.stringify(suite)},`,
    `  "spec": ${JSON.stringify(spec)},`, block("records", records) + ",", block("other", other), "}", ""].join("\n");
}

function expandBaseline(base) {
  if (base.format !== compactFormat || !Array.isArray(base.records) || !Array.isArray(base.other)) {
    throw new Error("Invalid compact conformance baseline.");
  }
  const row = (role, id, verdict) => verdict === "attested-pass" ?
    { record: { role, id }, state: "selected", verdict: "pass", evidenceMode: "attested" } :
    ["uncovered", "not-applicable"].includes(verdict) ? { record: { role, id }, state: verdict } :
      { record: { role, id }, state: "selected", verdict, evidenceMode: "observed" };
  return rows({ records: [
    ...base.records.map(({ role, id, verdict }) => {
      if (!tracked.has(verdict)) throw new Error("Invalid compact baseline decision.");
      return row(role, id, verdict);
    }),
    ...base.other.flatMap(({ role, verdict, ids }) => {
      if (!informational.includes(verdict) || typeof ids !== "string" || !ids) throw new Error("Invalid compact baseline inventory.");
      return ids.split(" ").map((id) => row(role, id, verdict));
    }),
  ] }, "baseline");
}

export function compareResults(base, current) {
  // Another suite revision or Core text can ask for more. The table then shows what changed, and the comparison stays
  // red until a person has read it and recorded a new baseline with the pin change.
  for (const { suite, spec } of [base, current]) {
    if (!same(suite?.revision, suite?.revision) || !same(spec?.sha256, spec?.sha256)) throw new Error("Missing suite revision or Core digest.");
  }
  const moved = base.suite.revision !== current.suite.revision || base.spec.sha256 !== current.spec.sha256;
  const before = base.format === undefined ? rows(base, "baseline") : expandBaseline(base);
  const after = rows(current, "joined assessment");
  const findings = [];
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(key);
    const b = after.get(key);
    const { id, role = "" } = (a ?? b).record;
    let status;
    if (b?.state === "selected" && b.verdict === "error" && !(a?.state === "selected" && a.verdict === "error")) status = "NEW ERROR";
    else if (measuredPass(a) && failed(b)) status = "REGRESSED";
    else if (measuredPass(a) && !measuredPass(b)) status = "LOST";
    else if (!failed(a) && failed(b)) status = "NEW FAIL";
    else if (a && !b) status = failed(a) ? "DROPPED FAIL" : "DROPPED";
    else if (!measuredPass(a) && measuredPass(b)) status = "IMPROVED";
    else if (a && b) {
      const priorRank = severity.indexOf(stateOf(a));
      const currentRank = severity.indexOf(stateOf(b));
      if (priorRank >= 0 && currentRank > priorRank) status = "WORSE";
      else if (failed(a) && !failed(b)) status = "FAILURE NO LONGER MEASURED";
    }
    // A lost pass may come from the measurement itself, so the suite's own reason stands beside it.
    const reason = status === "LOST" && b?.reasons?.map(({ code, text }) => `${code}: ${text}`).join("; ");
    if (status) findings.push({ id, role, prior: description(a), now: description(b), status, ...(reason ? { reason } : {}) });
  }
  return { findings, moved, exit: moved || findings.some(({ status }) => regressions.has(status)) ? 1 : 0 };
}

const cell = (text) => text.replaceAll(/\s+/gu, " ").replaceAll("|", "\\|");

function render({ findings, moved }) {
  return [
    "\n### Regression comparison\n",
    ...(moved ? ["The suite or the Core text changed since the baseline. A rule below can be new or stricter, so a failure can be a true gap. Read the table, then record a new baseline in this pull request.\n"] : []),
    "| Record | Role | Baseline | New | Status |",
    "| --- | --- | --- | --- | --- |",
    ...findings.map(({ id, role, prior, now, status, reason }) =>
      `| ${id} | ${role || "-"} | ${prior} | ${now} | ${status}${reason ? ` (${cell(reason)})` : ""} |`),
    ...(findings.length ? [] : ["| — | — | — | — | No reportable changes |"]),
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
      record: { type: "string" }, out: { type: "string" },
    } });
    summary = values.summary;
    if (values.record || values.out) {
      if (!values.record || !values.out || values.base || values.new || summary) throw new Error("Expected --record FILE --out NEW_FILE.");
      writeFileSync(values.out, formatBaseline(createBaseline(readJson(values.record, "joined assessment"))), { flag: "wx" });
      return 0;
    }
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
