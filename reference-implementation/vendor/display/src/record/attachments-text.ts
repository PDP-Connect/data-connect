// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A field that lists a record's file references, and the item property the manifest declares as the file's name (role "primary-title"). */
export interface DeclaredAttachment {
  field: string;
  nameKey?: string | undefined;
}

const SHOWN_NAMES = 2;
const NAME_MAX_CHARS = 60;

function nameOf(item: unknown, nameKey: string | undefined): string | undefined {
  if (!nameKey || item === null || typeof item !== "object" || Array.isArray(item)) {
    return undefined;
  }
  const value = (item as Record<string, unknown>)[nameKey];
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!name) {
    return undefined;
  }
  return name.length > NAME_MAX_CHARS ? `${name.slice(0, NAME_MAX_CHARS - 1).trimEnd()}…` : name;
}

/**
 * What a record that carries files says in place of text. The file names the manifest declares (at
 * most two), then "and N more" counting every other file, named or not: "report.pdf, photo.jpg and 3
 * more", "report.pdf and 2 more". With no declared name on any file, the count ("3 files", "1 file");
 * a bare reference is never printed. No verb: the author line says who. One function, so a list and
 * the conversation word it the same way. Undefined when nothing is declared or the declared lists
 * are empty.
 */
export function attachmentsText(data: Record<string, unknown>, declared: readonly DeclaredAttachment[]): string | undefined {
  const names: string[] = [];
  let total = 0;
  for (const { field, nameKey } of declared) {
    const list = data[field];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item !== null && item !== undefined && item !== "") {
          total += 1;
          const name = nameOf(item, nameKey);
          if (name) {
            names.push(name);
          }
        }
      }
    }
  }
  if (total === 0) {
    return undefined;
  }
  const shown = names.slice(0, SHOWN_NAMES);
  if (shown.length === 0) {
    return total === 1 ? "1 file" : `${total} files`;
  }
  const rest = total - shown.length;
  if (rest > 0) {
    return `${shown.join(", ")} and ${rest} more`;
  }
  return shown.length === 2 ? `${shown[0]} and ${shown[1]}` : (shown[0] as string);
}
