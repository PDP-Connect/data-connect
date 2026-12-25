// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Sign DataConnect's statements for one measured run. Run it through conformance/sign-statements.sh.
//
// The signing itself is the conformance suite's own command (packages/conformance-suite/scripts/statement-signer-core.mjs at
// the commit in suite-pins.sh); this file only says where DataConnect keeps its texts. A maintainer signs, on their own
// machine. No workflow signs, and no statement becomes a pass.

import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { wordSlots } from "./word-slots.mjs";

const statements = join(import.meta.dirname, "..", "statements");

const suiteDir = process.env.PDPP_SUITE_DIR && resolve(process.env.PDPP_SUITE_DIR);
if (!suiteDir) {
  console.error("Set PDPP_SUITE_DIR to packages/conformance-suite of the PDPP checkout that measured the run.");
  process.exit(64);
}
const { main, runCli } = await import(pathToFileURL(join(suiteDir, "scripts/statement-signer-core.mjs")).href);

await runCli((argv) =>
  main(argv, {
    suiteDir,
    partyId: "PDP-Connect",
    partyDisplayName: "PDP-Connect",
    slotsDir: join(statements, "slots"),
    declarationsDir: join(statements, "declarations"),
    artifactLabels: ["DataConnect"],
    configLabel: "configuration",
    componentLabels: { product: "the DataConnect build", config: "the configuration" },
    voidDeclarationReason: "void: signed for another build or configuration",
    pinsProductPath: "conformance/v3",
    slotReaders: [wordSlots(join(statements, "slots"))],
  })
);
