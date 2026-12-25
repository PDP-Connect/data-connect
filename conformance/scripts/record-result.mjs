// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Write conformance/reports from one complete run and the signed statements for its build.
//
//   PDPP_SUITE_DIR=/path/to/pdpp/packages/conformance-suite node --import tsx conformance/scripts/record-result.mjs RUNDIR
//   (run it from PDPP_SUITE_DIR, whose loader reads the suite's TypeScript)
//
// RUNDIR holds the run's assessment.json and run.json, and the subject-pins.json of the measured commit. CI measures without signatures;
// this step adds them. The suite's own code decides what each signature counts for. One refused statement stops the step.

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const fail = (message) => {
  console.error(`Nothing was written: ${message}`);
  process.exit(1);
};
const [runDir] = process.argv.slice(2);
const suiteDir = process.env.PDPP_SUITE_DIR;
if (!runDir || !suiteDir) fail("give RUNDIR and set PDPP_SUITE_DIR");

const conformance = join(import.meta.dirname, "..");
const read = (...parts) => JSON.parse(readFileSync(join(...parts), "utf8"));
const signed = (name) => read(conformance, "statements", "signed", name);
const load = (file) => import(pathToFileURL(join(resolve(suiteDir), file)).href);

const assessment = read(runDir, "assessment.json");
const pins = read(runDir, "subject-pins.json");
const [statements, declarations, subject, trustRoot] = ["statements", "declarations", "subject", "trust-root"].map((name) => signed(`${name}.json`));
const run = read(runDir, "run.json");
if (!isDeepStrictEqual(signed("subject-pins.json"), pins)) fail("the statements were signed for another build or configuration");
if (run.partial || run.subject.pins.product !== pins.components.product.commit || run.suite.revision !== assessment.suite.revision) {
  fail("run.json does not describe a complete run of the signed build");
}

const publish = await load("src/report/publish.ts");
const { subjectSha256 } = await load("src/report/attestation.ts");
const { renderAssessmentMarkdown } = await load("src/report/assessment-markdown.ts");
const signer = await load("scripts/statement-signer-core.mjs");

const now = new Date();
const context = publish.buildAttestationContext({ now, subject, trustRoot });
// A joined report records no pin digest: it takes the signed one, as the suite's signing command does.
const screened = publish.screenAssessment(
  { ...assessment, subjectPinDigest: subjectSha256(context.subject) },
  publish.readStatements(statements),
  context,
);
const named = new Set(statements.flatMap(({ requirementIds }) => requirementIds));
const closed = new Set(screened.slots.map(({ requirementId }) => requirementId));
if (screened.refused.length > 0 || closed.size !== named.size) fail(`the suite accepts ${closed.size} of ${named.size} statements`);

const checked = signer.checkDeclarations({
  items: declarations,
  now,
  observedCaseIds: signer.observedDeclarationCaseIds(null, assessment),
  pins,
  subject,
  testRecords: await signer.loadTestRecords(load),
  trustRoot,
});
if (checked.refused.length > 0) fail(`the suite refuses ${checked.refused.length} declarations`);

const report = publish.publicAssessmentReport(screened);
const cell = (text) => {
  const line = text.replaceAll("|", "\\|").replaceAll(/\s+/gu, " ");
  return line.length > 240 ? `${line.slice(0, 240)}…` : line;
};
const plural = (count) => `${count} ${count === 1 ? "test" : "tests"}`;
const heldReason = new Map(
  readdirSync(join(conformance, "statements", "slots"))
    .map((name) => read(conformance, "statements", "slots", name))
    .filter(({ _slot }) => _slot.status === "held")
    .flatMap(({ _slot, requirementIds }) => requirementIds.map((id) => [id, _slot.reason])),
);
// A test ID can name its registry ("legacy:") and a result can name its rule ("@4.2-3"); the case is what they share.
const caseOf = (id) => id.replace(/^(legacy|family):/u, "").replace(/@[^@/]*$/u, "");
const declared = new Set(declarations.flatMap(({ testIds }) => testIds.map(caseOf)));
const open = report.records
  .filter(({ record, state, verdict }) => state === "selected" && ["not-run", "inconclusive", "error"].includes(verdict) && !closed.has(record.id))
  .map(({ caseIds, reasons, record }) => {
    const notOffered = caseIds.length > 0 && caseIds.every((id) => declared.has(caseOf(id)));
    const why = heldReason.get(record.id) ?? (notOffered ? "DataConnect does not offer this feature (see above)." : reasons.map(({ text }) => text).join(" "));
    return `| ${record.id} | ${record.coreLine} | ${cell(why)} |`;
  });
// The suite's full text is too long for GitHub to show. Its summary opens this page; assessment.json holds every result.
const [summary] = renderAssessmentMarkdown(screened, { public: true }).split("\n## What keeps the rest unmeasured\n");
const markdown = [
  "# DataConnect measured against PDPP Core",
  summary.slice(summary.indexOf("\n")).trim(),
  "## Build",
  `DataConnect ${pins.components.product.commit}, measured with the PDPP conformance suite at ${assessment.suite.revision}. [assessment.json](assessment.json) holds the result and the evidence for every rule.`,
  "Known differences from the standard: [conformance/v3/README.md](../v3/README.md#known-differences-from-the-standard).",
  "## Attested, not measured",
  `No test can observe these ${closed.size} rules. ${[...new Set(statements.map(({ signer: name }) => name))].join(", ")}, answers for them until ${statements[0].expiresAt.slice(0, 10)}. AI models wrote the statements and compared them with the code; no person checked the code. The texts are in [statements/signed/statements.json](../statements/signed/statements.json).`,
  [...closed].sort().join(", "),
  "## Not offered",
  "DataConnect does not have these optional features, so the tests for them do not apply. The same signer declares this. The counts above still list these rules as not run.",
  declarations.map(({ feature, testIds }) => `- ${feature} (${plural(testIds.length)})`).join("\n"),
  `## Open: ${open.length} rules neither measured nor attested`,
  "These rules have no answer. That is not a pass and not a found failure: the test setup cannot show them yet, the statement did not hold in every case, or DataConnect does not offer the feature.",
  ["| Rule | Core line | Why |", "| --- | ---: | --- |", ...open.sort()].join("\n"),
].join("\n\n");
mkdirSync(join(conformance, "reports"), { recursive: true });
writeFileSync(join(conformance, "reports", "assessment.json"), `${JSON.stringify(report)}\n`);
writeFileSync(join(conformance, "reports", "assessment.md"), `${markdown}\n`);
console.log(`${closed.size} rules attested, ${declarations.length} features not offered, ${Object.keys(checked.closed).length} tests not applicable.`);
