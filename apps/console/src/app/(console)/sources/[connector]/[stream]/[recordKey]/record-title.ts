// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { buildRecordPreview, classifyRecordKind, declaredAttachmentsFromMetadata, humanRecordTitle, humanizeFieldLabel, isPageCode, parseFieldRole, type PreviewKind, type RecordPreview, recordWebUrl, rowPrimary } from "@pdpp/display";
import { isFieldGranted } from "@pdpp/operator-ui/components/views/explorer-utils";
import { exploreRecordTitle } from "../../../../explore/explore-presentation.ts";
import type { ViewerTimeZone } from "../../../../explore/record-calendar-day.ts";

/**
 * The preview the record page's title is drawn from, using the exact title rule
 * Explore uses for a kind row.
 */
export function recordTitlePreview(
  preview: RecordPreview | null,
  kind: PreviewKind,
  streamName: string,
  recordLabel: string | undefined,
  /** What a record with no text of its own is named from: the date it is from, else its source. */
  from: { displayAt?: string | undefined; language: string; now?: number | undefined; sourceName?: string | undefined; zone: ViewerTimeZone }
): RecordPreview {
  const title = exploreRecordTitle({ connectionDisplayName: from.sourceName, displayAt: from.displayAt, preview: preview ?? undefined, recordLabel, stream: streamName, zone: from.zone, language: from.language, now: from.now });
  return {
    ...preview,
    kind,
    title,
  };
}

/** The last breadcrumb: the record's title, or none when it repeats the kind crumb. */
export function recordCrumbLabel(titlePreview: RecordPreview, streamName: string): string | null {
  const title = rowPrimary(titlePreview);
  return title === humanizeFieldLabel(streamName) ? null : title;
}


type DetailCapability = {
  granted?: boolean | undefined;
  role?: unknown;
  schema?: unknown;
  type?: unknown;
  currency?: unknown;
  currency_field?: unknown;
};

/**
 * The detail route receives both live access metadata and the connector's
 * installed declarations. The live grant wins (including explicit denials);
 * a missing live role does not erase the installed presentation declaration.
 */
export function recordDetailModel(
  data: Record<string, unknown>,
  live: Record<string, DetailCapability> | undefined,
  properties: Record<string, unknown> | undefined,
  stream: string,
  recordLabel: string | undefined,
  from: Parameters<typeof recordTitlePreview>[4],
  fieldTypes?: Parameters<typeof buildRecordPreview>[2],
) {
  const fieldCapabilities = [...new Set([...Object.keys(live ?? {}), ...Object.keys(properties ?? {})])].map(name => {
    const capability = live?.[name];
    const property = properties?.[name];
    const declared = property && typeof property === "object" && "x_pdpp_role" in property ? property.x_pdpp_role : undefined;
    return {
      currency: typeof capability?.currency === "string" ? capability.currency : undefined,
      currency_field: typeof capability?.currency_field === "string" ? capability.currency_field : undefined,
      granted: isFieldGranted(capability),
      name,
      role: typeof capability?.role === "string" ? capability.role : typeof declared === "string" ? declared : undefined,
      schema: property ?? capability?.schema,
      type: typeof capability?.type === "string" ? capability.type : undefined,
    };
  });
  const denied = new Set(fieldCapabilities.filter(field => !field.granted).map(field => field.name));
  const visible = denied.size ? Object.fromEntries(Object.entries(data).filter(([name]) => !denied.has(name))) : data;
  const declaredRoles = Object.fromEntries(fieldCapabilities.flatMap(({ granted, name, role }) => {
    const parsed = granted ? parseFieldRole(role) : null;
    return parsed ? [[name, parsed]] : [];
  }));
  const kind = classifyRecordKind(stream, visible, fieldTypes, undefined, declaredRoles).kind;
  const attachments = declaredAttachmentsFromMetadata({ field_capabilities: Object.fromEntries(
    fieldCapabilities.map((field) => [field.name, {
      granted: field.granted,
      role: field.role,
      schema: live?.[field.name]?.schema ?? properties?.[field.name],
    }]),
  ) });
  // Standalone addresses belong in the fields, where they can be opened as links.
  const text = Object.fromEntries(Object.entries(visible).filter(([, value]) => !recordWebUrl(value)));
  const schemas = Object.fromEntries(fieldCapabilities.map(({ name, schema }) => [name, schema]));
  const preview = recordTitlePreview(buildRecordPreview(kind, text, fieldTypes, declaredRoles, attachments, from.language, schemas), kind, stream, recordLabel, from);
  const firstText = (role: string) => fieldCapabilities.find(field => field.granted && field.role === role &&
    typeof text[field.name] === "string" && Boolean((text[field.name] as string).trim()) && !isPageCode(text[field.name], schemas[field.name]));
  const bodyField = firstText("secondary")?.name;
  const senderField = firstText("actor")?.name;
  // A declared actor with readable content is attribution. Other records' grey
  // line does not repeat the breadcrumb, title, or a snippet of the body.
  const body = bodyField && senderField ? (visible[bodyField] as string).trim() : undefined;
  const sender = body && senderField ? humanRecordTitle((visible[senderField] as string).trim()) : undefined;
  return { preview, fieldCapabilities, declaredRoles, visible, body, bodyField, sender, senderField };
}
