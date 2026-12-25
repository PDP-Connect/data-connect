// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Statements about words DataConnect shows. A run captures those words and lists them as `readings` on the open rule. A slot
// with status "reading" names, in its own `readings`, the digests of the words that were read for it. It is offered for
// signing only while the run captured the same words; after a change of words it must be read again.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A reader for the suite's signer: the "reading" slots of one folder against a run's report, as `{ slots, refused }`. */
export const wordSlots = (slotsDir) => (report) => {
  const captured = new Map();
  for (const item of [...report.required, ...report.should, ...report.may]) {
    if (item.outcome !== "not-run") continue;
    for (const reading of item.readings ?? []) {
      const held = captured.get(item.requirement.id) ?? new Map();
      captured.set(item.requirement.id, held.set(reading.sha256, reading));
    }
  }
  const slots = [];
  const refused = [];
  for (const name of readdirSync(slotsDir).filter((file) => file.endsWith(".json")).sort()) {
    const slot = JSON.parse(readFileSync(join(slotsDir, name), "utf8"));
    if (slot._slot?.status !== "reading") continue;
    const requirementId = slot.requirementIds.join(",");
    const words = captured.get(requirementId) ?? new Map();
    const read = new Set(slot.readings);
    if (words.size === 0 || words.size !== read.size || [...read].some((digest) => !words.has(digest))) {
      refused.push({ requirementId, kind: "captured words", reason: "the run captured other words than the ones this statement was read against" });
      continue;
    }
    const shown = [...words.values()];
    slots.push({
      requirementId,
      requirementIds: slot.requirementIds,
      statement: slot.statement,
      readings: slot.readings,
      kind: shown[0].kind,
      asks: shown[0].asks,
      text: shown.map(({ text }) => text).join("\n\n"),
      coreLines: [{ id: requirementId, line: slot._slot.coreLine, text: slot._slot.coreText }],
      evidence: slot._slot.reviewState ?? "",
    });
  }
  return { slots, refused };
};
