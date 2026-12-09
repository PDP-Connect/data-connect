// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { COUNT_LANGUAGE, countWords, formatCount, joinList } from "../text/plain-words.ts";
import { ATTACHMENTS_ROLE } from "./declared-field-roles.ts";

export { ATTACHMENTS_ROLE } from "./declared-field-roles.ts";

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
  if (typeof value !== "string" || /^(?:[a-z][a-z0-9+.-]*:\/\/|data:|blob:)/iu.test(value.trim()) || /\p{Cf}/u.test(value)) return undefined;
  const name = (value.split(/[\\/]/u).at(-1) ?? "").replace(/\s+/g, " ").trim();
  if (!name) {
    return undefined;
  }
  return name.length > NAME_MAX_CHARS ? `${name.slice(0, NAME_MAX_CHARS - 1).trimEnd()}…` : name;
}

/**
 * What a record that carries files says in place of text. The file names the manifest declares (at
 * most two), then "and N more" counting every other file, named or not: "report.pdf, photo.jpg, and 3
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
    return countWords(total, { one: "file", other: "files" }, COUNT_LANGUAGE);
  }
  const rest = total - shown.length;
  if (rest > 0) {
    shown.push(`${formatCount(rest, COUNT_LANGUAGE)} more`);
  }
  return joinList(shown, COUNT_LANGUAGE);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function attachmentNameKey(items: unknown): string | undefined {
  const properties = asObject(asObject(items)?.properties);
  const roled = Object.entries(properties ?? {}).filter(([, schema]) => asObject(schema)?.x_pdpp_role !== undefined);
  if (roled.length !== 1) return undefined;
  const [name, raw] = roled[0]!;
  const field = asObject(raw);
  const type = field?.type;
  const text = type === "string" || (Array.isArray(type) && type.length === 2 && type.includes("string") && type.includes("null"));
  return field?.x_pdpp_role === "primary-title" && text ? name : undefined;
}
// Only explicitly declared arrays count. An item label's field also has to be declared.
export function attachmentFields(properties: Readonly<Record<string, unknown>> | undefined): DeclaredAttachment[] {
  return Object.entries(properties ?? {}).flatMap(([field, raw]) => {
    const schema = asObject(raw);
    if (schema?.x_pdpp_role !== ATTACHMENTS_ROLE || schema.type !== "array") return [];
    const nameKey = attachmentNameKey(schema.items);
    return [nameKey === undefined ? { field } : { field, nameKey }];
  });
}

type AttachmentCapability = { granted?: boolean | undefined; role?: unknown; schema?: unknown };
export function declaredAttachmentsFromMetadata(
  metadata: { field_capabilities?: Readonly<Record<string, AttachmentCapability>> | undefined } | null | undefined,
): DeclaredAttachment[] {
  const properties = Object.fromEntries(Object.entries(metadata?.field_capabilities ?? {}).flatMap(([name, cap]) => {
    const schema = asObject(cap.schema);
    return cap.granted === false || !schema ? [] : [[name, { ...schema, x_pdpp_role: cap.role ?? schema.x_pdpp_role }]];
  }));
  return attachmentFields(properties);
}
