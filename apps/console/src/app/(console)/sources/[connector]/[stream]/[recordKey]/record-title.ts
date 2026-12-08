// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { buildRecordPreview, classifyRecordKind, declaredAttachmentsFromMetadata, humanizeFieldLabel, parseFieldRole, type PreviewKind, type RecordPreview, rowPrimary } from "@pdpp/display";
import { type RecordTitleAttribution, resolveRecordTitle } from "../../../../explore/explore-presentation.ts";
import type { ViewerTimeZone } from "../../../../explore/record-calendar-day.ts";
import { fieldPlacement } from "../../../lib/reading-details.ts";
import { declaredActorValues, readingAuthorLabel, readingAuthorOf } from "../../../lib/reading-view.ts";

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
  from: { displayAt?: string | undefined; language: string; now?: number | undefined; sourceName?: string | undefined; zone: ViewerTimeZone },
  attribution?: RecordTitleAttribution,
): RecordPreview & { titleSenderField: string | undefined } {
  const { title, senderField } = resolveRecordTitle(
    { connectionDisplayName: from.sourceName, displayAt: from.displayAt, preview: preview ?? undefined, recordLabel, stream: streamName, zone: from.zone },
    from,
    attribution,
  );
  return {
    ...preview,
    kind,
    title,
    titleSenderField: senderField,
  };
}

/** The last breadcrumb: the record's title, or none when it repeats the kind crumb. */
export function recordCrumbLabel(titlePreview: RecordPreview, streamName: string): string | null {
  const title = rowPrimary(titlePreview);
  return title === humanizeFieldLabel(streamName) ? null : title;
}


type DetailCapability = { granted?: boolean | undefined; role?: unknown; schema?: unknown; type?: unknown };
type DetailPresentation = {
  fieldLabels: Record<string, string>;
  identifiers: ReadonlySet<string>;
  reading: boolean;
  serviceName: string;
};

/** The first actor we can name, and the names (if any) for undeclared actor rows. */
function recordSenderDecision(
  actorFields: readonly string[],
  data: Record<string, unknown>,
  properties: Record<string, unknown> | undefined,
  placeField: (entry: readonly [string, unknown]) => ReturnType<typeof fieldPlacement>,
  serviceName: string,
) {
  let sender: RecordTitleAttribution["sender"];
  const undeclaredActorNames = new Map<string, string | undefined>();
  for (const field of actorFields) {
    const value = data[field];
    if (typeof value !== "string" || !/\S/u.test(value)) continue;
    const property = properties?.[field] as { x_pdpp_actor_values?: unknown } | null | undefined;
    const declared = property != null && Object.hasOwn(property, "x_pdpp_actor_values");
    const by = placeField([field, value]) === "technical"
      ? null
      : readingAuthorOf(declaredActorValues(property?.x_pdpp_actor_values), value, declared);
    const displayName = by ? readingAuthorLabel(by, serviceName) : undefined;
    if (!declared) undeclaredActorNames.set(field, displayName);
    if (!sender || (!sender.displayName && displayName)) sender = { field, displayName };
  }
  return { sender, undeclaredActorNames };
}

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
  presentation?: DetailPresentation,
) {
  const fieldCapabilities = [...new Set([...Object.keys(live ?? {}), ...Object.keys(properties ?? {})])].map(name => {
    const capability = live?.[name];
    const property = properties?.[name];
    const declared = property && typeof property === "object" && "x_pdpp_role" in property ? property.x_pdpp_role : undefined;
    return {
      granted: capability?.granted !== false,
      name,
      role: typeof capability?.role === "string" ? capability.role : typeof declared === "string" ? declared : undefined,
      type: typeof capability?.type === "string" ? capability.type : undefined,
    };
  });
  const denied = new Set(fieldCapabilities.filter(field => !field.granted).map(field => field.name));
  const visible = denied.size ? Object.fromEntries(Object.entries(data).filter(([name]) => !denied.has(name))) : data;
  const declaredRoles = Object.fromEntries(fieldCapabilities.flatMap(({ granted, name, role }) => {
    const parsed = granted ? parseFieldRole(role) : null;
    return parsed ? [[name, parsed]] : [];
  }));
  const rolesByField = new Map(fieldCapabilities.map(({ name, role }) => [name, role]));
  const identifiers = presentation?.identifiers ?? new Set<string>();
  // Identifiers, structured values and unlabelled conversation fields stay in Technical details.
  const placeField = ([name, value]: readonly [string, unknown]) => fieldPlacement({
    identifiers,
    label: presentation?.fieldLabels[name],
    leftoverIsTechnical: presentation?.reading ?? false,
    name,
    role: rolesByField.get(name),
    schema: live?.[name]?.schema ?? properties?.[name],
    value,
  });
  const actorFields = Object.keys(declaredRoles).filter(name => declaredRoles[name] === "actor");
  const { sender, undeclaredActorNames } = recordSenderDecision(actorFields, visible, properties, placeField, presentation?.serviceName ?? from.sourceName ?? "");
  const kind = classifyRecordKind(stream, visible, fieldTypes, undefined, declaredRoles).kind;
  const attachments = declaredAttachmentsFromMetadata({ field_capabilities: Object.fromEntries(
    fieldCapabilities.map((field) => [field.name, {
      granted: field.granted,
      role: field.role,
      schema: live?.[field.name]?.schema ?? properties?.[field.name],
    }]),
  ) });
  // The title sees actors only through the decision above, including when a generic field could otherwise supply a name.
  const previewData = actorFields.length
    ? Object.fromEntries(Object.entries(visible).filter(([name]) => declaredRoles[name] !== "actor"))
    : visible;
  const preview = recordTitlePreview(
    buildRecordPreview(kind, previewData, fieldTypes, declaredRoles, attachments),
    kind, stream, recordLabel, from,
    { sender, titleRoleDeclared: Object.values(declaredRoles).includes("primary-title") },
  );
  const bodyField = fieldCapabilities.find(field => field.granted && field.role === "secondary" &&
    typeof visible[field.name] === "string" && Boolean((visible[field.name] as string).trim()))?.name;
  // A declared actor with readable content is attribution, even if the sender has no display name.
  const body = bodyField && sender ? (visible[bodyField] as string).trim() : undefined;
  return { preview, fieldCapabilities, declaredRoles, visible, body, bodyField, sender, undeclaredActorNames, placeField };
}
