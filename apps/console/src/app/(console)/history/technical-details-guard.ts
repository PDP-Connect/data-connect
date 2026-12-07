// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The section name the plain-words guard polices on the apps and sync history pages. */
export const TECHNICAL_DETAILS = "Technical details";

/** Words that make a sentence point at the section, as in "See Technical details for the ids.". */
const POINTING = /\b(?:see|in|under|open|from)\b/i;

/** Headings and labels name the section instead of pointing at it; they always fail. */
const ALWAYS_FAILS = new Set(["H1", "H2", "H3", "H4", "H5", "H6", "SUMMARY", "LEGEND", "LABEL", "TH", "DT"]);

/** Block-level containers whose text may be a sentence pointing at the section. */
const BLOCK = new Set(["P", "LI", "DIV", "TD", "DD"]);

/** A sentence points at the section when it has words besides the phrase and a pointing word before it. */
function pointsAtSection(element: Element): boolean {
  const value = element.textContent ?? "";
  const at = value.indexOf(TECHNICAL_DETAILS);
  if (at < 0) return false;
  return /\w/.test(value.replaceAll(TECHNICAL_DETAILS, "")) && POINTING.test(value.slice(0, at));
}

/** An occurrence is allowed inside a link, or in a block whose whole text is a pointing sentence. */
function allowed(node: Node, document: Document): boolean {
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (el.tagName === "A") return true;
  }
  for (let el = node.parentElement; el && el !== document.body; el = el.parentElement) {
    if (ALWAYS_FAILS.has(el.tagName)) return false;
    if (BLOCK.has(el.tagName)) return pointsAtSection(el);
  }
  return false;
}

/**
 * Keeps the rendered text for the plain-words guard, dropping allowed "Technical details"
 * occurrences, and throws on any occurrence that is neither a link nor a pointing sentence.
 */
export function guardTechnicalDetails(document: Document): string {
  const body = document.body;
  const walker = body ? document.createTreeWalker(body, 4 /* SHOW_TEXT */) : null;
  let text = "";
  for (let at: Node | null = walker?.nextNode() ?? null; at; at = walker?.nextNode() ?? null) {
    const value = at.textContent ?? "";
    if (!value.includes(TECHNICAL_DETAILS)) { text += value; continue; }
    if (!allowed(at, document)) {
      throw new Error(`"Technical details" sits outside a link or a sentence pointing to it: ${JSON.stringify(value.trim())}`);
    }
    text += value.replaceAll(TECHNICAL_DETAILS, "");
  }
  if (text.includes(TECHNICAL_DETAILS)) {
    throw new Error('"Technical details" split across elements is not a sentence pointing to it.');
  }
  return text;
}