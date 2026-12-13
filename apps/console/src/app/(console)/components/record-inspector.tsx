"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  CopyMono,
  RecordBody,
  Sheet,
  SheetBody,
  SheetFoot,
  SheetHead,
  SheetTitle,
} from "@pdpp/brand-react";
import type {
  ExplorerBlobAffordance,
  ExplorerPeekData,
} from "@pdpp/operator-ui/components/views/records-explorer-view";
import { formatStorageBytes } from "@pdpp/operator-ui/lib/storage-footprint";
import { type DeclaredFieldTypes, formatRecordFieldValue, humanizeFieldLabel } from "@pdpp/display";
import { browseKindLinkText } from "../lib/record-field-words.ts";
import { formatAddedDate } from "../lib/record-timestamps.ts";
import { DEFAULT_LANGUAGE, type PersonZone } from "../history/day-cut.ts";
import type { ParentBackLink, RelatedLink, ReverseChildListLink } from "../sources/lib/relationships.ts";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";
import { COULD_NOT_BE_LOADED } from "./load-failure-words.ts";

const IMAGE_MIME_RE = /^image\//i;
const IDENTIFIER_FIELD_RE = /(?:^|[_\s-])id$/i;
const CAMEL_CASE_IDENTIFIER_FIELD_RE = /Id$/;

export interface RecordInspectorRelationships {
  parentBackLinks: ParentBackLink[];
  relatedLinks: RelatedLink[];
  reverseChildListLinks: ReverseChildListLink[];
}

export interface RecordInspectorProps {
  dateContext?: { language: string; now: number; zone: PersonZone };
  /** Labels the source's manifest declares, by field name. */
  fieldLabels?: Readonly<Record<string, string>>;
  /** What the stream is called ("Your owned games"); names the kind the link opens. */
  streamLabel?: string | null;
  /** Field name → JSON-Schema `type`, so large whole-number quantities show grouping separators. */
  fieldSchemaTypes?: Readonly<Record<string, string>>;
  hiddenBodyFields?: readonly string[];
  record: ExplorerPeekData | null;
  relationships?: RecordInspectorRelationships | null;
  streamRecordsHref?: string | null;
  recordHref?: string | null;
}

function parseRecordBody(record: ExplorerPeekData): Record<string, unknown> {
  if (!record.bodyJson) {
    return {};
  }
  try {
    const parsed = JSON.parse(record.bodyJson) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The record with each hidden or withheld field dropped. A field is named by the schema at the top of the record, so
 * only top-level keys match: a nested key of the same name inside a visible compound field is a different field.
 */
function omitHiddenFields(record: Record<string, unknown>, isShown: (name: string) => boolean): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => isShown(name)));
}

/**
 * The text for Raw JSON. Untouched when nothing is hidden or withheld. Otherwise the parsed record with those top-level
 * fields dropped, which is a normalized re-serialization (see `RAW_JSON_NORMALIZED_LABEL`); or nothing at all when the
 * text is not a JSON object, because it could carry a hidden value.
 */
function shownRawJson(bodyJson: string | null | undefined, anyHidden: boolean, isShown: (name: string) => boolean): string | null {
  if (!bodyJson) {
    return null;
  }
  if (!anyHidden) {
    return bodyJson;
  }
  try {
    const parsed = JSON.parse(bodyJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return JSON.stringify(omitHiddenFields(parsed as Record<string, unknown>, isShown));
  } catch {
    return null;
  }
}

/** With fields hidden, Raw JSON is parsed and written again: large integers lose precision and a repeated key keeps its last value. */
const RAW_JSON_LABEL = "Raw JSON";
const RAW_JSON_NORMALIZED_LABEL = "Raw JSON (normalized, hidden fields removed)";

function isIdentifierField(name: string): boolean {
  return IDENTIFIER_FIELD_RE.test(name) || CAMEL_CASE_IDENTIFIER_FIELD_RE.test(name);
}

function identifierValue(record: ExplorerPeekData, body: Record<string, unknown>, name: string): string {
  const field = record.fields.find((item) => item.name === name);
  const value = body[name] ?? (field?.valueJson ? parseFieldValue(field.valueJson) : undefined);
  return typeof value === "string" || typeof value === "number" ? String(value) : "—";
}

function parseFieldValue(valueJson: string): unknown {
  try {
    return JSON.parse(valueJson) as unknown;
  } catch {
    return undefined;
  }
}

function IdentifierDetailRow({ body, name, record }: { body: Record<string, unknown>; name: string; record: ExplorerPeekData }) {
  const field = record.fields.find((item) => item.name === name);
  return (
    <div className="rr-x-inspector-details__row">
      <dt>{humanizeFieldLabel(name)} · {name}</dt>
      <dd>{identifierValue(record, body, name)}{field ? ` · ${field.type ?? "Type not declared"} · ${field.state}` : ""}</dd>
    </div>
  );
}

function IdentifierDetails({
  body,
  fields,
  record,
}: {
  body: Record<string, unknown>;
  fields: readonly string[];
  record: ExplorerPeekData;
}) {
  if (fields.length === 0) {
    return null;
  }
  return (
    <dl className="rr-x-inspector-details__fields">
      {fields.map((name) => <IdentifierDetailRow body={body} key={name} name={name} record={record} />)}
    </dl>
  );
}

function blobAffordance(record: ExplorerPeekData, isShown: (name: string) => boolean): ExplorerBlobAffordance | null {
  for (const field of record.fields) {
    if (field.blobAffordance && isShown(field.name) && isShown(field.blobAffordance.fieldName)) {
      return field.blobAffordance;
    }
  }
  return null;
}

// `undefined`/`null` (unmeasured, or a record read via a path that does not
// carry `record_json_bytes`) renders `—`, never a fabricated `0 B`.
function recordSizeLabel(sizeBytes: number | null | undefined): string {
  return typeof sizeBytes === "number" ? formatStorageBytes(sizeBytes) : "—";
}

function declaredBlobMime(body: Record<string, unknown>, fieldName: string): string | undefined {
  const ref = body[fieldName];
  if (!(ref && typeof ref === "object") || Array.isArray(ref)) {
    return;
  }
  const mime = (ref as { mime_type?: unknown }).mime_type;
  return typeof mime === "string" && mime.length > 0 ? mime : undefined;
}

function BlobAffordanceView({
  affordance,
  mimeType,
}: {
  affordance: ExplorerBlobAffordance;
  mimeType: string | undefined;
}) {
  if (affordance.state === "unavailable") {
    return <span className="rr-x-blob rr-x-blob--off">File unavailable.</span>;
  }
  if (!affordance.href) {
    return null;
  }
  const isImage = mimeType ? IMAGE_MIME_RE.test(mimeType) : false;
  // `undefined`/`null` (unmeasured) renders no parenthetical rather than a
  // fabricated size — never "(0 B)".
  const sizeLabel = typeof affordance.sizeBytes === "number" ? formatStorageBytes(affordance.sizeBytes) : null;
  return (
    <div className="rr-x-blob">
      {isImage ? (
        // biome-ignore lint/correctness/useImageSize: a remote record blob has no known intrinsic dimensions; the CSS box constrains it.
        <img alt={humanizeFieldLabel(affordance.fieldName)} className="rr-x-blob__img" src={affordance.href} />
      ) : null}
      <a className="rr-x-blob__open" href={affordance.href}>
        Open file →{sizeLabel ? ` (${sizeLabel})` : ""}
      </a>
    </div>
  );
}

export function RecordInspector({ dateContext, fieldLabels = {}, streamLabel = null, fieldSchemaTypes = {}, hiddenBodyFields = [], record, relationships, streamRecordsHref, recordHref }: RecordInspectorProps) {
  if (!record) {
    return null;
  }

  const copiedOn = formatAddedDate(record.emittedAt, dateContext?.zone ?? "UTC", dateContext?.language ?? DEFAULT_LANGUAGE, dateContext?.now ?? Date.now());
  const body = parseRecordBody(record);
  const hiddenBodyFieldNames = new Set(hiddenBodyFields);
  const withheldFieldNames = new Set(record.fields.filter((field) => field.state === "withheld").map((field) => field.name));
  // A field the page asked to hide, or this view may not read, shows no value anywhere in the inspector.
  const isShown = (name: string) => !(hiddenBodyFieldNames.has(name) || withheldFieldNames.has(name));
  const identifierFields = [...new Set([
    ...Object.keys(body),
    ...record.fields.map((field) => field.name),
  ].filter((name) => isIdentifierField(name) && isShown(name)))];
  const shownBody = omitHiddenFields(body, isShown);
  const anyHidden = hiddenBodyFieldNames.size > 0 || withheldFieldNames.size > 0;
  const rawJson = shownRawJson(record.bodyJson, anyHidden, isShown);
  const visibleBody = Object.fromEntries(Object.entries(shownBody).filter(([name]) => !isIdentifierField(name)));
  const declaredTypes: DeclaredFieldTypes = Object.fromEntries(
    record.fields.flatMap((field) =>
      field.type
        ? [[field.name, field.currency || field.currencyField ? { currency: field.currency, currencyField: field.currencyField, type: field.type } : field.type] as const]
        : []
    )
  );
  const readableBody = Object.fromEntries(
    Object.entries(visibleBody).map(([name, value]) => {
      const formatted = formatRecordFieldValue(value, name, declaredTypes[name], fieldSchemaTypes[name], shownBody);
      return [name, formatted?.kind === "plain" ? formatted.text : value];
    })
  );
  const withheld = record.fields.filter((field) => field.state === "withheld");
  const visibleFieldCount = record.fields.filter((field) => field.state === "visible").length;
  const blob = blobAffordance(record, isShown);
  const blobMime = blob ? declaredBlobMime(shownBody, blob.fieldName) : undefined;
  const relationGroups = [
    ...(relationships?.parentBackLinks ?? []).map((item) => ({ href: item.href, label: `${humanizeFieldLabel(item.parentStream)} · ${humanizeFieldLabel(item.childParentKeyField)}` })),
    ...(relationships?.relatedLinks ?? []).filter((item) => item.navigable && item.href).map((item) => ({ href: item.href as string, label: humanizeFieldLabel(item.relation) })),
    ...(relationships?.reverseChildListLinks ?? []).map((item) => ({ href: item.href, label: humanizeFieldLabel(item.childStream) })),
  ];
  const advisoryRelations = (relationships?.relatedLinks ?? []).filter((item) => !(item.navigable && item.href));

  return (
    <Sheet className="rr-inspector">
      <SheetHead>
        <SheetTitle>{humanizeFieldLabel(record.stream)}</SheetTitle>
        <p className="rr-x-facets__note">{record.connectionDisplayName ?? "Data source"}</p>
        {recordHref ? <a href={recordHref}>Open full record →</a> : null}
      </SheetHead>
      <SheetBody>
        {record.error ? (
          <p className="rr-x-warn__msg">{COULD_NOT_BE_LOADED} <TryAgain /></p>
        ) : (
          <RecordBody blobAffordance={blob ?? undefined} context={shownBody} data={readableBody} declaredTypes={declaredTypes} fieldLabels={{ ...fieldLabels }} stream={record.stream} />
        )}
        {withheld.length > 0 ? <p>Some fields are hidden because this view does not allow access to them.</p> : null}
        {blob ? <BlobAffordanceView affordance={blob} mimeType={blobMime} /> : null}
        {relationGroups.length > 0 ? (
          <div className="rr-x-rel">
            <span className="rr-ex-keep__label">Related records</span>
            {relationGroups.map((item) => <a className="rr-x-rel__row rr-x-rel__row--link" href={item.href} key={`${item.href}:${item.label}`}>{item.label}</a>)}
          </div>
        ) : null}
      </SheetBody>
      <SheetFoot>
        {streamRecordsHref ? <a className="rr-x-stream-all" href={streamRecordsHref}>{browseKindLinkText(streamLabel ?? humanizeFieldLabel(record.stream))}</a> : null}
        <details className="rr-x-raw rr-x-inspector-details">
          <summary>Details</summary>
          <div className="rr-x-inspector-details__body">
            <div className="rr-x-compiled">
              <span className="rr-x-compiled__label">Record ID</span>
              <CopyMono text={record.recordId} />
            </div>
            {record.readUrl ? (
              <div className="rr-x-compiled">
                <span className="rr-x-compiled__label">Read request</span>
                <CopyMono text={`GET ${record.readUrl}`} />
              </div>
            ) : null}
            <IdentifierDetails body={shownBody} fields={identifierFields} record={record} />
            <dl className="rr-x-inspector-details__fields">
              {record.fields.filter((field) => !isIdentifierField(field.name) && !hiddenBodyFieldNames.has(field.name)).map((field) => (
                <div className="rr-x-inspector-details__row" key={field.name}>
                  <dt>{humanizeFieldLabel(field.name)} · {field.name}</dt>
                  <dd>{field.type ?? "Type not declared"} · {field.state}</dd>
                </div>
              ))}
            </dl>
            <dl className="rr-x-inspector-details__fields">
              {record.semanticTimestamp && !withheldFieldNames.has(record.semanticTimestamp.field) ? (
                <div className="rr-x-inspector-details__row">
                  <dt>Source time · {record.semanticTimestamp.label}</dt>
                  <dd>{record.semanticTimestamp.value}</dd>
                </div>
              ) : null}
              {copiedOn ? (
                <div className="rr-x-inspector-details__row">
                  <dt>On this server</dt>
                  <dd><time dateTime={record.emittedAt}>{copiedOn}</time></dd>
                </div>
              ) : null}
            </dl>
            <p>{visibleFieldCount} of {record.fields.length} fields readable</p>
            {withheld.length > 0 ? <p>Withheld fields: {withheld.map((field) => field.name).join(" · ")}</p> : null}
            {advisoryRelations.map((item) => (
              <p key={`${item.relation}:${item.cardinality}`}>
                {humanizeFieldLabel(item.relation)} · {item.advisory ?? "Related records cannot be opened from here."}
              </p>
            ))}
            <p>Record size: {recordSizeLabel(record.recordSizeBytes)}</p>
            {rawJson ? (
              <details>
                <summary>{anyHidden ? RAW_JSON_NORMALIZED_LABEL : RAW_JSON_LABEL}</summary>
                <pre>{rawJson}</pre>
              </details>
            ) : null}
            {blob?.state === "unavailable" ? <p>{blob.reason ?? "File unavailable for this view."}</p> : null}
          </div>
        </details>
      </SheetFoot>
    </Sheet>
  );
}
