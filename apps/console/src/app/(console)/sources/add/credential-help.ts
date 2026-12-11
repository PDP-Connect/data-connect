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
 * The host name of a web address ("www." dropped). `null` for an address that is not http(s): there is nothing
 * safe to open, so no link is drawn.
 */
export function helpAddressLabel(href: string): string | null {
  try {
    const url = new URL(href);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.hostname.replace(/^www\./i, "") || null;
  } catch {
    return null;
  }
}

/** The words of a link that stands by itself: "Open <host name>". Inside a sentence the address is drawn alone (`helpAddressLabel`). */
export function helpLinkLabel(href: string): string | null {
  const host = helpAddressLabel(href);
  return host ? `Open ${host}` : null;
}

/** The label a field shows: the manifest's own, or a readable form of the field name when it is empty or just the raw name. */
export function fieldLabelWords(label: string | null | undefined, name: string): string {
  const own = (label ?? "").trim();
  if (own && own !== name) return own;
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_\-.]+/g, " ").trim().toLowerCase();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : "Details";
}

/**
 * What a sign-in or key form still needs before the server will take it, read the way the server reads it
 * (`bundledSecretPayload` and `singleSecretPayload` in `static-secret-payload.ts`); spaces count as empty.
 * - An optional capture (`enforced` false) accepts an entirely blank form. Once any box has a value, everything
 *   below applies, exactly as for a required capture.
 * - A box the manifest marks `required` and left empty is the first thing needed, in displayed order.
 * - When no box is individually required but some are secret (a password or an API key, either one will do), at
 *   least one secret box must be filled; the answer then names all of them, "Password or API key".
 * `null` means the form can be sent.
 */
export function firstEmptyRequiredField<F extends { label: string; name: string; required: boolean; secret?: boolean }>(
  fields: readonly F[],
  valueOf: (name: string) => string,
  enforced: boolean,
): { label: string; name: string } | null {
  const blank = (field: F) => valueOf(field.name).trim() === "";
  if (!enforced && fields.every(blank)) return null;
  const empty = fields.find((field) => field.required && blank(field));
  if (empty) return empty;
  const secrets = fields.filter((field) => field.secret);
  if (secrets.length > 0 && !secrets.some((field) => field.required) && secrets.every(blank)) {
    return { label: secrets.map((field) => fieldLabelWords(field.label, field.name)).join(" or "), name: secrets[0]!.name };
  }
  return null;
}

/** The one line beside a greyed submit that names the field it waits for. */
export function fillInFirst(field: { label: string; name: string }): string {
  return `Fill in ${fieldLabelWords(field.label, field.name)} first.`;
}
