// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The section name the plain-words guard polices on the apps and sync history pages. */
export const TECHNICAL_DETAILS = "Technical details";

/**
 * An occurrence is allowed only inside the nearest link or folded-section label whose whole text
 * is exactly the section name, the way the shared TechnicalDetailsLink and TechnicalDisclosure
 * draw it. Headings, prose and links with extra words all fail.
 */
function allowed(node: Node): boolean {
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (el.tagName === "A" || el.tagName === "SUMMARY") return el.textContent?.trim() === TECHNICAL_DETAILS;
  }
  return false;
}

/**
 * Keeps the rendered text for the plain-words guard, dropping allowed "Technical details"
 * occurrences, and throws on any occurrence whose nearest link or label is not exactly the name.
 */
export function guardTechnicalDetails(document: Document): string {
  const body = document.body;
  const walker = body ? document.createTreeWalker(body, 4 /* SHOW_TEXT */) : null;
  let text = "";
  for (let at: Node | null = walker?.nextNode() ?? null; at; at = walker?.nextNode() ?? null) {
    const value = at.textContent ?? "";
    if (!value.includes(TECHNICAL_DETAILS)) { text += value; continue; }
    if (!allowed(at)) {
      throw new Error(`"Technical details" sits outside a link or a sentence pointing to it: ${JSON.stringify(value.trim())}`);
    }
    text += value.replaceAll(TECHNICAL_DETAILS, "");
  }
  if (text.includes(TECHNICAL_DETAILS)) {
    throw new Error('"Technical details" split across elements is not a sentence pointing to it.');
  }
  return text;
}