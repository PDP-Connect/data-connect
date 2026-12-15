// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { buildRecordPreview, classifyRecordKind, declaredAttachmentsFromMetadata, fieldForRole, formattedRecordExcerpt, humanRecordTitle, humanizeFieldLabel, isPageCode, parseFieldRole, type PreviewKind, type RecordPreview, recordTextMediaType, recordWebUrl, rowPrimary } from "@pdpp/display";
import { fieldPolicyOf, isFieldGranted, omitWithheldFields } from "@pdpp/operator-ui/components/views/explorer-utils";
import { resolveRecordTitle } from "../../../../explore/explore-presentation.ts";
import type { ViewerTimeZone } from "../../../../explore/record-calendar-day.ts";
import { declaredActorValues, readingActorDecision } from "../../../lib/reading-view.ts";
import { fieldPlacement } from "../../../lib/reading-details.ts";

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
): RecordPreview & { fromActor?: true; recordTitle: boolean } {
  const { title, fromActor, fromKind } = resolveRecordTitle({ connectionDisplayName: from.sourceName, displayAt: from.displayAt, preview: preview ?? undefined, recordLabel, stream: streamName, zone: from.zone }, from, Infinity);
  return {
    ...preview,
    kind,
    title,
    recordTitle: !fromActor && !fromKind,
    ...(fromActor ? { fromActor } : {}),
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
 * Apply the same policy as the route before deriving any display value. A manifest may
 * supply a role for a visible field; it cannot make a denied or unchecked field visible.
 */
export function recordDetailModel(
  data: Record<string, unknown>,
  live: Record<string, DetailCapability> | undefined,
  properties: Record<string, unknown> | undefined,
  stream: string,
  recordLabel: string | undefined,
  from: Parameters<typeof recordTitlePreview>[4],
  fieldTypes?: Parameters<typeof buildRecordPreview>[2],
  identifiers: ReadonlySet<string> = new Set(),
) {
  const policy = fieldPolicyOf({ field_capabilities: live });
  const visible = omitWithheldFields(data, policy) ?? {};
  const fieldCapabilities = [...new Set([...Object.keys(live ?? {}), ...Object.keys(properties ?? {})])].map(name => {
    const capability = live?.[name];
    const property = properties?.[name];
    const declared = property && typeof property === "object" && "x_pdpp_role" in property ? property.x_pdpp_role : undefined;
    return {
      currency: typeof capability?.currency === "string" ? capability.currency : undefined,
      currency_field: typeof capability?.currency_field === "string" ? capability.currency_field : undefined,
      granted: policy !== null && isFieldGranted(capability),
      name,
      role: typeof capability?.role === "string" ? capability.role : typeof declared === "string" ? declared : undefined,
      schema: property ?? capability?.schema,
      type: typeof capability?.type === "string" ? capability.type : undefined,
    };
  });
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
  const actors = new Map<string, ReturnType<typeof readingActorDecision>>();
  const previewData = { ...text };
  for (const [field, role] of Object.entries(declaredRoles)) {
    const value = visible[field];
    if (role !== "actor" || typeof value !== "string" || !value.trim()) continue;
    const schema = schemas[field];
    const classified = schema !== null && typeof schema === "object" && "x_pdpp_actor_values" in schema;
    const actor = readingActorDecision(declaredActorValues(classified ? schema.x_pdpp_actor_values : undefined), value, classified);
    actors.set(field, actor);
    if (actor.undeclared) delete previewData[field];
  }
  const recordPreview = buildRecordPreview(kind, previewData, fieldTypes, declaredRoles, attachments, from.language, schemas);
  const ownTitleField = fieldForRole(declaredRoles, "primary-title");
  const ownBodyField = fieldForRole(declaredRoles, "secondary");
  const ownTitle = ownTitleField ? previewData[ownTitleField] : undefined;
  const ownBody = ownBodyField ? previewData[ownBodyField] : undefined;
  if (recordPreview && ownTitleField && typeof ownTitle === "string" && !isPageCode(ownTitle, schemas[ownTitleField])) {
    recordPreview.title = humanRecordTitle(ownTitle);
  }
  if (recordPreview?.titleFallback && ownBodyField && typeof ownBody === "string" && !isPageCode(ownBody, schemas[ownBodyField])) {
    const excerpt = formattedRecordExcerpt(ownBody, recordTextMediaType(schemas[ownBodyField]));
    recordPreview.titleFallback = { ...recordPreview.titleFallback, bodyFirstLine: excerpt.split(/\r?\n/u, 1)[0] ?? "" };
  }
  const fallbackField = fieldForRole(declaredRoles, "actor");
  const fallbackActor = fallbackField ? actors.get(fallbackField) : undefined;
  const fallbackBy = fallbackActor?.undeclared && fallbackField && Object.hasOwn(text, fallbackField) &&
    fieldPlacement({ identifiers, leftoverIsTechnical: false, name: fallbackField, schema: schemas[fallbackField], value: text[fallbackField] }) !== "technical"
    ? fallbackActor.by : null;
  const titled = fallbackBy?.who === "other" ? {
    ...(recordPreview ?? { kind }),
    titleFallback: {
      ...recordPreview?.titleFallback,
      actor: fallbackBy.name,
      titleRoleDeclared: Boolean(fieldForRole(declaredRoles, "primary-title")),
    },
  } : recordPreview;
  const preview = recordTitlePreview(titled, kind, stream, recordLabel, from);
  const titleSenderField = preview.fromActor && fallbackActor?.undeclared ? fallbackField : undefined;
  const firstText = (role: string) => fieldCapabilities.find(field => field.granted && field.role === role &&
    typeof text[field.name] === "string" && Boolean((text[field.name] as string).trim()) && !isPageCode(text[field.name], schemas[field.name]));
  const bodyField = firstText("secondary")?.name;
  const senderField = firstText("actor")?.name ?? [...actors].find(([, actor]) => actor.undeclared && actor.hide)?.[0];
  // A declared actor with readable content is attribution. Other records' grey
  // line does not repeat the breadcrumb, title, or a snippet of the body.
  const body = bodyField && senderField ? (visible[bodyField] as string).trim() : undefined;
  const sender = body && senderField ? humanRecordTitle((visible[senderField] as string).trim()) : undefined;
  return { preview, fieldCapabilities, declaredRoles, visible, body, bodyField, sender, senderField, actors, titleSenderField };
}
