// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import before from "./decision-before.json" with { type: "json" };
import { buildConsentDemoModel } from "./consent-screen-demo.ts";
const source = readFileSync(new URL("./consent-picker.tsx", import.meta.url), "utf8");
const chosenSources = source.slice(source.indexOf("  const chosenSources ="), source.indexOf("\n  const query ="));
const after = source.slice(source.indexOf("  function buildDecision()"), source.indexOf("\n  async function submit"));
function run(
  body: string,
  model: ReturnType<typeof buildConsentDemoModel>,
  selection: Record<string, Record<string, boolean>>,
  expiry: string,
  noEndDate: boolean,
  durationChoice = noEndDate ? "never" : "90d"
) {
  const fields = Object.fromEntries(
    model.sources.flatMap((item) =>
      item.streams.map((stream) => [stream.id, Object.fromEntries(stream.fields.map((field) => [field.name, true]))])
    )
  );
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(
    "model",
    "selection",
    "ranges",
    "fieldSelection",
    "expiry",
    "noEndDate",
    "durationChoice",
    "accessMode",
    "confirmed",
    `${js}; return buildDecision();`
  )(model, selection, {}, fields, expiry, noEndDate, durationChoice, "continuous", false);
}
for (const duration of ["90d", "1y", "never"])
  for (const choice of ["two-all", "one-narrowed"])
    test(`${choice}, ${duration}: posted scope matches the old builder and uses the chosen duration`, () => {
      const model = buildConsentDemoModel("normal");
      const selection = Object.fromEntries(
        model.sources.map((item, index) => [
          item.id,
          Object.fromEntries(
            item.streams.map((stream, streamIndex) => [
              stream.name,
              choice === "two-all" || (index === 0 && streamIndex === 0),
            ])
          ),
        ])
      );
      const expiry = duration === "1y" ? "2027-11-25" : "2027-02-23";
      const expected = run(before, model, selection, expiry, duration === "never");
      expected.accessMode = "continuous";
      expected.confirmed = true;
      expected.grantExpiry = duration;
      assert.deepEqual(run(`${chosenSources}\n${after}`, model, selection, expiry, duration === "never", duration), expected);
      assert.equal(expected.sources.length, choice === "two-all" ? 2 : 1);
      assert.equal(expected.sources[0].streamNames.length, choice === "two-all" ? 2 : 1);
    });
test("the decision builder preserves field and date narrowing and the review digest", () => {
  const afterSelection = (builder: string) => builder.slice(builder.indexOf("    // Only ranges"));
  const scopeBuilder = afterSelection(after)
    .replace("accessMode,", "accessMode: model.accessMode.value,")
    .replace('grantExpiry: durationChoice === "once" || noEndDate ? "never" : durationChoice === "custom" ? expiry : durationChoice,', 'grantExpiry: noEndDate ? "never" : expiry,')
    // The terms added since: the confirmation the press on Allow carries, and a picked day carries the person's zone.
    .replace("      confirmed: true,\n", "")
    .replace('      ...(durationChoice === "custom" && endZone ? { grantExpiryZone: endZone } : {}),\n', "");
  assert.equal(scopeBuilder, afterSelection(before));
});
