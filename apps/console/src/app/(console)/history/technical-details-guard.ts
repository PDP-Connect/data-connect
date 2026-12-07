// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The section name the plain-words guard polices on the apps and sync history pages. */
export const TECHNICAL_DETAILS = "Technical details";

/** Product copy points to the section at the end of a sentence: "What it recorded is under Technical details." */
const POINTING = /\b(?:under|see|in|open) Technical details(?=[.)]|$)/gu;
const LABEL_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6", "LABEL", "LEGEND", "TH", "DT", "BUTTON"]);

/** The whole text of the nearest link or folded-section label is exactly the section name. */
function inExactLinkOrLabel(node: Node): boolean {
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (el.tagName === "A" || el.tagName === "SUMMARY") return el.textContent?.trim() === TECHNICAL_DETAILS;
  }
  return false;
}

/** Inside running prose (not a heading or label), every occurrence follows a pointing word. */
function inPointingSentence(node: Node, value: string): boolean {
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (LABEL_TAGS.has(el.tagName) || el.tagName === "A" || el.tagName === "SUMMARY") return false;
  }
  return !value.replace(POINTING, "").includes(TECHNICAL_DETAILS);
}

/**
 * Checks the intact rendered page and returns its text with allowed occurrences removed. An
 * occurrence is allowed as the exact text of a link or folded-section label (the shared
 * TechnicalDetailsLink and TechnicalDisclosure), or at the end of a prose sentence that points to
 * the section. Headings, labels, links with extra words and split phrases all throw.
 */
export function guardTechnicalDetails(document: Document): string {
  const body = document.body;
  const walker = body ? document.createTreeWalker(body, 4 /* SHOW_TEXT */) : null;
  let text = "";
  for (let at: Node | null = walker?.nextNode() ?? null; at; at = walker?.nextNode() ?? null) {
    const value = at.textContent ?? "";
    if (!value.includes(TECHNICAL_DETAILS)) { text += value; continue; }
    if (!inExactLinkOrLabel(at) && !inPointingSentence(at, value)) {
      throw new Error(`"Technical details" sits outside a link or a sentence pointing to it: ${JSON.stringify(value.trim())}`);
    }
    text += value.replaceAll(TECHNICAL_DETAILS, "");
  }
  if (text.includes(TECHNICAL_DETAILS)) {
    throw new Error('"Technical details" split across elements is not a link or a sentence pointing to it.');
  }
  return text;
}
