// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Kind-aware structured preview for the Explorer feed.
 *
 * `record-kind.ts` already derives a coarse presentation `kind` (message /
 * money / event / titled / generic) from the `connector::stream` pair and the
 * record body's field names, and the summary path in this module derives a
 * one-line `summary`. Both are honest, hand-picked reads — not protocol claims.
 *
 * This module goes one small step further for the lenses that hold the record
 * body (recency and time-range): it pulls a handful of kind-specific preview
 * fields out of the same body so the Explorer feed can render type-aware cards
 * (a money row leads with its amount, a message row leads with author + body,
 * an event row leads with its time) instead of a single undifferentiated line.
 * The same seam serves the activity (stat strip), reader (long body excerpt),
 * and location (coordinate pair) kinds — each pulls only fields already in the
 * body.
 *
 * Like `kind` and `summary`, every field here is:
 *
 *   - derived only from data the feed already has in hand,
 *   - presentation metadata only — never written back, never sent to the
 *     resource server, never treated as a manifest field,
 *   - degraded to absent (and the card falls back to the one-line summary)
 *     whenever the body is missing (search hits) or the signal is not present.
 *
 * It deliberately does NOT introduce any new field schema, capability lookup,
 * or backend read. When the public read contract grows a typed `field.type` /
 * `field_capabilities` consumer, this heuristic extraction is the seam that a
 * declared-schema dispatch would replace.
 */
import { formatReadTime, readStoredTime } from "../time/date-words.ts";
import { parseTimestampValue } from "../time/timestamp.ts";
import {
  type DeclaredFieldRoles,
  EMPTY_DECLARED_FIELD_ROLES,
  type FieldRole,
  fieldForRole,
  hasDeclaredRoles,
} from "./declared-field-roles.ts";
import { attachmentsText, type DeclaredAttachment } from "./attachments-text.ts";
import { humanizeFieldLabel } from "./field-label.ts";
import { formatDeclaredAmount } from "./record-format.ts";
import type { DeclaredFieldTypes, PreviewKind } from "./record-kind.ts";
import { formattedRecordExcerpt, recordTextMediaType } from "./formatted-text-signs.ts";
import { humanRecordTitle, humanTitleText, isPageCode } from "./record-text.ts";
import { declaredActorValues, declaredReadingAuthor, readingAuthorLabel, type ReadingAuthor } from "./reading-author.ts";

export { humanRecordTitle } from "./record-text.ts";

/** One humanized key/value row of the honest generic card (design.md §5.4). */
export interface GenericField {
  /** Humanized display label (`net_pay` → "Net pay"). LABEL-only, never a type/role signal. */
  label: string;
  /** Stable raw field key, for keys and copy-the-raw-key affordances. */
  name: string;
  /** Compact, display-ready value string. */
  value: string;
}

/**
 * A small, presentation-only structured read of a record body. Every field is
 * optional: the renderer shows what is present and falls back to the one-line
 * summary for whatever is absent. `kind` mirrors the row's classified kind so
 * the card layout can be chosen without re-deriving it.
 */
export interface RecordPreview {
  /**
   * Formatted amount for money rows, e.g. "-$12.45". Builders assign this
   * directly from an optional extraction (`amt?.text`); "present but
   * `undefined`" and "absent" are the same honest "no amount" to every
   * consumer (all read it via `?.`/truthiness), so the type says so.
   */
  amount?: string | undefined;
  /** True when the amount is a credit / positive value (tints the card). */
  amountPositive?: boolean | undefined;
  /** False for a bare amount whose schema declares no monetary unit. */
  amountHasCurrency?: boolean;
  /** The author named by classes in the manifest. Null means a declaration names nobody. */
  declaredAuthor?: ReadingAuthor | null;
  /** Original actor text for the role filter when a declared author replaces the visible label. */
  actorFilterValue?: string | undefined;
  /** Sender / author for message rows. */
  author?: string | undefined;
  /** Names or count of files, only from manifest-declared attachment fields. */
  attachments?: string | undefined;
  /** Whether this attachment-bearing record also has text in a declared title or body field. */
  hasDeclaredText?: boolean;
  /** Secondary body text: message content, memo, location, description. */
  body?: string | undefined;
  /** Formatted coordinate pair for location rows, e.g. "37.7749, -122.4194". */
  coordinates?: string;
  /** A declared event instant preserved for local date/time presentation. */
  eventAt?: string;
  /** Pre-formatted time-of-day or range for event rows, e.g. "2:00 PM". */
  eventTime?: string | undefined;
  /**
   * The honest generic key/value table (design.md §5.4): humanized declared
   * fields, present ONLY on the `generic` kind. It is NOT a guessed card — it
   * shows the record's fields as a readable table, never inferring a
   * message/money/photo shape from field or stream names. Other kinds leave
   * this absent (they carry their typed slots instead).
   */
  fields?: readonly GenericField[] | undefined;
  kind: PreviewKind;
  /** Optional title fallback facts projected only from declared roles. */
  titleFallback?: { readonly actor?: string; readonly bodyFirstLine?: string; readonly titleRoleDeclared: boolean };
  /**
   * Labelled stat chips for activity rows, e.g. `[{value:"5.2 km",label:"distance"}]`.
   * Already formatted for display; the renderer lays them out as a stat strip.
   */
  stats?: readonly { label: string; value: string }[];
  /** Primary line: subject, title, payee, event name, …. */
  title?: string | undefined;
  /** Lossless title inputs for rows that clip by lines, not char counts. */
  rowTitle?: string | undefined;
  rowTitleFields?: Readonly<Record<string, string>> | undefined;
  rowBodyFirstLine?: string | undefined;
}

type RecordData = Record<string, unknown>;

function str(v: unknown, max: number): string | undefined {
  if (v === null || v === undefined) {
    return;
  }
  const s = (typeof v === "string" ? v : JSON.stringify(v)).replace(/\s+/g, " ").trim();
  if (!s) {
    return;
  }
  if (s.length <= max) return s;
  // Keep the existing length bound without cutting one displayed character
  // (including a surrogate pair, combining mark or joined emoji) in half.
  let end = 0;
  for (const { index, segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)) {
    if (index + segment.length > max - 1) break;
    end = index + segment.length;
  }
  return `${s.slice(0, end)}…`;
}

// Neutral number formatting for an amount-ROLE field that declares no currency TYPE.
// Use the caller’s language, keeping en-US as the default.
const NUMBER_FMT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });

/**
 * Format the value of a SPECIFIC declared-amount field (the field carrying the
 * declared `amount` role). The field's declared TYPE (e.g. `currency`,
 * `currency_milliunits`) is the ONLY gate for currency formatting + minor/milli
 * scaling. Absent a declared currency type, the value is rendered as a NEUTRAL
 * number — no `$`, no magnitude-guessed ÷100/÷1000 scaling (the SLVP honesty rule:
 * an amount-ROLE field places the number in the amount slot, but only a declared
 * currency TYPE makes it money; otherwise it is shown as the plain number it is).
 * Returns null when the field is neither a declared amount nor a finite number.
 */
function extractAmountForField(
  data: RecordData,
  field: string,
  fieldTypes: DeclaredFieldTypes | null | undefined,
  language: string
): { text: string; positive: boolean } | null {
  const v = data[field];
  const declared = formatDeclaredAmount(v, fieldTypes?.[field], data, language);
  if (declared) {
    return declared;
  }
  if (typeof v !== "number" || !Number.isFinite(v)) {
    return null;
  }
  // No declared currency type → neutral number, NOT dollars and NOT magnitude-scaled.
  // The old `Math.abs(v) > 10_000 ? v / 1000 : v` heuristic mis-rendered a real
  // $12,001 as "$12.00"; it is deleted. `positive` still tints the slot by sign.
  return { positive: v >= 0, text: formatNeutralNumber(v, language) };
}

/** Render a number as a neutral, locale-grouped string (e.g. `12001` → "12,001"). */
function formatNeutralNumber(n: number, language: string): string {
  return (language === "en-US" ? NUMBER_FMT : new Intl.NumberFormat(language, { maximumFractionDigits: 4 })).format(n);
}

// NOTE: the field-name role heuristic lists (TITLE_FIELDS / BODY_FIELDS / etc.) were
// REMOVED in the end-review fix. The SLVP render path no longer guesses a slot
// from field names: a typed slot is filled ONLY from a manifest-DECLARED role, and an
// undeclared record (or undeclared slot) renders the honest generic key/value card.

// A pure record-IDENTIFIER field — the record key / foreign keys / uuids. These are
// keys, not human content, so the honest generic card omits them: an `id`/`*_id`/`uuid`
// must NEVER become a row's primary line (the live `Id: <uuid>` attachments wall). This
// is value-ROLE filtering of an identifier (like the empty-collection de-noising below),
// NOT field-name guessing of MEANING — it never promotes anything, it only drops keys.
const IDENTIFIER_FIELD_RE = /^(?:id|uuid|guid)$|[_-](?:id|uuid|guid)$|(?:Id|ID|Uuid|UUID|Guid|GUID)$/;

// Maximum chars for a generic value cell before truncation.
const GENERIC_VALUE_MAX = 120;
// How many key/value rows the generic card surfaces. The full table lives in
// the inspector; the card/feed-row sees a readable head, not the whole body.
const GENERIC_CARD_FIELD_CAP = 6;

/**
 * The declared-ROLE value for a card slot. When the manifest declares which field
 * fills `role`, that field's value is used (a declaration, NEVER a guess); otherwise
 * `undefined` and the slot stays absent (the caller does NOT fall back to a field-name
 * guess — that is the whole point). This is the one consumption point through which
 * the live `x_pdpp_role` vocabulary (the assembler populates `DeclaredFieldRoles` from
 * `field_capabilities[].role`) renders typed cards with ZERO further client change.
 */
function roleValue(
  data: RecordData,
  roles: DeclaredFieldRoles | undefined,
  role: FieldRole,
  max: number
): string | undefined {
  if (!roles) {
    return;
  }
  const field = fieldForRole(roles, role);
  return field ? str(data[field], max) : undefined;
}

/** Compact a single field value for a generic key/value cell. */
function genericValue(v: unknown): string | undefined {
  if (v === null || v === undefined) {
    return;
  }
  if (typeof v === "boolean") {
    return v ? "true" : "false";
  }
  if (typeof v === "number") {
    return Number.isFinite(v) ? String(v) : undefined;
  }
  // De-noise EMPTY collections (e.g. `cc: []`, `tool_calls: {}`): an empty array/object
  // carries no information, so it must not pollute the generic key/value table (it was
  // surfacing as `Cc: []`). This is value-SHAPE readability filtering of honest declared
  // data — NOT title promotion or field-name guessing (record-presentation gate).
  if (Array.isArray(v) && v.length === 0) {
    return;
  }
  if (typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 0) {
    return;
  }
  return str(v, GENERIC_VALUE_MAX);
}

// 24h or 12h clock fragment in the supplied language; keep the UTC frame.
/**
 * Format the time value of the DECLARED `event-time` field. Never guesses the time
 * from `start`/`end`/`when` field names (end-review P0: event time is the
 * declared event-time role, not a name guess). Returns undefined when the field is
 * not a readable date-time.
 */
function extractEventTimeFromField(data: RecordData, field: string, language: string): string | undefined {
  const v = data[field];
  const time = readStoredTime(typeof v === "string" || typeof v === "number" ? v : null);
  if (time.kind === "instant" || time.kind === "wall-time") return formatReadTime(time, "UTC", language);
  return undefined;
}

function buildMoneyPreview(
  data: RecordData,
  fieldTypes: DeclaredFieldTypes | null | undefined,
  roles: DeclaredFieldRoles,
  language: string
): RecordPreview | null {
  // The amount SLOT is filled by a declared `amount` ROLE — never because a field
  // is currency-TYPED (review constraint #3: a currency does not become the amount
  // because it is currency). TYPE then gates the FORMATTING of that declared field.
  const amountField = roles ? fieldForRole(roles, "amount") : undefined;
  const amt = amountField ? extractAmountForField(data, amountField, fieldTypes, language) : undefined;
  // Title/body come from declared roles only (this builder runs only once a role is
  // declared; no field-name guess for the typed slots — the generic fallback handles
  // undeclared records).
  const title = roleValue(data, roles, "primary-title", 60);
  const body = roleValue(data, roles, "secondary", 60);
  const author = roleValue(data, roles, "actor", 32);
  if (!(amt || title)) {
    return null;
  }
  return {
    amount: amt?.text,
    amountHasCurrency: Boolean(amountField && formatDeclaredAmount(data[amountField], fieldTypes?.[amountField], data, language)),
    amountPositive: amt?.positive,
    ...(author ? { author } : {}),
    body: body && body !== title ? body : undefined,
    kind: "money",
    title,
  };
}

// The role-backed typed builders fill EVERY slot from a DECLARED role only — no
// `?? firstString(...)` heuristic fallback for undeclared slots (end-review P0:
// a partial declaration must not re-enable field-name guessing for the rest of the
// card). A slot with no declared role stays absent; the generic key/value table (via
// buildGenericPreview's `fields`) still shows the undeclared fields. When a builder
// can form no meaningful role-backed slot, it returns null and the dispatcher falls
// to the honest generic card.

function buildMessagePreview(data: RecordData, roles?: DeclaredFieldRoles): RecordPreview | null {
  const author = roleValue(data, roles, "actor", 32);
  const title = roleValue(data, roles, "primary-title", 80);
  const body = roleValue(data, roles, "secondary", 220);
  if (!(author || body || title)) {
    return null;
  }
  return { author, body, kind: "message", title };
}

function buildEventPreview(data: RecordData, roles: DeclaredFieldRoles | undefined, language: string): RecordPreview | null {
  const titleField = roles ? fieldForRole(roles, "primary-title") : undefined;
  const title = roleValue(data, roles, "primary-title", 80);
  // Event time only from the declared `event-time` field — never guessed from
  // `start`/`end`/etc.
  const eventTimeField = roles ? fieldForRole(roles, "event-time") : undefined;
  const eventTime = eventTimeField ? extractEventTimeFromField(data, eventTimeField, language) : undefined;
  const body = roleValue(data, roles, "secondary", 80);
  const author = roleValue(data, roles, "actor", 32);
  if (!(title || eventTime)) {
    return null;
  }
  // A declared-but-EMPTY primary-title (e.g. a codex/messages record whose
  // `content` is blank but which has an event-time, so it stayed kind=event) must
  // render the honest "(no content)" placeholder — NOT fall through title-less to
  // the row's identity-key fallback (the bare-UUID rows). Mirror the message path's
  // emptyDeclaredContentPreview placeholder. (event-time on `messages` is a broad
  // convention across 7 connectors, so the empty-content case is handled HERE, not
  // by re-authoring every manifest.)
  if (!title && titleField) {
    const placeholder = `(no ${humanizeFieldLabel(titleField).toLowerCase()})`;
    return { ...(author ? { author } : {}), body, eventTime, kind: "event", title: placeholder };
  }
  return { ...(author ? { author } : {}), body, eventTime, kind: "event", title };
}

function buildTitledPreview(data: RecordData, roles?: DeclaredFieldRoles): RecordPreview | null {
  const title = roleValue(data, roles, "primary-title", 90);
  const body = roleValue(data, roles, "secondary", 160);
  // A declared `actor` surfaces even on a titled card — it is honest declared content
  // (the author/attribution), so a role-authored stream that declares an actor but is
  // NOT a message-typed stream (e.g. chatgpt/messages, which is `titled` now that the
  // overbroad actor→message rule is gone) still shows its author. No actor → absent.
  const author = roleValue(data, roles, "actor", 32);
  if (!title) {
    return null;
  }
  return { author, body: body && body !== title ? body : undefined, kind: "titled", title };
}

/**
 * Build the HONEST GENERIC card (design.md §5.4) for an undeclared record: a
 * readable key/value table of the record's declared fields with humanized
 * labels — NEVER a guessed message/money/photo card. This is the
 * reference-honest path for any record whose roles are undeclared and whose
 * shape no heuristic confidently classified. Prior art: Datadog renders
 * arbitrary structured logs as a generic key/value attribute table; Google My
 * Activity / GitHub render heterogeneous items through a generic base-schema.
 *
 * It consumes `DeclaredFieldRoles` FIRST: if a manifest declares a title /
 * body, the card surfaces them as `title`/`body` (the typed-slot seam working
 * for the generic kind too); the remaining fields fill the humanized key/value
 * table. With NO declared roles (today's universal case) every field goes to
 * the table and nothing is promoted to a title — two same-type fields stay in
 * the table because there is no honest way to say which is the title.
 */
/**
 * A declared stream (has x_pdpp_role) whose declared content fields (title AND
 * body) are BOTH empty for this record — e.g. a gmail/messages row whose
 * `subject`/`snippet` were not collected. It renders a minimal honest placeholder
 * from the declared title field's NAME (e.g. "(no subject)") plus any declared
 * actor — it must NEVER fall through to dumping the record's UNDECLARED operational
 * metadata (labels, is_seen, is_draft, flags) as a key/value wall, which reads as a
 * dev console. (SLVP honesty: declared-but-empty ≠ "show me everything else".)
 */
function emptyDeclaredContentPreview(data: RecordData, roles: DeclaredFieldRoles): RecordPreview | null {
  const author = roleValue(data, roles, "actor", 32);
  const titleField = fieldForRole(roles, "primary-title");
  const placeholder = titleField ? `(no ${humanizeFieldLabel(titleField).toLowerCase()})` : undefined;
  if (!(placeholder || author)) {
    return null;
  }
  return { author, kind: "generic", title: placeholder };
}

/**
 * The honest-generic key/value table: the record's humanized fields, EXCLUDING
 * the role-promoted title/body (`promoted`) and pure identifier fields (id/*_id/
 * uuid — record keys, not human content). Capped at `GENERIC_CARD_FIELD_CAP`.
 */
function humanizedGenericFields(data: RecordData, promoted: ReadonlySet<string>, fieldTypes: DeclaredFieldTypes | null | undefined, language: string): GenericField[] {
  const fields: GenericField[] = [];
  for (const [name, raw] of Object.entries(data)) {
    if (promoted.has(name) || fields.length >= GENERIC_CARD_FIELD_CAP || IDENTIFIER_FIELD_RE.test(name)) {
      continue;
    }
    const value = formatDeclaredAmount(raw, fieldTypes?.[name], data, language)?.text ?? genericValue(raw);
    if (value === undefined) {
      continue;
    }
    fields.push({ label: humanizeFieldLabel(name), name, value });
  }
  return fields;
}

function buildGenericPreview(data: RecordData, roles: DeclaredFieldRoles, fieldTypes: DeclaredFieldTypes | null | undefined, language: string): RecordPreview | null {
  // Declared roles only — NEVER the field-name heuristic. An undeclared generic
  // record must not borrow the typed builders' name lists, or it would guess a
  // title the way the heuristic does. With no declaration, title/body stay absent.
  const title = roleValue(data, roles, "primary-title", 90);
  const body = roleValue(data, roles, "secondary", 160);
  const promoted = new Set<string>();
  if (roles) {
    const titleField = fieldForRole(roles, "primary-title");
    const bodyField = fieldForRole(roles, "secondary");
    if (title && titleField) {
      promoted.add(titleField);
    }
    if (body && bodyField) {
      promoted.add(bodyField);
    }
  }
  // EMPTY-DECLARED-CONTENT GUARD (extracted): a declared stream whose title AND
  // body are empty for THIS record renders a minimal honest placeholder, never the
  // undeclared operational-field dump. See `emptyDeclaredContentPreview`.
  if (roles !== undefined && hasDeclaredRoles(roles) && !(title || body)) {
    return emptyDeclaredContentPreview(data, roles);
  }
  const fields = humanizedGenericFields(data, promoted, fieldTypes, language);
  if (!(title || body || fields.length > 0)) {
    return null;
  }
  return {
    body: body && body !== title ? body : undefined,
    fields: fields.length > 0 ? fields : undefined,
    kind: "generic",
    title,
  };
}

/**
 * Build the kind-specific preview for a feed row.
 *
 * `data` is the record body when the lens has it (recency / time-range) and
 * `null` for search hits, which carry only a snippet.
 *
 * `fieldTypes` is the optional declared presentation-type map for the stream
 * (`field_capabilities[].type`, sourced from the manifest). Typed and generic
 * cards honor declared monetary units without inferring units from magnitude.
 *
 * `roles` is the optional declared presentation-ROLE map (`DeclaredFieldRoles`,
 * design.md §5.2). Every builder consults it BEFORE its last-resort field-name
 * heuristic, so a manifest-declared title/body/actor wins by declaration. It
 * defaults to empty for a stream that declares no roles (the `x_pdpp_role`
 * vocabulary is live, but most streams declare nothing), which is exactly why
 * undeclared records take the honest generic key/value card rather than a
 * guessed typed card.
 *
 * For a `generic` kind this now returns the honest key/value card instead of
 * null; the card renderer shows a readable table, never the one-line summary's
 * guessed shape. Returns null only when there is no body.
 */
export function buildRecordPreview(
  kind: PreviewKind,
  data: RecordData | null,
  fieldTypes?: DeclaredFieldTypes | null,
  roles: DeclaredFieldRoles = EMPTY_DECLARED_FIELD_ROLES,
  attachments: readonly DeclaredAttachment[] = [],
  language = "en-US",
  properties?: Readonly<Record<string, unknown>>,
): RecordPreview | null {
  if (!data) return null;
  const readable = Object.fromEntries(Object.entries(data).filter(([name, value]) => !isPageCode(value, properties?.[name])));
  const bodyField = fieldForRole(roles, "secondary");
  if (bodyField && typeof readable[bodyField] === "string") {
    readable[bodyField] = formattedRecordExcerpt(readable[bodyField], recordTextMediaType(properties?.[bodyField]));
  }
  const actorField = fieldForRole(roles, "actor");
  const actorSchema = actorField ? properties?.[actorField] : undefined;
  const rawActor = actorField ? readable[actorField] : undefined;
  const preview = buildDeclaredPreview(kind, readable, fieldTypes, roles, language);
  if (preview && actorSchema && typeof actorSchema === "object" && "x_pdpp_actor_values" in actorSchema) {
    const by = typeof rawActor === "string"
      ? declaredReadingAuthor(declaredActorValues(actorSchema.x_pdpp_actor_values), rawActor)
      : null;
    preview.actorFilterValue = preview.author;
    preview.declaredAuthor = by;
    preview.author = by && by.who !== "service" ? readingAuthorLabel(by, "") : undefined;
  }
  const files = attachmentsText(data, attachments);
  // Inspect the whole declared value, before first-line truncation or title screening.
  const hasDeclaredText = files ? (["primary-title", "secondary"] as const).some((role) => {
    const field = fieldForRole(roles, role);
    const value = field === undefined ? undefined : readable[field];
    return typeof value === "string" && value.trim() !== "";
  }) : undefined;
  if (preview) attachRowTitleCopy(preview, readable, roles, bodyField, files, hasDeclaredText);
  if (!files) return preview;
  return { ...(preview ?? { kind }), attachments: files, hasDeclaredText: Boolean(hasDeclaredText) };
}

const MESSAGE_ROLE_WORDS = new Set(["assistant", "system", "tool", "user"]);
const SPACED_HEX_ID = /^(?=[\da-f ]*\d)(?=(?: *[\da-f]){12})[\da-f]+(?: +[\da-f]+)+$/iu;

/**
 * Attach at most one longer title copy: the one the row will actually read.
 * Rows cut titles by lines in CSS; this bound only keeps the payload small and
 * is far past three phone lines. The winner is chosen with the same screening
 * and precedence the console applies (named title, then the first human
 * title-like field, then files, then body/actor), so a copy the row would
 * never read — or a second copy of the same text — never ships. A longer copy
 * whose full text is rejected (a link past the compact cut) attaches nothing:
 * the compact text already names the row. No copy when the compact text is whole.
 */
function attachRowTitleCopy(
  preview: RecordPreview,
  readable: RecordData,
  roles: DeclaredFieldRoles,
  bodyField: string | undefined,
  files: string | undefined,
  hasDeclaredText: boolean | undefined,
): void {
  const ROW_TITLE_MAX = 400;
  const titleField = fieldForRole(roles, "primary-title");
  const titleValue = titleField ? readable[titleField] : undefined;
  const fullTitle = typeof titleValue === "string" ? str(titleValue, ROW_TITLE_MAX) : undefined;
  if (humanTitleText(fullTitle, false, ROW_TITLE_MAX) || humanTitleText(preview.title, false, ROW_TITLE_MAX)) {
    if (fullTitle && humanTitleText(fullTitle, false, ROW_TITLE_MAX) && fullTitle.length > (preview.title?.length ?? 0)) {
      preview.rowTitle = fullTitle;
    }
    return;
  }
  for (const name of ["title", "subject", "name", "description"]) {
    const field = preview.fields?.find(candidate => candidate.name.toLowerCase() === name);
    if (!field) continue;
    const value = readable[field.name];
    const full = typeof value === "string" ? str(value, ROW_TITLE_MAX) : undefined;
    const fullText = humanTitleText(full, true, ROW_TITLE_MAX);
    if (fullText || humanTitleText(field.value, true, ROW_TITLE_MAX)) {
      if (fullText && full && full.length > field.value.length) preview.rowTitleFields = { [field.name]: full };
      return;
    }
  }
  if (hasDeclaredText === false && files) return;
  const fallback = preview.titleFallback;
  const declared = preview.declaredAuthor;
  const legacyActor = declared === undefined && fallback?.actor &&
    !MESSAGE_ROLE_WORDS.has(fallback.actor.trim().toLowerCase()) ? fallback.actor : undefined;
  const fallbackActor = declared && declared.who !== "service" ? readingAuthorLabel(declared, "") : legacyActor;
  const actor = fallbackActor && !/[@<>]/u.test(fallbackActor) && !HIDDEN_MARK.test(fallbackActor) &&
    !SPACED_HEX_ID.test(fallbackActor) ? humanTitleText(fallbackActor, true) : undefined;
  if (fallback?.titleRoleDeclared && actor) return;
  const body = bodyField ? readable[bodyField] : undefined;
  const firstLine = typeof body === "string" ? str(body.split(/\r?\n/u, 1)[0], ROW_TITLE_MAX) : undefined;
  const compactLine = fallback ? fallback.bodyFirstLine : preview.body?.split(/\r?\n/u, 1)[0];
  if (firstLine && humanTitleText(firstLine, true, ROW_TITLE_MAX) && firstLine.length > (compactLine?.length ?? 0)) {
    preview.rowBodyFirstLine = firstLine;
  }
}
function buildDeclaredPreview(
  kind: PreviewKind,
  data: RecordData | null,
  fieldTypes: DeclaredFieldTypes | null | undefined,
  roles: DeclaredFieldRoles,
  language: string,
): RecordPreview | null {
  if (!data) {
    return null;
  }
  // THE SLVP HONESTY GATE (design.md §5.4; end-review P0): a TYPED card slot
  // (title / body / actor / amount / media) renders ONLY from a manifest-DECLARED
  // role. When a stream declares NO roles, render the honest generic key/value card
  // REGARDLESS of the heuristic `kind` — a stream named `messages`/`transactions`/
  // `repositories` must NOT be guessed into a typed message/money/titled card from
  // its field/stream names. The heuristic `kind` only chooses WHICH typed builder
  // dispatches AFTER a declaration exists; with no declaration there is no typed card.
  if (!hasDeclaredRoles(roles)) {
    return buildGenericPreview(data, roles, fieldTypes, language);
  }
  // Roles are declared → a role-backed typed card. EVERY slot is filled from a
  // declared role only (the typed builders no longer guess undeclared slots from
  // field names — end-review P0: a partial declaration must not re-enable the
  // heuristic). reader / location / activity have no role-backed form, so they
  // render the honest generic card rather than guessing stats/coordinates/body. If a
  // role-backed builder can form no meaningful slot, fall to the generic card (never
  // drop the record).
  const preview = buildRoleBackedPreview(kind, data, fieldTypes, roles, language) ?? buildGenericPreview(data, roles, fieldTypes, language);
  // Leave the title decision to the display surface; preserve a safe fallback from declared roles.
  if (!preview) return preview;

  const eventField = fieldForRole(roles, "event-time");
  const rawEvent = eventField ? data[eventField] : undefined;
  const event = typeof rawEvent === "string" ? parseTimestampValue(rawEvent) : null;
  const withTime = event && event.kind !== "calendar-date" ? { ...preview, eventAt: event.dateTime } : preview;
  const actorField = fieldForRole(roles, "actor");
  const bodyField = fieldForRole(roles, "secondary");
  const actor = actorDisplayName(actorField ? data[actorField] : undefined);
  const rawBody = bodyField ? data[bodyField] : undefined;
  const firstLine = typeof rawBody === "string" ? str(rawBody.split(/\r?\n/u, 1)[0], 120) : undefined;
  if (!actor && typeof rawBody !== "string") return withTime;
  return {
    ...withTime,
    titleFallback: {
      ...(actor ? { actor } : {}),
      ...(typeof rawBody === "string" ? { bodyFirstLine: firstLine ?? "" } : {}),
      titleRoleDeclared: Boolean(fieldForRole(roles, "primary-title")),
    },
  };
}

const NAMED_MAILBOX = /^([^<>@]+)\s*<[^<>@\s]+@[^<>@\s]+>$/u;
const ADDRESS_MARK = /[@<>]/u;
// Controls and invisible format marks (bidi overrides, zero-width, BOM) can disguise a name.
const HIDDEN_MARK = /[\p{Cc}\p{Cf}]/u;
// An id split by spaces ("550e8400 e29b 41d4 a716") is all hex, has a digit and is id-length;
// short mixed labels such as "B2B B2C" or "Team 42" stay names.
const ID_PART_RE = /^[0-9a-f]+$/iu;
const SPACED_ID_MIN_HEX = 12;

function isNotADisplayName(name: string): boolean {
  if (ADDRESS_MARK.test(name) || HIDDEN_MARK.test(name)) return true;
  if (!/\p{L}/u.test(name)) return true;
  const parts = name.split(/\s+/u);
  const hex = parts.join("");
  return parts.length > 1 && parts.every((part) => ID_PART_RE.test(part)) && /\d/u.test(hex) && hex.length >= SPACED_ID_MIN_HEX;
}

function actorDisplayName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const input = value.trim();
  const mailbox = NAMED_MAILBOX.exec(input);
  const name = (mailbox?.[1] ?? input).trim().replace(/^"|"$/gu, "").trim();
  if (!name || isNotADisplayName(name)) return undefined;
  return str(name, 80);
}

function buildRoleBackedPreview(
  kind: PreviewKind,
  data: RecordData,
  fieldTypes: DeclaredFieldTypes | null | undefined,
  roles: DeclaredFieldRoles,
  language: string
): RecordPreview | null {
  switch (kind) {
    case "money":
      return buildMoneyPreview(data, fieldTypes, roles, language);
    case "message":
      return buildMessagePreview(data, roles);
    case "event":
      return buildEventPreview(data, roles, language);
    case "titled":
      return buildTitledPreview(data, roles);
    default:
      // activity / reader / location / generic: no role-backed typed form → generic.
      return null;
  }
}

// ─── Row-primary / row-secondary projection (W1: content-first rows) ──────────
//
// The Explore FEED ROW shows a single primary content line + a quieter secondary
// snippet. Both are projected from the SAME honest `RecordPreview` the card and
// inspector consume — so a row is never richer (or more guessed) than the card.
//
// THE RL1 HONESTY BOUNDARY (plan 2026-06-22 RL1): the row primary is derived in a
// STRICT source order, all of which is already-honest preview content:
//   1. declared role-backed slots — primary-title, then body/secondary, then the
//      formatted amount, then the actor (whichever the record's DECLARED roles
//      filled; `buildRecordPreview` only fills these from a manifest declaration);
//   2. else the first HONEST GENERIC field — a humanized "label: value" pair pulled
//      from a field the record actually DECLARES (`preview.fields[0]`), never a
//      field-name guess (the generic card promotes nothing to a title without a role);
//   3. else a neutral generic fallback supplied by the caller (the record id / "Record").
//
// It MUST NEVER fall back to a connector-specific stream name, a record-kind noun,
// a timeline-summary, or `entry.summary` — those are the forbidden inference paths.
// (A search-hit snippet, which is real matched record text, is handled by the caller
// and passed in as `fallback` when there is no body-backed preview.)

/** Compact a generic key/value field into a single readable "Label: value" line. */
function genericFieldLine(field: GenericField): string {
  return `${field.label}: ${field.value}`;
}

/**
 * The honest ROW-PRIMARY content line for a feed row, in the RL1 source order.
 *
 * `preview` is the record's `buildRecordPreview` output (honest, declared-roles-only
 * for typed slots; declared-fields-only for the generic table) or `null` when the
 * lens holds no body. `fallback` is a NEUTRAL last resort the caller supplies (the
 * record id, or a real search-hit snippet) — NEVER a stream name or timeline summary.
 *
 * Returns the first non-empty source in order; falls to `fallback` only when the
 * preview yields no declared content, and to "Record" only when even `fallback` is empty.
 */
export function rowPrimary(preview: RecordPreview | null, fallback?: string | null): string {
  return humanRecordTitle(preview?.title) ?? humanRecordTitle(fallback ?? undefined) ?? "Record";
}

/**
 * The quieter ROW-SECONDARY snippet that rides alongside the primary — the NEXT
 * honest content slot that is not already the primary, so the row never repeats
 * itself. Same RL1 boundary: only declared preview content (and the generic table's
 * remaining humanized fields), never a stream/kind/summary inference.
 *
 * Returns `undefined` when there is no distinct secondary content to show.
 */
export function rowSecondary(preview: RecordPreview | null): string | undefined {
  if (!preview) {
    return;
  }
  const primary = rowPrimary(preview);
  // Body, then amount, then author — whichever distinct declared slot is not the primary.
  for (const slot of [preview.body, preview.amount, preview.author]) {
    if (slot && slot !== primary) {
      return slot;
    }
  }
  // Generic table: the remaining humanized fields (skip whichever became the primary).
  const fields = preview.fields ?? [];
  const rest: string[] = [];
  for (const field of fields) {
    const line = genericFieldLine(field);
    if (line === primary) {
      continue;
    }
    rest.push(line);
    if (rest.length >= 2) {
      break;
    }
  }
  return rest.length > 0 ? rest.join(" · ") : undefined;
}
