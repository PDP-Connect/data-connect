// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";

const base = process.argv[2] || process.env.GITHUB_BASE_REF;
const fixture = process.argv[3] || "reference-implementation/test/fixtures/people/people-tests.json";
const gatedBases = new Set(["design/set1-on-integration-1126", "integration", "main"]);

if (!gatedBases.has(base)) {
  console.log("not a gated base");
} else {
  let contents;
  try {
    contents = readFileSync(fixture, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (contents !== undefined) {
    let ledger;
    try {
      ledger = JSON.parse(contents);
    } catch {
      console.error(`Malformed JSON in People test ledger: ${fixture}`);
      process.exit(1);
    }
    const gaps = Object.entries(ledger.tests).filter(([, test]) => test.status === "known_red");
    if (gaps.length) {
      console.error(`The People build cannot merge into ${base} while these known gaps are open:`);
      for (const [name, test] of gaps) console.error(`- ${name} (${test.slice}): ${test.reason}`);
      process.exit(1);
    }
  }
}
