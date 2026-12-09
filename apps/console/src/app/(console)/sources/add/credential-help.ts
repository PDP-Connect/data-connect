// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const SENTENCE_END = /(?<=[.!?])\s+(?=[A-Z])/;

/**
 * A manifest's help text for a field can be a paragraph of how-to. The field shows its first
 * sentence as the lead and the rest as supporting instructions.
 */
export function splitHelpText(text: string): { more: string | null; short: string } {
  const [first = text, ...rest] = text.trim().split(SENTENCE_END);
  return { more: rest.length ? rest.join(" ") : null, short: first };
}

/**
 * The words of a link to a manifest's help page: "Open <host name>", read from its address ("www." dropped).
 * `null` for an address that is not http(s): there is nothing safe to open, so no link is drawn.
 */
export function helpLinkLabel(href: string): string | null {
  try {
    const url = new URL(href);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const host = url.hostname.replace(/^www\./i, "");
    return host ? `Open ${host}` : null;
  } catch {
    return null;
  }
}

/** The label a field shows: the manifest's own, or a readable form of the field name when it is empty or just the raw name. */
export function fieldLabelWords(label: string | null | undefined, name: string): string {
  const own = (label ?? "").trim();
  if (own && own !== name) return own;
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_\-.]+/g, " ").trim().toLowerCase();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : "Details";
}

/**
 * The first field, in displayed order, that the form still needs before it can be sent: one the manifest marks
 * `required`, left empty (spaces only count as empty, as the server reads it). Nothing is needed when no field is
 * individually required. An optional capture (`enforced` false) accepts an entirely blank form; once any field has
 * a value it needs every required field, exactly as the server reads it.
 */
export function firstEmptyRequiredField<F extends { label: string; name: string; required: boolean }>(
  fields: readonly F[],
  valueOf: (name: string) => string,
  enforced: boolean,
): F | null {
  const blank = (field: F) => valueOf(field.name).trim() === "";
  if (!enforced && fields.every(blank)) return null;
  return fields.find((field) => field.required && blank(field)) ?? null;
}

/** The one line beside a greyed submit that names the field it waits for. */
export function fillInFirst(field: { label: string; name: string }): string {
  return `Fill in ${fieldLabelWords(field.label, field.name)} first.`;
}
