// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

/**
 * The consent screen — the page an owner uses to decide what an app may read.
 *
 * Built from the REAL `@pdpp/brand-react` components (IcButton, IcInput,
 * Endorse) so there is zero drift by construction: this renders
 * the actual component modules the console's `/sources` and `/explore` pages
 * render, not a transcription of their output. `consent-screen.module.css`
 * supplies ONLY the structural rules those components have no equivalent for
 * (the sticky decision rail, the two-column grid, the mobile bottom-bar
 * collapse) — every value in it is a var(--token) reference into the same
 * tokens those components already use.
 *
 * Every fact on this page comes from the authorization server's consent
 * challenge (`ConsentScreenModel`). This component owns the SENTENCES; the
 * server owns the FACTS. Where only the server can know whether a statement
 * is true — what the client said its purpose was, whether it made a retention
 * promise — the statement itself arrives in the model and is rendered as-is.
 *
 * Connector marks use the resolved connector identity and optional icon from
 * the server. Source IDs and opaque grant-selection values remain separate.
 * Older servers without display identity get ConnectorMark's letter tile, as on every other page.
 *
 * Per owner feedback rounds 1-4 (2026-09-02): arbitrary grant expiry with
 * quick-fill chips, three trust tiers, keyboard-navigable search, inline field
 * disclosure, a sticky decision rail with duration folded in, real platform
 * icons, and two distinct date axes (grant validity vs per-stream data range).
 */

import { ApprovingAsLine, NotYouForm, useNotYou } from "./approving-as.tsx";
import { SourceName } from "../source-name.tsx";
import { grantExpiryDateBounds, resolveGrantExpiry } from "pdpp-reference-implementation/hosted-mcp-grant-expiry";
import {
  approvalAllowed,
  approvalRefused,
  approvalCopies,
  approvalHeldDataLabel,
  connectionAccountLabels,
  approvalPurpose,
  approvalRenewalNote,
  approvalAccessMode,
  approvalDuration,
  approvalEndSentence,
  HOSTED_SINGLE_USE_TTL_MS,
  approvalHeadline,
  approvalHeadlineName,
  approvalReviewHeadline,
  approvalSentenceName,
  approvalLabels,
  approvalCheckDates,
  approvalConfirmFirst,
  approvalConfirmation,
  approvalPickerNeedsSource,
  approvalBarPinned,
  approvalDurationChoiceLength,
  approvalChooseEndDate,
  approvalCustomEndLine,
  approvalDateFacts,
  approvalDurationChoiceLabels,
  approvalEndDateLabel,
  approvalEndDateLabelUtc,
  approvalBrowserZone,
  approvalEndDayPrefill,
  approvalEndOfDay,
  approvalPickerNote,
  approvalServerPlace,
  approvalZoneChanged,
  approvalIdentity,
  approvalReviewNote,
  approvalSummaryLine,
  approvalSubmissionInterrupted,
  approvalTryAgainFromApp,
  recordIdentifierDisclosure,
  approvalSourceCount,
  approvalSourceMatches,
  approvalSourceSearchFrom,
  approvalSourceWords,
  approvalNothingCopied,
  approvalTypeCount,
  groupApprovalSources,
} from "@pdpp/display";
import { approvalFoot, approvalSections } from "../../../../../reference-implementation/vendor/display/src/identity/approval-words.ts";
import { approvalAccountRowName, approvalHiddenTickedSummary, approvalServiceGroupKey, approvalTypePreview, approvalTypePreviewParts } from "../../../../../reference-implementation/vendor/display/src/identity/approval-sources.ts";
import { BrandMark, IcInput, Monogram } from "@pdpp/brand-react";
import { TaskPage, TechnicalDisclosure } from "@/app/(console)/components/page-kinds.tsx";
import { RowGroup } from "@/app/(console)/components/row.tsx";
import { StateMark } from "@/app/(console)/components/state-mark.tsx";
import { Check } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, Fragment } from "react";
import { formatCount } from "@pdpp/display/plain-words";
import { humanDate, limitSummary } from "./limit-summary.ts";
import { usePersonDate } from "@/app/(console)/history/person-date-context.tsx";
import { OpenExternalLink } from "@/app/(console)/components/open-external-link.tsx";
import { CalendarDateInput } from "@/app/(console)/history/calendar-date-input.tsx";
import { PICK_FIELD, PICK_FORM_ID, pickerSources, selectionFromFields } from "./consent-form-decision.ts";
import { ordinaryListsChosen, technicalListLabel, technicalLists, withBulkChoice } from "./consent-stream-presentation.ts";
import { ConnectorMark } from "@/app/(console)/components/connector-mark.tsx";
import styles from "./consent-screen.module.css";

/** The review's own form, so the tick (drawn at the end of the page) posts with it. */
const REVIEW_FORM_ID = "console-approval-review";
import type {
  ConsentActionResult,
  ConsentDecision,
  ConsentReviewFacts,
  ConsentScreenModel,
  ConsentSourceModel,
  ConsentStreamModel,
} from "./consent-screen-model.ts";
import { clientPublishedLinks, plainCopy, plainCopyKeepingName } from "./consent-screen-model.ts";
import { Button, buttonClass } from "../../app/(console)/components/button.tsx";
import { PendingButton } from "../../app/(console)/components/pending-button.tsx";

interface SelectionState {
  [sourceId: string]: {
    [streamName: string]: boolean;
  };
}

interface FieldSelectionState {
  [streamId: string]: {
    [fieldName: string]: boolean;
  };
}

/**
 * The server decides what starts checked (`stream.selected`), so a future
 * change to that policy is a server change, not a client one. Today it sends
 * nothing pre-selected: consent is an affirmative act, never a default the
 * owner has to notice and undo.
 */
function initialSelection(sources: readonly ConsentSourceModel[]): SelectionState {
  const state: SelectionState = {};
  for (const source of sources) {
    const streamState: Record<string, boolean> = {};
    for (const stream of source.streams) {
      streamState[stream.name] = stream.selected;
    }
    state[source.id] = streamState;
  }
  return state;
}

// A field picker starts with every manifest field selected. Required fields
// stay checked in the UI and the AS independently adds them back if a forged
// submission omits one; the UI is an honest view of that consent floor, not
// the authority that enforces it.
function initialFieldSelection(sources: readonly ConsentSourceModel[]): FieldSelectionState {
  const state: FieldSelectionState = {};
  for (const source of sources) {
    for (const stream of source.streams) {
      state[stream.id] = Object.fromEntries(stream.fields.map((field) => [field.name, true]));
    }
  }
  return state;
}

// One human format ("Dec 1, 2026") everywhere a date renders as text, so it
// never disagrees with the picker's own browser-native display next to it.
// The <input type="date"> element's `value` stays ISO — that's the HTML
// date-input contract, not a rendering choice. `humanDate` lives with the limit summary.
function exactUtcCutoffSentence(end: string | number, language: string): string {
  const sentence = approvalEndSentence(end, { includeTime: true, language, timeZone: "UTC" });
  return sentence ? `${sentence.slice(0, -1)} UTC.` : "";
}

function prospectiveCutoffSentence(end: string | number, clock: { language: string; now: number; timeZone: string }): string {
  const sentence = approvalEndSentence(end, clock);
  if (!sentence) return "";
  return `If you allow now, access ends ${sentence.slice("Until ".length).replace(/\.$/u, "")}.`;
}


function humanFieldName(name: string): string {
  return name
    .replace(/[_-]+/gu, " ")
    .replace(/\bid\b/giu, "identifier")
    .replace(/\b\w/gu, (letter) => letter.toLocaleUpperCase());
}

function fieldDisplayLabel(field: ConsentStreamModel["fields"][number]): string {
  return plainCopy(field.label || humanFieldName(field.name));
}

function dataRangeSummary(stream: ConsentStreamModel, range: { since: string; until: string }, language: string): string {
  if (!stream.timePhrase) {
    return "";
  }
  if (range.since && range.until) {
    return `Data from ${humanDate(range.since, language)} to ${humanDate(range.until, language)}`;
  }
  if (range.since) {
    return `Data from ${humanDate(range.since, language)} onward`;
  }
  if (range.until) {
    return `Data through ${humanDate(range.until, language)}`;
  }
  return "All dates";
}

function streamLimitSummary(stream: ConsentStreamModel, fields: Record<string, boolean>, language: string, range?: { since: string; until: string }): string {
  return limitSummary({
    selectedFields: stream.fields.filter(field => fields[field.name]).length,
    totalFields: stream.fields.length,
    ...range,
  }, language);
}

/** The app's mark: its approved logo, or a monogram tile. */
function ClientMark({ client }: { client: ConsentScreenModel["client"] }) {
  // A logo shows only when the AS approved it; otherwise the monogram tile, never a broken image for an
  // unverified client or a logo fetch the AS could not approve.
  return client.logo ? (
    <img alt="" className={styles.clientLogo} src={client.logo} />
  ) : (
    <Monogram name={client.name} tinted />
  );
}

/** What this server vouches for about the app. The headline and the identity section both read this, and only this. */
function clientTrustFacts(client: ConsentScreenModel["client"]) {
  return { setUpOnServer: client.trust === "verified", verifiedHost: client.trust === "domain" ? client.domain : null };
}

/** The name the headline may use: none unless this server vouches for the app. Sentences about what the app may do use the same answer. */
function vouchedAppName(client: ConsentScreenModel["client"], checked: boolean): string | null {
  return approvalHeadlineName({ name: client.nameNotice ? null : client.name, ...clientTrustFacts(client), checked });
}

/** The app identity and return address backed by this approval request. */
function WhoIsAsking({ client, purpose, unchecked }: { client: ConsentScreenModel["client"]; purpose?: string; unchecked?: { claimedName: string | null } }) {
  const identity = approvalIdentity({
    // When who is asking was not checked, the only name the page may show is the one the request gave.
    name: unchecked ? unchecked.claimedName : client.nameNotice ? null : client.name,
    clientId: client.id,
    ...clientTrustFacts(client),
    returnHost: client.returnTo,
    checked: !unchecked,
  });
  return (
    <RowGroup label={approvalLabels.identity}>
      <div className={styles.identity} data-approval-identity>
        <p data-approval-claim><bdi>{identity.title}</bdi></p>
        {identity.address ? <p data-approval-address><bdi>{identity.address}</bdi></p> : null}
        {identity.warning ? <p data-approval-warning>{identity.warning}</p> : null}
        {purpose ? <p className="rr-g-second"><bdi>{purpose}</bdi></p> : null}
      </div>
    </RowGroup>
  );
}

function StreamRow({
  continuous,
  formId,
  source,
  stream,
  selected,
  selectedFields,
  searchQuery,
  onToggleField,
  onRemoveLimits,
  onSelectAll,
  onSelectNone,
  onToggle,
  ranges,
  setRange,
}: {
  /** The app keeps reading for as long as it is allowed, not only once. */
  continuous: boolean;
  /** The plain form this kind's tick belongs to, so a browser without scripts can still send it. */
  formId?: string;
  onRemoveLimits: () => void;
  onToggle: () => void;
  onToggleField: (fieldName: string, checked: boolean) => void;
  onSelectAll: () => void;
  onSelectNone: () => void;
  ranges: Record<string, { since: string; until: string }>;
  searchQuery: string;
  selected: boolean;
  selectedFields: Record<string, boolean>;
  setRange: (sourceId: string, streamName: string, key: "since" | "until", value: string) => void;
  source: ConsentSourceModel;
  stream: ConsentStreamModel;
}) {
  const [limiting, setLimiting] = useState(false);
  const [descriptionExpanded, setDescriptionExpanded] = useState(false);
  const [descriptionClamped, setDescriptionClamped] = useState(false);
  const descriptionRef = useRef<HTMLElement>(null);
  const kindSummaryRef = useRef<HTMLDivElement>(null);
  const tickRef = useRef<HTMLInputElement>(null);
  const descriptionButtonRef = useRef<HTMLButtonElement>(null);
  const rangeKey = stream.id;
  const tickId = `consent-${stream.id}-tick`;
  const labelId = `consent-${stream.id}-label`;
  const descriptionId = `consent-${stream.id}-description`;
  const emptyId = `consent-${stream.id}-empty`;
  const describedBy = [stream.sentence ? descriptionId : "", stream.nothingCopied ? emptyId : ""].filter(Boolean).join(" ");
  const sinceInputId = `consent-${stream.id}-since`;
  const untilInputId = `consent-${stream.id}-until`;
  const { language } = usePersonDate();
  const range = ranges[rangeKey] ?? { since: "", until: "" };
  const limits = streamLimitSummary(stream, selectedFields, language, range);
  const hasFieldMatch = Boolean(searchQuery) && stream.fields.some(field => fieldDisplayLabel(field).toLowerCase().includes(searchQuery));
  const showNarrowing = hasFieldMatch || (limiting && (selected || Boolean(limits)));

  useLayoutEffect(() => {
    const description = descriptionRef.current;
    const summary = kindSummaryRef.current;
    if (!description || !summary) return;
    let active = true;
    const measure = () => {
      if (active && summary.clientWidth > 0) {
        // Use the full row so the More button cannot create its own overflow.
        const previousWhiteSpace = description.style.whiteSpace;
        description.style.whiteSpace = "nowrap";
        const clamped = description.scrollWidth > summary.clientWidth;
        description.style.whiteSpace = previousWhiteSpace;
        if (!descriptionExpanded && !clamped && descriptionButtonRef.current === document.activeElement) tickRef.current?.focus();
        setDescriptionClamped(clamped);
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(summary);
    const fonts = document.fonts;
    fonts?.ready.then(measure);
    fonts?.addEventListener("loadingdone", measure);
    return () => { active = false; observer.disconnect(); fonts?.removeEventListener("loadingdone", measure); };
  }, [descriptionExpanded, stream.sentence]);

  return (
    <div className={styles.streamRow}>
      <input
        id={tickId}
        aria-labelledby={labelId}
        aria-describedby={describedBy || undefined}
        checked={selected}
        form={formId}
        name={formId ? PICK_FIELD.stream : undefined}
        onChange={onToggle}
        ref={tickRef}
        type="checkbox"
        value={formId ? stream.id : undefined}
      />
      <div className={styles.streamContent}>
        <div className={styles.kindSummary} data-approval-stream-head ref={kindSummaryRef}>
          <label className={styles.kindLabel} data-approval-stream-name htmlFor={tickId}>
            <span id={labelId}><bdi>{stream.label}</bdi></span>
            {stream.sentence ? <bdi className={styles.kindDescription} data-approval-stream-description data-expanded={descriptionExpanded || undefined} id={descriptionId} ref={descriptionRef}>{plainCopy(stream.sentence)}</bdi> : null}
            {stream.nothingCopied ? <span className={styles.kindDescription} id={emptyId} data-nothing-copied>{approvalNothingCopied}</span> : null}
          </label>
          {descriptionClamped || descriptionExpanded ? <Button tone="link"
            aria-controls={descriptionId}
            aria-expanded={descriptionExpanded}
            className={styles.description} data-approval-stream-more
            onClick={() => {
              // Closing a fitting description removes this button before layout effects run.
              if (descriptionExpanded && !descriptionClamped && descriptionButtonRef.current === document.activeElement) tickRef.current?.focus();
              setDescriptionExpanded(expanded => !expanded);
            }}
            ref={descriptionButtonRef}
            type="button"
          >{descriptionExpanded ? "Less" : "More"}</Button> : null}
        </div>
        {limits ? <p className={styles.limitSummary}>{limits}</p> : null}
        {selected || limits ? (
          <div className={styles.limitActions}>
          <Button tone="link"
            aria-expanded={limiting || hasFieldMatch}
            disabled={hasFieldMatch}
            onClick={() => setLimiting((value) => !value)}
            type="button"
          >
            {limits ? "Change limits" : "Limit fields or dates"}
          </Button>
          {limits ? <><span aria-hidden="true">·</span><Button tone="link" onClick={onRemoveLimits}>Remove limits</Button></> : null}
          </div>
        ) : null}
        {showNarrowing && (
          <div className={styles.narrow}>
            <div className={styles.narrowBody}>
              {stream.timePhrase ? (
                <div className={styles.streamRange}>
                  {stream.timeMeaning ? <p className={styles.timeMeaning}>Dates use: <bdi>{stream.timeMeaning}</bdi></p> : null}
                  {range.since || range.until ? (
                    <span className="pdpp-caption">{dataRangeSummary(stream, range, language)}</span>
                  ) : null}

                  <div><label className="pdpp-caption" htmlFor={sinceInputId}>
                    From
                  </label>
                  <CalendarDateInput
                    aria-label={`${stream.timePhrase} since`}
                    className={styles.dateInput}
                    id={sinceInputId}
                    onChange={(e) => setRange(source.id, stream.name, "since", e.target.value)}
                    max={range.until || undefined}
                    value={range.since}
                  />
                  </div><div><label className="pdpp-caption" htmlFor={untilInputId}>
                    To
                  </label>
                  <CalendarDateInput
                    aria-label={`${stream.timePhrase} until`}
                    className={styles.dateInput}
                    id={untilInputId}
                    onChange={(e) => setRange(source.id, stream.name, "until", e.target.value)}
                    min={range.since || undefined}
                    value={range.until}
                  /></div>
                </div>
              ) : (
                <p className={`pdpp-caption ${styles.streamRange}`}>No date range for this type of data.</p>
              )}
              {range.since && range.until && range.until < range.since ? <p role="alert">To must be on or after From.</p> : null}
              {stream.timePhrase && (range.since || range.until) ? (
                <div data-approval-date-facts>
                  {approvalDateFacts({ ...stream.timeTerms, continuous, endOpen: !range.until }).map((fact) => <p key={fact}>{fact}</p>)}
                </div>
              ) : null}
              {stream.fields.length > 0 ? (
                <fieldset className={styles.fieldList}>
                  <legend className={`pdpp-caption ${styles.fieldPanelLegend}`}>
                    <span>Fields</span>
                    <span className={styles.fieldBulkActions}>
                      <Button tone="link" className={styles.fieldBulkAction} onClick={onSelectAll} type="button">
                        Select all
                      </Button>
                      <span aria-hidden="true">·</span>
                      <Button tone="link" className={styles.fieldBulkAction} onClick={onSelectNone} type="button">
                        Select none
                      </Button>
                    </span>
                  </legend>
                  {stream.fields
                    .map((field) => (
                      <label className={styles.fieldOption} key={field.name}>
                        <input
                          checked={Boolean(selectedFields[field.name])}
                          disabled={field.required}
                          onChange={(event) => onToggleField(field.name, event.target.checked)}
                          type="checkbox"
                        />
                        <span>
                          <span className="pdpp-caption"><bdi>{searchQuery && fieldDisplayLabel(field).toLowerCase().includes(searchQuery) ? <mark>{fieldDisplayLabel(field)}</mark> : fieldDisplayLabel(field)}</bdi></span>
                          {field.required && <span className={styles.fieldRequired}>Always included</span>}
                          {field.description && <span className="pdpp-caption"><bdi>{plainCopy(field.description)}</bdi></span>}
                        </span>
                      </label>
                    ))}
                </fieldset>
              ) : (
                <p className="pdpp-caption">
                  {stream.fieldsTotal > 0
                    ? `This request includes all ${stream.fieldsTotal} fields in ${stream.label.toLowerCase()}.`
                    : `This request includes every field in ${stream.label.toLowerCase()}.`}
                </p>
              )}

            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function displayedAccounts(sources: readonly ConsentSourceModel[]): Map<string, string> {
  const labels = connectionAccountLabels(sources.filter(source => source.accountLabel === undefined).map(source => ({
    id: source.connectionId || source.id,
    displayName: source.account,
    service: source.connectorId || source.name,
    serviceName: source.name,
  })));
  for (const source of sources) {
    if (source.accountLabel !== undefined) labels.set(source.connectionId || source.id, source.accountLabel);
  }
  return labels;
}

function ApprovalSourceMark({ source }: { source: ConsentSourceModel }) {
  return <ConnectorMark sourceId={source.connectorId ?? ""} icon={source.icon} name={source.name} />;
}

function SourceRow({
  continuous,
  formId,
  source,
  grouped = false,
  shownAccount,
  searchQuery,
  selection,
  fieldSelection,
  ranges,
  hidden,
  active,
  initiallyOpen = false,
  showAllTypes = false,
  onToggleStream,
  onToggleField,
  onRemoveLimits,
  onToggleSource,
  onSelectAll,
  onSelectNone,
  setRange,
}: {
  /** The app keeps reading for as long as it is allowed, not only once. */
  continuous: boolean;
  /** The plain form this source's tick belongs to, so a browser without scripts can still send it. */
  formId?: string;
  grouped?: boolean;
  shownAccount: string;
  searchQuery: string;
  active: boolean;
  hidden: boolean;
  onRemoveLimits: (streamId: string) => void;
  onToggleSource: (checked: boolean) => void;
  onToggleStream: (streamName: string) => void;
  onToggleField: (streamId: string, fieldName: string, checked: boolean) => void;
  onSelectAll: (streamId: string) => void;
  onSelectNone: (streamId: string) => void;
  fieldSelection: FieldSelectionState;
  ranges: Record<string, { since: string; until: string }>;
  initiallyOpen?: boolean;
  /**
   * The page as served, before its scripts have run. Each type of data has its own box and its list is open; the
   * source's own box, the counts and the button that opens a list are what a script adds, so they are not drawn.
   */
  showAllTypes?: boolean;
  selection: SelectionState;
  setRange: (sourceId: string, streamName: string, key: "since" | "until", value: string) => void;
  source: ConsentSourceModel;
}) {
  const { language } = usePersonDate();
  const selected = source.streams.filter((s) => selection[source.id]?.[s.name]);
  const total = source.streams.length;
  const limited = source.streams.some(stream => streamLimitSummary(stream, fieldSelection[stream.id] ?? {}, language, ranges[stream.id]));
  const allSelected = ordinaryListsChosen(source, selection[source.id]);
  // Collapsed by default; open only for sources the request pre-selects. A
  // fixed initial state, not tied to live selection — checking a source
  // doesn't jump it open, unchecking doesn't collapse it. Reuses the same
  // <details> disclosure idiom as the per-stream narrowing one level down.
  // While a search is active, force every visible match open — a collapsed
  // row would hide the very stream text that matched the query.
  const [isOpen, setIsOpen] = useState(initiallyOpen || source.streams.some((s) => s.selected));
  // A search forces rows open, but Hide data must still work while filtering:
  // an explicit toggle overrides the search-forced state until the query changes.
  // A fold made during a search belongs to that query only: it is ignored
  // once the query changes, and the row's own open state is left untouched.
  const [searchFold, setSearchFold] = useState<{ query: string; open: boolean } | null>(null);
  const searchOpen = searchQuery && searchFold?.query === searchQuery ? searchFold.open : null;
  const expanded = searchOpen ?? (isOpen || Boolean(searchQuery));
  const toggle = () => searchQuery ? setSearchFold({ query: searchQuery, open: !expanded }) : setIsOpen(!expanded);
  const archiveLine = source.archived ? source.archiveNote ?? shownAccount : "";
  // An older server sent the full archive name and put its note in the account field.
  const legacyArchive = source.archived && source.archiveNote === undefined;
  const account = legacyArchive ? "" : shownAccount;
  const rowLabel = legacyArchive ? source.name : approvalAccountRowName(source.name, grouped, account);
  const accountId = !grouped && account ? `account-${source.id}` : undefined;

  return (
    <section className={styles.sourceRow} data-active={active} data-grouped={grouped} hidden={hidden}>
      <div className={styles.sourceHead} data-account-head data-approval-source-head>
        {!grouped ? <span className={styles.sourceIcon}>
          <ApprovalSourceMark source={source} />
        </span> : null}
        <span className={styles.sourceText}>
          {/* Layout in CSS, not inline: the account handle can only truncate
              if every flex ancestor is allowed to shrink below its content,
              which needs min-width:0 on this label too. */}
          <label
            className={styles.sourceLabel} data-approval-source-label
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === " " || event.key === "Enter") {
                event.stopPropagation();
              }
            }}
          >
            {showAllTypes ? <span aria-hidden="true" className={styles.sourceBoxSpace} /> : (
              <input
                aria-describedby={accountId}
                aria-label={archiveLine ? `${rowLabel}, ${archiveLine}` : rowLabel}
                checked={allSelected}
                disabled={!source.streams.some(stream => !stream.inventoryOnly)}
                onChange={(e) => onToggleSource(e.target.checked)}
                ref={(el) => {
                  if (el) {
                    el.indeterminate = source.streams.some(stream => !stream.inventoryOnly && selection[source.id]?.[stream.name]) && !allSelected;
                  }
                }}
                type="checkbox"
              />
            )}
            <span className={`pdpp-body ${styles.sourceName}`}><SourceName value={rowLabel} /></span>
            {accountId ? <span className={styles.sourceAccount} id={accountId}><SourceName value={account} /></span> : null}
            {archiveLine ? <span className={styles.sourcePreview}><bdi>{archiveLine}</bdi></span> : null}
            {showAllTypes ? null : <span className={styles.sourceCount} data-approval-type-count>{approvalTypeCount(selected.length, total, language)}{limited ? " · some limited" : ""}</span>}
            {!expanded && !showAllTypes ? <span className={styles.sourcePreview} data-approval-type-preview><bdi>{approvalTypePreviewParts(source.streams.filter(stream => !stream.inventoryOnly).map(stream => stream.label), language).map((part, index) => <Fragment key={index}>{index ? " " : null}<span data-approval-preview-part>{part}</span></Fragment>)}</bdi></span> : null}
          </label>
        </span>
        {source.streams.some(stream => !stream.inventoryOnly) && !showAllTypes ? <Button tone="quiet" className={styles.expandButton} data-approval-disclosure
          aria-label={`${expanded ? "Hide" : "Show"} types of data for ${rowLabel}`}
          aria-expanded={expanded} aria-controls={`types-${source.id}`} onClick={toggle}>
          <span>{expanded ? "Hide data" : "Choose data"}</span>
          <span aria-hidden="true" className={styles.chevron} data-open={expanded} />
        </Button> : null}
      </div>
      <div className={styles.streamList} data-approval-streams id={`types-${source.id}`} hidden={!expanded && !showAllTypes}>
        {source.streams.filter(stream => !stream.inventoryOnly).map((stream) => (
          <StreamRow
            continuous={continuous}
            formId={formId}
            key={stream.name}
            onRemoveLimits={() => onRemoveLimits(stream.id)}
            onSelectAll={() => onSelectAll(stream.id)}
            onSelectNone={() => onSelectNone(stream.id)}
            onToggle={() => onToggleStream(stream.name)}
            onToggleField={(fieldName, checked) => onToggleField(stream.id, fieldName, checked)}
            ranges={ranges}
            searchQuery={searchQuery}
            selected={Boolean(selection[source.id]?.[stream.name])}
            selectedFields={fieldSelection[stream.id] ?? {}}
            setRange={setRange}
            source={source}
            stream={stream}
          />
        ))}
      </div>
    </section>
  );
}

/**
 * One data source as a review shows it: the same row as the picker's, with its choices fixed. The
 * kinds are the ones the request names, each with its exact limits; nothing can be ticked or changed.
 */
function ReviewSourceRow({
  collapsible,
  hidden,
  limits,
  searchQuery,
  shownAccount,
  source,
}: {
  collapsible: boolean;
  hidden: boolean;
  limits: ConsentReviewFacts["limits"];
  searchQuery: string;
  shownAccount: string;
  source: ConsentSourceModel;
}) {
  const { language } = usePersonDate();
  const [isOpen, setIsOpen] = useState(!collapsible);
  // A fold made during a search belongs to that query only: it is ignored
  // once the query changes, and the row's own open state is left untouched.
  const [searchFold, setSearchFold] = useState<{ query: string; open: boolean } | null>(null);
  const searchOpen = searchQuery && searchFold?.query === searchQuery ? searchFold.open : null;
  const expanded = searchOpen ?? (isOpen || Boolean(searchQuery));
  const toggle = () => searchQuery ? setSearchFold({ query: searchQuery, open: !expanded }) : setIsOpen(!expanded);
  const limited = source.streams.some(stream => limits[stream.id]);
  const label = source.presentationName ?? (shownAccount && !source.archived ? `${source.name} · ${shownAccount}` : source.name);
  // One type of data needs no count: the ticked one below it is the whole list.
  const count = source.streams.length === 1 ? "" : `${formatCount(source.streams.length, language)} types of data${limited ? " · some limited" : ""}`;
  return (
    <section className={styles.sourceRow} data-review-row="" hidden={hidden}>
      <div className={styles.sourceHead} data-account-head>
        <span className={styles.sourceIcon}><ApprovalSourceMark source={source} /></span>
        <span className={styles.sourceText}>
          <span className={styles.sourceLabel}>
            <span className={`pdpp-body ${styles.sourceName}`}><span data-approval-reviewed-source-name><SourceName value={label} /></span></span>
            {source.archived && source.archiveNote ? <span className={styles.sourcePreview}>{source.archiveNote}</span> : null}
            {count ? <span className={styles.sourceCount}>{count}</span> : null}
            {collapsible && !expanded ? <span className={styles.sourcePreview}><bdi>{approvalTypePreview(source.streams.filter(stream => !stream.inventoryOnly).map(stream => stream.label), language)}</bdi></span> : null}
          </span>
        </span>
        {collapsible && source.streams.some(stream => !stream.inventoryOnly) ? (
          <Button tone="quiet" className={styles.expandButton}
            aria-label={`${expanded ? "Hide" : "Show"} types of data for ${label}`}
            aria-expanded={expanded} aria-controls={`kinds-${source.id}`} onClick={toggle}>
            <span aria-hidden="true" className={styles.chevron} data-open={expanded} />
          </Button>
        ) : null}
      </div>
      <div className={styles.streamList} id={`kinds-${source.id}`} hidden={!expanded}>
        {source.streams.filter(stream => !stream.inventoryOnly).map(stream => (
          <ReviewStreamRow key={stream.id} stream={stream} limit={limits[stream.id]} />
        ))}
      </div>
    </section>
  );
}


function ReviewStreamRow({ stream, limit }: { stream: ConsentStreamModel; limit: string | undefined }) {
  return (
    <div className={styles.streamRow}>
      <Check aria-hidden="true" data-approval-reviewed-tick className={styles.reviewCheck} />
      <div className={styles.streamContent}>
        <p data-approval-reviewed-type-name className={styles.reviewKind}><bdi>{stream.label}</bdi></p>
        {limit ? <p className={styles.limitSummary}><bdi>{limit}</bdi></p> : null}
      </div>
    </div>
  );
}

export type ConsentSubmitState = "idle" | "submitting" | "failed";

export function ConsentUnavailable({
  kind,
  onRetry,
  expiredReview,
}: {
  kind: "expired" | "error" | "answered" | "unavailable";
  onRetry?: () => void;
  expiredReview?: { appName: string | null };
}) {
  const retry = onRetry ?? (() => window.location.reload());
  return (
    <main className={styles.page} data-state={kind}>
      <DataConnectMark />
      <TaskPage
        intro={
          expiredReview ? <span className="wrap-anywhere">Ask {expiredReview.appName ?? "the app"} to try again.</span>
            : kind === "expired" || kind === "unavailable" ? approvalLabels.reconnectFromApp : undefined
        }
        submit={
          expiredReview ? <BackToApps /> : kind === "answered" ? (
            <a className={buttonClass({ tone: "outlined" })} href="/apps">See your apps</a>
          ) : kind === "error" ? (
            <Button tone="outlined" onClick={retry} type="button">
              Try again
            </Button>
          ) : undefined
        }
        title={
          kind === "expired"
            ? expiredReview?.appName ? `${expiredReview.appName}’s request has run out.` : "This request has run out."
            : kind === "answered"
              ? "You already answered this request."
              : approvalLabels.requestUnavailable
        }
      />
    </main>
  );
}

/** A pending request shown as a review: its choices are fixed, and the two decisions are the request's own form actions. */
export interface ConsentReviewProps {
  readonly approveAction: (formData: FormData) => void | Promise<void>;
  readonly denyAction: (formData: FormData) => void | Promise<void>;
  readonly facts: ConsentReviewFacts;
  /** A sentence when the last attempt to record the decision failed. */
  readonly failed?: string;
  /** The technical details page for the exact reviewed request. */
  readonly technicalHref?: string;
  readonly technical?: ReactNode;
}

type ConsentScreenProps = {
  /** This DataConnect's public origin; the header says where it is in people's words. */
  dataConnectAddress?: string;
  demoOnly?: boolean;
  model: ConsentScreenModel;
  openKinds?: boolean;
} & (
  | {
      /**
       * Records the approval and resolves to the client redirect the browser must
       * follow. Named `*Action` because these cross the client/server boundary as
       * Server Actions — Next.js enforces the suffix on a "use client" component's
       * non-serializable props.
       */
      acceptAction: (decision: ConsentDecision) => Promise<ConsentActionResult>;
      /**
       * The same two choices as plain form posts. They are what Allow and Deny do in a browser whose scripts have
       * not loaded; once the page's scripts run, `acceptAction` and `rejectAction` take over.
       */
      allowFormAction?: (formData: FormData) => Promise<void>;
      denyFormAction?: () => Promise<void>;
      /** Why the last form post came back to this page, in words the page chose. */
      problem?: string;
      rejectAction: () => Promise<ConsentActionResult>;
      review?: undefined;
      /**
       * The page that shows the request as sent. With it the page carries a link to the technical details and none of
       * that text inline: the text is as long as the request, and every byte of the page crosses a slow link first.
       */
      technicalHref?: string;
    }
  | { acceptAction?: undefined; allowFormAction?: undefined; denyFormAction?: undefined; problem?: undefined; rejectAction?: undefined; review: ConsentReviewProps; technicalHref?: undefined }
);

/**
 * What the request is for: the app's own claim (`approvalPurpose`), or the server's words when the app stated
 * no purpose and the server recorded one.
 */
function purposeLine(model: ConsentScreenModel, vouchedName: string | null): string | undefined {
  const { purpose } = model;
  if (purpose.authorship === "server") {
    return purpose.statement;
  }
  if (!purpose.declared) {
    return undefined;
  }
  return approvalPurpose(approvalSentenceName(vouchedName), purpose.description, purpose.code) || undefined;
}

export function ConsentScreen({ acceptAction, allowFormAction, demoOnly = false, denyFormAction, model: inputModel, openKinds = false, dataConnectAddress, problem, rejectAction, review, technicalHref }: ConsentScreenProps) {
  const { language } = usePersonDate();
  const vouchedName = vouchedAppName(inputModel.client, review?.facts.identityChecked !== false);
  // A review shows every kind the request names; only a picker leaves out kinds an owner cannot choose. That rule is
  // unchanged: the technical-list fold below only moves lists, it never adds to or removes from what can be chosen.
  const model = useMemo(() => review ? inputModel : { ...inputModel, sources: pickerSources(inputModel.sources) }, [inputModel, review]);
  const notYouToken = useNotYou(Boolean(model.approver));
  const [selection, setSelection] = useState<SelectionState>(() => initialSelection(model.sources));
  const [fieldSelection, setFieldSelection] = useState<FieldSelectionState>(() => initialFieldSelection(model.sources));
  const [ranges, setRanges] = useState<Record<string, { since: string; until: string }>>({});
  const [showHeldData, setShowHeldData] = useState(false);
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const failureRef = useRef<HTMLParagraphElement>(null);
  // Whether the decision bar is pinned to the window: only while it takes at most a third of the window's height.
  // The bar measures the same pinned or not, so this never flips itself back.
  const [barPinned, setBarPinned] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [expiry, setExpiry] = useState("");
  const [durationChoice, setDurationChoice] = useState(model.grantExpiry.defaultId);
  const noEndDate = durationChoice === "never";
  const accessMode = durationChoice === "once" ? "single_use" : "continuous";
  const submitting = useRef(false);
  // The person's own tick on "This is what I want to share." It starts unticked and nothing else sets it. It holds the
  // choice the tick was given for, so it stands for that choice only: see `confirmed`, derived after the choice is known.
  const [confirmedFor, setConfirmedFor] = useState<string | null>(null);
  const [submitState, setSubmitState] = useState<ConsentSubmitState>("idle");
  const [completed, setCompleted] = useState<"accept" | "reject" | null>(null);
  const [submitError, setSubmitError] = useState<Extract<ConsentActionResult, { ok: false }> | null>(null);
  // Allow and Deny are plain form posts until the page's scripts run (see consent-form-decision.ts).
  const plainForm = !review && allowFormAction !== undefined;
  // The reason a form post came back here stays until the person tries again.
  const [problemOpen, setProblemOpen] = useState(true);
  // Read the browser's clock after hydration. Before then the page shows the known length.
  const [clock, setClock] = useState<{ now: number; timeZone: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    const refreshClock = () => {
      setClock({ now: Date.now(), timeZone: approvalBrowserZone() });
    };
    queueMicrotask(() => {
      if (!cancelled) refreshClock();
    });
    const interval = window.setInterval(refreshClock, 60_000);
    window.addEventListener("focus", refreshClock);
    document.addEventListener("visibilitychange", refreshClock);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshClock);
      document.removeEventListener("visibilitychange", refreshClock);
    };
  }, []);
  // "Pick a date" ends at the end of the picked day in the person's zone, which is sent with the day; before the
  // browser's clock is read, or when its zone is not a named one, the day ends in UTC and the page says so.
  const endZone = clock?.timeZone ?? "";
  const endBounds = grantExpiryDateBounds(clock?.now, endZone || "UTC");
  const invalidExpiry = durationChoice === "custom" && (!expiry || expiry < endBounds.min || expiry > endBounds.max);
  // The zone the person chose the length and the day in. The words ("Until the end of Mar 3, 2027.") read the same in
  // every zone, so a later zone change, heard by a refresh or not, is not something the person has seen: Allow sends
  // a picked day only with this zone, and otherwise asks again (see submit).
  const choiceZone = useRef<string | null>(null);
  const chooseLength = (value: string) => {
    choiceZone.current = endZone;
    setDurationChoice(value);
    // A preset is a length, not a date value. Only fill the date when first opening the date picker.
    if (value === "custom" && !expiry) {
      const now = Date.now();
      const timeZone = approvalBrowserZone();
      choiceZone.current = timeZone;
      setClock({ now, timeZone });
      setExpiry(approvalEndDayPrefill(now, timeZone));
    }
  };
  const chooseDay = (value: string) => {
    choiceZone.current = endZone;
    setExpiry(value);
  };

  // The bar's height is the same pinned or not, so the answer holds until the window or the bar's words change.
  useEffect(() => {
    const bar = pageRef.current?.querySelector<HTMLElement>(".rr-g-page__submit[data-bar]");
    if (!bar) return;
    const measure = () => setBarPinned(approvalBarPinned(bar.getBoundingClientRect().height, window.innerHeight));
    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(bar);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [completed]);
  // A failed approval is said in the page, so bring it into view rather than into the bar.
  useEffect(() => {
    failureRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [submitError, review?.failed]);

  // A browser that ticked a source before the scripts arrived holds those ticks in the form, not in this page's
  // state. Take them in once, as the form is attached (never drop one), so Allow, the count and the next press agree
  // with what is on screen. The confirmation tick is for the choice as it stands once the page is live, so it is
  // cleared and asked for again.
  const tookFormTicks = useRef(false);
  const takeFormTicks = (form: HTMLFormElement | null) => {
    if (!form || tookFormTicks.current) return;
    tookFormTicks.current = true;
    const ticked = selectionFromFields(model.sources, new FormData(form));
    setSelection(previous => Object.fromEntries(model.sources.map(source => [
      source.id,
      Object.fromEntries(source.streams.map(stream => [stream.name, Boolean(ticked[source.id]?.[stream.name] || previous[source.id]?.[stream.name])])),
    ])));
    const confirm = form.elements.namedItem(PICK_FIELD.confirm);
    if (confirm instanceof HTMLInputElement) confirm.checked = false;
  };

  const accountLabels = useMemo(() => displayedAccounts(inputModel.sources), [inputModel.sources]);
  const chosenSources = model.sources.flatMap(source => {
    const streams = source.streams.filter(stream => selection[source.id]?.[stream.name]);
    return streams.length ? [{ source, streams }] : [];
  });

  // A date's non-breaking space is typed as a plain space.
  const query = search.trim().toLowerCase().replace(/\s+/g, " ");
  const visibleSources = useMemo(() => {
    if (!query) {
      return model.sources;
    }
    return model.sources.filter((source) => {
      const text = [source.name, source.presentationName, accountLabels.get(source.connectionId || source.id), source.archiveNote, ...source.streams.flatMap((stream) => [stream.label, stream.name, ...stream.fields.map(fieldDisplayLabel)])]
        .join(" ")
        .toLowerCase()
        .replace(/\s+/g, " ");
      return text.includes(query);
    });
  }, [accountLabels, model.sources, query]);

  const hiddenTickedCount = chosenSources.filter(({ source }) => !visibleSources.includes(source)).length;
  const hiddenTickedSummary = approvalHiddenTickedSummary(hiddenTickedCount, chosenSources.length - hiddenTickedCount);
  const activeSource = visibleSources[activeIndex];
  const technical = technicalLists(visibleSources);
  /** The reason stands beside Allow while the list can be out of sight, so pressing it brings the person to the first box. */
  function goToFirstSource() {
    const list = pageRef.current?.querySelector("[data-approval-sources]");
    const box = Array.from(list?.querySelectorAll<HTMLInputElement>("[data-approval-source-label] input:enabled") ?? []).find((input) => !input.closest("[hidden]"));
    const target = box ?? searchRef.current;
    target?.scrollIntoView({ block: "center" });
    target?.focus({ preventScroll: true });
  }

  function clearSearch() {
    setSearch("");
    setActiveIndex(-1);
    searchRef.current?.focus();
  }

  function toggleStream(sourceId: string, streamName: string) {
    setSelection((prev) => ({
      ...prev,
      [sourceId]: { ...prev[sourceId], [streamName]: !prev[sourceId]?.[streamName] },
    }));
  }

  function toggleSource(sourceId: string, checked: boolean) {
    const source = model.sources.find((s) => s.id === sourceId);
    if (!source) {
      return;
    }
    setSelection((prev) => ({
      ...prev,
      [sourceId]: withBulkChoice(source, checked, prev[sourceId]),
    }));
  }

  function selectShown(checked: boolean) {
    setSelection(previous => ({ ...previous, ...Object.fromEntries(visibleSources.map(source => [
      source.id, withBulkChoice(source, checked, previous[source.id]),
    ])) }));
  }

  function toggleField(streamId: string, fieldName: string, checked: boolean) {
    setFieldSelection((prev) => ({
      ...prev,
      [streamId]: { ...prev[streamId], [fieldName]: checked },
    }));
  }

  function selectFields(streamId: string, selectAll: boolean) {
    const stream = model.sources.flatMap((source) => source.streams).find((candidate) => candidate.id === streamId);
    if (!stream) {
      return;
    }
    setFieldSelection((prev) => ({
      ...prev,
      [streamId]: Object.fromEntries(stream.fields.map((field) => [field.name, selectAll || field.required])),
    }));
  }

  function setRange(sourceId: string, streamName: string, key: "since" | "until", value: string) {
    const rangeKey = `${sourceId}:${streamName}`;
    setRanges((prev) => ({
      ...prev,
      [rangeKey]: { since: prev[rangeKey]?.since ?? "", until: prev[rangeKey]?.until ?? "", [key]: value },
    }));
  }

  function removeLimits(streams: readonly ConsentStreamModel[]) {
    const ids = new Set(streams.map(stream => stream.id));
    const fields = Object.fromEntries(streams.map(stream => [stream.id, Object.fromEntries(stream.fields.map(field => [field.name, true]))]));
    setFieldSelection(previous => ({ ...previous, ...fields }));
    setRanges(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => !ids.has(id))));
  }
  const limitedAccounts = model.sources.filter(source => source.streams.some(stream => streamLimitSummary(stream, fieldSelection[stream.id] ?? {}, language, ranges[stream.id])));
  const invalidRange = model.sources.some(source => source.streams.some(stream => {
    const range = ranges[stream.id];
    return selection[source.id]?.[stream.name] && range?.since && range.until && range.until < range.since;
  }));

  function onSearchKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => (i + 1 >= visibleSources.length ? 0 : i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) => (i <= 0 ? visibleSources.length - 1 : i - 1));
    } else if (e.key === "Enter" && activeIndex >= 0 && visibleSources[activeIndex]) {
      e.preventDefault();
      const source = visibleSources[activeIndex];
      const allSelected = ordinaryListsChosen(source, selection[source.id]);
      toggleSource(source.id, !allSelected);
    } else if (e.key === "Escape") {
      setSearch("");
      setActiveIndex(-1);
    }
  }

  /**
   * The decision, in the shape the challenge API accepts. Only sources with at
   * least one chosen stream are included: a source checked but fully narrowed
   * to nothing is not a grant, and submitting it would make the server reject
   * the whole approval for an empty stream set.
   */
  function buildDecision(): ConsentDecision {
    return { ...buildChoice(), confirmed };
  }

  /** What the person has chosen, without the tick. The tick is bound to this exact value. */
  function buildChoice(): Omit<ConsentDecision, "confirmed"> {
    const sources = chosenSources.map(({ source, streams }) => ({
      sourceId: source.id,
      streamIds: streams.map(stream => stream.id),
      streamNames: streams.map(stream => stream.name),
    }));

    // Only ranges belonging to a stream the owner actually kept, and only
    // where a bound was set. A leftover date on a stream that was later
    // unchecked is noise, not a narrowing, and an empty entry would ask the
    // server to record "no bound" as if it were one.
    const chosenStreamIds = new Set(sources.flatMap((source) => source.streamIds));
    const timeCapableStreamIds = new Set(
      model.sources.flatMap((source) => source.streams.filter((stream) => stream.timePhrase).map((stream) => stream.id))
    );
    const streamFields: Record<string, readonly string[]> = {};
    const streamRanges: Record<string, { since?: string; until?: string }> = {};
    for (const [streamId, range] of Object.entries(ranges)) {
      if (!chosenStreamIds.has(streamId)) {
        continue;
      }
      if (!timeCapableStreamIds.has(streamId)) {
        continue;
      }
      const entry: { since?: string; until?: string } = {};
      if (range.since) {
        entry.since = range.since;
      }
      if (range.until) {
        entry.until = range.until;
      }
      if (entry.since || entry.until) {
        streamRanges[streamId] = entry;
      }
    }

    for (const source of model.sources) {
      for (const stream of source.streams) {
        if (!chosenStreamIds.has(stream.id) || stream.fields.length === 0) {
          continue;
        }
        streamFields[stream.id] = stream.fields
          .filter((field) => fieldSelection[stream.id]?.[field.name])
          .map((field) => field.name);
      }
    }

    return {
      accessMode,
      grantExpiry: durationChoice === "once" || noEndDate ? "never" : durationChoice === "custom" ? expiry : durationChoice,
      ...(durationChoice === "custom" && endZone ? { grantExpiryZone: endZone } : {}),
      reviewDigest: model.reviewDigest,
      sources,
      streamFields,
      streamRanges,
    };
  }

  async function submit(action: "accept" | "reject") {
    setProblemOpen(false);
    if (action === "accept" && (invalidRange || invalidExpiry)) return;
    // The zone can change with or without an event this page hears. Read it again at the press: if it is not the
    // zone the day was chosen in, the page shows the end in the new zone and asks for the press again, instead of
    // sending a day whose end moved since the person chose it.
    if (action === "accept" && durationChoice === "custom") {
      const zoneNow = approvalBrowserZone();
      if (zoneNow !== endZone || zoneNow !== choiceZone.current) {
        choiceZone.current = zoneNow;
        // Keep the time the page already read (the minute refresh moves it); only the zone changes here.
        setClock((previous) => previous && { ...previous, timeZone: zoneNow });
        setSubmitState("failed");
        setSubmitError({ ok: false, message: approvalZoneChanged });
        return;
      }
    }
    if (demoOnly || !acceptAction || !rejectAction) {
      return;
    }
    if (submitting.current) return;
    submitting.current = true;
    setSubmitState("submitting");
    setSubmitError(null);
    try {
      const result = action === "accept" ? await acceptAction(buildDecision()) : await rejectAction();
      if (!result.ok) {
        submitting.current = false;
        setSubmitState("failed");
        setSubmitError(result);
        return;
      }
      // The OAuth flow ends at the CLIENT's origin, so this is a full document
      // navigation off the console, not a router push. `replace` keeps the
      // consumed challenge out of history — going Back must not re-present a
      // decision the owner has already made.
      setCompleted(action);
      if (result.redirectUrl) {
        window.location.replace(result.redirectUrl);
      }
    } catch {
      submitting.current = false;
      setSubmitState("failed");
      setSubmitError({ ok: false, terminal: true, message: approvalSubmissionInterrupted });
    }
  }

  const nothingChosen = chosenSources.length === 0;
  // The tick counts only for the choice on screen. Any change to the sources, fields, dates or length makes a new
  // choice, so Allow waits for a fresh tick instead of carrying an old one over.
  const choiceKey = JSON.stringify(buildChoice());
  const confirmed = confirmedFor === choiceKey;
  // A tick left over from a different choice is dropped, so undoing an edit does not bring the old tick back.
  // React allows this guarded update while rendering; it re-renders at once, before anything is shown.
  if (confirmedFor !== null && confirmedFor !== choiceKey) setConfirmedFor(null);
  const busy = submitState === "submitting";
  // The scripts have run once the clock is read; until then the page is only what the server sent.
  const hydrated = clock !== null;
  // The page as served, before its scripts have run. It shows what is true without them (the choices, the form), and
  // leaves out what only a script can do: the counts, the reason Allow is blocked, and the controls that would do nothing.
  const scriptsPending = plainForm && !hydrated;
  const policyLinks = clientPublishedLinks(model.client.policyLinks);
  const reviewing = review !== undefined;
  const failure = review?.failed ?? submitError?.message ?? (problemOpen ? problem : undefined);
  // Fixed windows start when the server issues the grant, so the deadline is
  // explicitly prospective and refreshed while the page stays open.
  const choiceLength = durationChoice === "once" ? approvalDurationChoiceLength["24h"]
    : durationChoice === "custom" ? undefined
      : approvalDurationChoiceLength[durationChoice as keyof typeof approvalDurationChoiceLength];
  const customExpiry = durationChoice === "custom" ? resolveGrantExpiry(expiry, "continuous", clock?.now, endZone || undefined) : null;
  const customEnd = customExpiry && "expiresAt" in customExpiry ? customExpiry.expiresAt : undefined;
  const fixedExpiry = durationChoice === "once" || durationChoice === "custom"
    ? null
    : resolveGrantExpiry(durationChoice, "continuous", clock?.now);
  const fixedEnd = durationChoice === "once"
    ? clock ? clock.now + HOSTED_SINGLE_USE_TTL_MS : null
    : fixedExpiry && "expiresAt" in fixedExpiry ? fixedExpiry.expiresAt : null;
  const durationSentence = review
    ? review.facts.expiresAt
      ? clock?.timeZone ? approvalEndSentence(review.facts.expiresAt, { ...clock, includeTime: true, language }) : exactUtcCutoffSentence(review.facts.expiresAt, language)
      : approvalDuration(review.facts.accessMode, null)
    : durationChoice === "custom" ? customEnd ? approvalEndOfDay(expiry, !endZone) : ""
      : fixedEnd && clock?.timeZone ? prospectiveCutoffSentence(fixedEnd, { ...clock, language })
        : choiceLength ? `${choiceLength.replace(/^./u, letter => letter.toUpperCase())}.` : approvalDuration(accessMode, noEndDate ? null : expiry);
  const renewalNote = approvalRenewalNote({
    cannotRenew: model.client.cannotRenew,
    expiresAt: review ? review.facts.expiresAt : (durationChoice === "custom" ? customEnd : fixedEnd) ?? null,
    mode: review ? review.facts.accessMode : accessMode,
    now: clock?.now,
  });
  const searchFrom = approvalSourceSearchFrom(reviewing);
  // One fact greys Allow and picks the reason shown above it; the server still decides what may be approved.
  const allowBlocked = nothingChosen || invalidRange || invalidExpiry || !confirmed;
  // The foot says two things in two places: the summary line (what is chosen and for how long) and, only while Allow
  // is greyed, the reason. The summary waits for a choice it can state; the reason is the first thing that greys Allow.
  let summary = "";
  let reason = "";
  if (model.sources.length && !scriptsPending) {
    if (nothingChosen) {
      reason = approvalPickerNeedsSource;
    } else if (invalidExpiry) {
      reason = approvalChooseEndDate;
    } else if (invalidRange) {
      reason = approvalCheckDates;
    } else if (!confirmed) {
      reason = approvalConfirmFirst;
    }
    if (!nothingChosen && !invalidExpiry && !invalidRange && durationSentence) {
      summary = approvalSummaryLine(chosenSources.length, durationSentence);
    }
  }

  if (completed) {
    return <ConsentFinished allowed={completed === "accept"} appName={vouchedName} />;
  }

  if (submitError?.terminal) {
    return <ConsentInterrupted address={dataConnectAddress} message={submitError.message} />;
  }

  // One Allow for both modes: a picker posts the owner's choices; a review posts its own form.
  // In a plain form Allow is enabled in the HTML: until the page's scripts run, the server is what checks the choice.
  const allow = (
    <PendingButton
      data-approval-action="allow"
      disabled={busy || (allowBlocked && (hydrated || !plainForm))}
      onClick={review || plainForm ? undefined : () => submit("accept")}
      pendingLabel="Working…"
      size="large"
      tone="filled"
      type={review || plainForm ? "submit" : "button"}
    >
      {busy ? "Working…" : approvalLabels.allow}
    </PendingButton>
  );
  const buttons = (
    <div key="actions" className="rr-g-buttons" data-approval-actions>
      {review ? (
        <form action={review.approveAction} id={REVIEW_FORM_ID}>
          <input name="approval_id" type="hidden" value={review.facts.approvalId} />
          <input name="kind" type="hidden" value="consent" />
          <input name="request_uri" type="hidden" value={review.facts.requestUri} />
          <input name="approval_review_revision" type="hidden" value={model.reviewDigest} />
          {allow}
        </form>
      ) : plainForm && model.sources.length > 0 ? (
        <form action={allowFormAction} className={styles.plainAllow} id={PICK_FORM_ID} ref={takeFormTicks} onSubmit={event => { event.preventDefault(); void submit("accept"); }}>
          <input name={PICK_FIELD.reviewDigest} type="hidden" value={model.reviewDigest} />
          <input name={PICK_FIELD.duration} type="hidden" value={durationChoice} />
          {allow}
        </form>
      ) : model.sources.length > 0 ? allow : null}
      {review ? (
        <form action={review.denyAction}>
          <input name="approval_id" type="hidden" value={review.facts.approvalId} />
          <input name="kind" type="hidden" value="consent" />
          <input name="deny_confirmation" type="hidden" value="yes" />
          <PendingButton tone="outlined" size="large" type="submit" data-approval-action="deny" pendingLabel="Working…">{approvalLabels.deny}</PendingButton>
        </form>
      ) : denyFormAction ? (
        <form action={denyFormAction} onSubmit={event => { event.preventDefault(); void submit("reject"); }}>
          <Button tone="outlined" size="large" data-approval-action="deny" disabled={busy} type="submit">
            {approvalLabels.deny}
          </Button>
        </form>
      ) : (
        <Button tone="outlined" size="large" data-approval-action="deny" disabled={busy} onClick={() => submit("reject")} type="button">
          {approvalLabels.deny}
        </Button>
      )}
    </div>
  );
  // The foot's parts, in the one order every approval page uses; the technical details are the page's own foot above.
  const foot = approvalFoot<ReactNode>({
    actions: buttons,
    confirmation: model.sources.length > 0 ? (
      <label key="confirmation" className={styles.confirmTick} data-approval-foot="confirmation">
        <input
          checked={confirmed}
          disabled={busy}
          form={review ? REVIEW_FORM_ID : plainForm ? PICK_FORM_ID : undefined}
          name={PICK_FIELD.confirm}
          onChange={(event) => setConfirmedFor(event.target.checked ? choiceKey : null)}
          type="checkbox"
          value="1"
        />{" "}
        {approvalConfirmation}
      </label>
    ) : null,
    // While Allow is greyed this line is its reason, directly above the two buttons. With nothing ticked, pressing it goes to the list.
    reason: reason ? <p key="reason" data-approval-foot="reason" data-approval-reason>{nothingChosen ? <Button tone="link" className={styles.reasonAction} onClick={goToFirstSource}>{reason}</Button> : reason}</p> : null,
    summary: summary ? <p key="summary" data-approval-foot="summary" data-approval-summary>{summary}</p> : null,
    technical: null,
  }).bar;
  const decision = (
    <aside aria-label="Your choice" className={styles.decision}>
      {foot}
    </aside>
  );
  const duration = (
    <section className={styles.duration} data-approval-duration aria-labelledby="duration-heading"><h2 id="duration-heading" className="rr-g-group__label">{approvalLabels.duration}</h2>
      {review || scriptsPending ? null : <GrantExpiryControls choice={durationChoice} setChoice={chooseLength} expiry={expiry} setExpiry={chooseDay} options={model.grantExpiry.options} bounds={endBounds} zone={endZone} />}
      {invalidExpiry ? <p role="alert">Choose a date from {humanDate(endBounds.min, language)} to {humanDate(endBounds.max, language)}.</p> : null}
      {review && approvalAccessMode(review.facts.accessMode) ? <p data-approval-access-mode>{approvalAccessMode(review.facts.accessMode)}</p> : null}
      <p>{!review && durationChoice === "custom" && customEnd ? approvalCustomEndLine : durationSentence}</p>
      {renewalNote ? <p data-approval-renewal>{renewalNote}</p> : null}
    </section>
  );
  const afterYouAllow = model.sources.length ? (
    <RowGroup label={approvalLabels.after}>
      <div data-approval-outcomes>
        <p>{approvalCopies(approvalSentenceName(vouchedName))}</p>
        {model.retention ? <p><bdi>{plainCopyKeepingName(model.retention, approvalSentenceName(vouchedName))}</bdi></p> : null}
      </div>
      {model.afterGrant ? <div className={styles.endNotes} data-approval-held>
        {model.afterGrant.summary.slice(1).map(sentence => <p key={sentence}><bdi>{sentence}</bdi></p>)}
        <Button tone="link" className={styles.heldDataToggle} data-approval-held-toggle aria-expanded={showHeldData} aria-controls="held-data-details" onClick={() => setShowHeldData(open => !open)}><span aria-hidden="true" className={styles.chevron} data-open={showHeldData} />{approvalHeldDataLabel}</Button>
        <ul className={styles.heldDataList} id="held-data-details" hidden={!showHeldData}>{model.afterGrant.details.map(sentence => <li key={sentence}><bdi>{sentence}</bdi></li>)}</ul>
      </div> : null}
    </RowGroup>
  ) : null;
  const serviceKey = (source: ConsentSourceModel) => approvalServiceGroupKey(source.connectorId ?? "", source.name);
  const services = groupApprovalSources(model.sources, serviceKey)
    .map(accounts => [serviceKey(accounts[0]!), accounts] as const);
  const search_ = model.sources.length > searchFrom && !scriptsPending ? (
    <>
      <div className={styles.searchRow}>
        <IcInput
          data-approval-search
          aria-label={approvalSourceWords.find}
          ref={searchRef}
          onChange={(e) => {
            setSearch(e.target.value);
            setActiveIndex(-1);
          }}
          onKeyDown={onSearchKeyDown}
          placeholder={approvalSourceWords.find}
          type="search"
          value={search}
        />
        {search && (
          <Button tone="link"
            aria-label="Clear search"
            className={styles.searchClear}
            onClick={clearSearch}
            type="button"
          >
            ×
          </Button>
        )}
      </div>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {activeSource && !reviewing ? `${activeSource.name}, ${accountLabels.get(activeSource.connectionId || activeSource.id) || "data source"}. Enter ${ordinaryListsChosen(activeSource, selection[activeSource.id]) ? "unticks" : "ticks"} it.` : ""}
      </span>
      {query ? <div className={styles.searchCount}>
        {approvalSourceMatches(visibleSources.length, model.sources.length, language)}
      </div> : null}
    </>
  ) : null;
  // The source count stands once, in the foot summary line; no line above the rows repeats it
  // (as on the server's page). A service head still counts that service's own accounts.
  const serviceHead = (accounts: readonly ConsentSourceModel[]) => (
    <div className={styles.serviceHead} data-approval-service><ApprovalSourceMark source={accounts[0]!} /><span><SourceName value={accounts[0]!.name} /></span><span className="pdpp-caption">{approvalSourceCount(accounts.length, language)}</span></div>
  );
  const noMatch = visibleSources.length === 0 ? (
    <div className={styles.searchEmpty}>
      {approvalSourceWords.noMatch.before}{search}{approvalSourceWords.noMatch.after}
    </div>
  ) : null;

  const read = (
    <RowGroup
      label={model.sources.length ? approvalLabels.read : undefined}
      note={model.sources.length ? (reviewing ? approvalReviewNote : approvalPickerNote) : undefined}
    >
      <section aria-label="Data sources" className={styles.recordsSection} data-approval-sources>
        {model.sources.length === 0 ? (
          <div className={styles.searchEmpty}>
            <p>{approvalSourceWords.empty}</p>
            <div className="rr-g-buttons">
              {/* A new tab, so this page stays open for the person to come back to. */}
              <OpenExternalLink className={buttonClass({ tone: "filled" })} href="/data-sources/add" rel="noopener" target="_blank">
                Add a data source
              </OpenExternalLink>
            </div>
          </div>
        ) : review ? (
          <>
            {search_}
            {review.facts.breadth ? <p className="rr-g-second">{review.facts.breadth}</p> : null}
            {hiddenTickedSummary ? <div className={styles.hiddenTicked}>
              <span>{hiddenTickedSummary}</span>
              <Button tone="link" type="button" className={styles.fieldBulkAction} onClick={clearSearch}>Show all</Button>
            </div> : null}
            {noMatch}
            {model.sources.map(source => <ReviewSourceRow
              collapsible={model.sources.length > 12}
              hidden={!visibleSources.includes(source)}
              key={source.id}
              limits={review.facts.limits}
              searchQuery={query}
              shownAccount={accountLabels.get(source.connectionId || source.id) ?? ""}
              source={source}
            />)}
          </>
        ) : (
          <>
            {search_}
            <div className={styles.listHeading}>
              {scriptsPending ? null : <div className={styles.fieldBulkActions} data-approval-bulk>
                <Button tone="link" onClick={() => selectShown(true)} disabled={!visibleSources.length}>{query ? "Select shown" : "Select all"}</Button>
                <span aria-hidden="true">·</span>
                <Button tone="link" onClick={() => selectShown(false)} disabled={!visibleSources.length}>{query ? "Clear shown" : "Clear"}</Button>
              </div>}
            </div>
            {limitedAccounts.length ? <div className={styles.bulkLimits}><span>{formatCount(limitedAccounts.length, language)} limited · </span><Button tone="link" onClick={() => removeLimits(model.sources.flatMap(source => source.streams))}>Remove all limits</Button></div> : null}
            {hiddenTickedSummary ? <div className={styles.hiddenTicked}>
              <span>{hiddenTickedSummary}</span>
              <Button tone="link" type="button" className={styles.fieldBulkAction} onClick={clearSearch}>Show all</Button>
            </div> : null}
            {noMatch}
            {services.map(([service, accounts]) => <section key={service} className={styles.serviceGroup} hidden={!accounts.some(source => visibleSources.includes(source))}>
              {accounts.length > 1 ? serviceHead(accounts) : null}
              {accounts.map((source) => {
              const isHidden = !visibleSources.includes(source);
              const visibleIndex = visibleSources.indexOf(source);
              return (
                <SourceRow
                  continuous={accessMode === "continuous"}
                  formId={plainForm ? PICK_FORM_ID : undefined}
                  grouped={accounts.length > 1}
                  shownAccount={accountLabels.get(source.connectionId || source.id) ?? ""}
                  active={visibleIndex >= 0 && visibleIndex === activeIndex}
                  fieldSelection={fieldSelection}
                  hidden={isHidden}
                  initiallyOpen={openKinds}
                  key={source.id}
                  showAllTypes={scriptsPending}
                  onRemoveLimits={(streamId) => removeLimits(source.streams.filter(stream => stream.id === streamId))}
                  onSelectAll={(streamId) => selectFields(streamId, true)}
                  onSelectNone={(streamId) => selectFields(streamId, false)}
                  onToggleField={toggleField}
                  onToggleSource={(checked) => toggleSource(source.id, checked)}
                  onToggleStream={(streamName) => toggleStream(source.id, streamName)}
                  ranges={ranges}
                  searchQuery={query}
                  selection={selection}
                  setRange={setRange}
                  source={source}
                />
              );
            })}</section>)}
          </>
        )}
        {technical.length ? (
          <TechnicalDisclosure label={technicalListLabel(technical.length, language)} open={Boolean(query)}>
            {technical.map(({ source, stream }) => (
              <div key={stream.id} className={styles.streamList}>
                <p className="rr-g-second"><bdi>{source.name}</bdi>{accountLabels.get(source.connectionId || source.id) ? <> · <bdi>{accountLabels.get(source.connectionId || source.id)}</bdi></> : null}</p>
                {review ? <ReviewStreamRow stream={stream} limit={review.facts.limits[stream.id]} /> : (
                  <StreamRow
                    continuous={accessMode === "continuous"}
                    formId={plainForm ? PICK_FORM_ID : undefined}
                    onRemoveLimits={() => removeLimits([stream])}
                    onSelectAll={() => selectFields(stream.id, true)}
                    onSelectNone={() => selectFields(stream.id, false)}
                    onToggle={() => toggleStream(source.id, stream.name)}
                    onToggleField={(fieldName, checked) => toggleField(stream.id, fieldName, checked)}
                    ranges={ranges}
                    searchQuery={query}
                    selected={Boolean(selection[source.id]?.[stream.name])}
                    selectedFields={fieldSelection[stream.id] ?? {}}
                    setRange={setRange}
                    source={source}
                    stream={stream}
                  />
                )}
              </div>
            ))}
          </TechnicalDisclosure>
        ) : null}
        {/* Closes the list whether or not the person opens the field choices, as on the server's page. */}
        {model.sources.length ? <p className="rr-g-second" data-approval-record-identifiers>{recordIdentifierDisclosure}</p> : null}
      </section>
    </RowGroup>
  );
  // Identity stays outside the disabled form controls, including when a decision is pending.
  const [identity, ...controls] = approvalSections<ReactNode>({
    identity: <WhoIsAsking key="identity" client={model.client} purpose={purposeLine(model, vouchedName)} unchecked={review && !review.facts.identityChecked ? { claimedName: review.facts.claimedName } : undefined} />,
    duration: model.sources.length ? <Fragment key="duration">{duration}</Fragment> : null,
    after: afterYouAllow ? <Fragment key="after">{afterYouAllow}</Fragment> : null,
    read: <Fragment key="read">{read}</Fragment>,
  });

  return (
    <div ref={pageRef} className={styles.page} data-approval-page data-review={review?.technicalHref ? "" : undefined} data-hydrated={clock === null ? "false" : "true"}>
      {review?.technicalHref ? null : <DataConnectMark address={dataConnectAddress} />}
      <TaskPage
        mark={<ClientMark client={model.client} />}
        stickySubmit
        submitPinned={barPinned}
        submit={decision}
        technical={review?.technicalHref ?? technicalHref}
        technicalFold={review ? review.technical : technicalHref ? undefined : <pre>{JSON.stringify(model, null, 2)}</pre>}
        intro={model.approver ? <ApprovingAsLine name={model.approver.name} ready={notYouToken !== null} /> : undefined}
        title={(review ? approvalReviewHeadline : approvalHeadline)(vouchedName, model.sources.map(source => source.name))}
      >
        {model.approver ? <NotYouForm challenge={model.challenge} csrfToken={notYouToken} /> : null}
        {failure ? (
          <p role="alert" ref={failureRef}>
            <StateMark tone="attention">{failure}</StateMark>
          </p>
        ) : null}
        <div data-approval-terms>
          {identity}
          <fieldset disabled={busy} className={styles.controls} data-approval-groups>
            {controls}
          </fieldset>
        </div>
        {policyLinks.length > 0 ? (
          <div className={`rr-g-links ${styles.endNotes}`}>
            {policyLinks.map((link) => (
              <OpenExternalLink href={link.href} key={link.href} rel="noopener noreferrer nofollow" target="_blank">
                <bdi>{model.client.name}</bdi>'s {plainCopy(link.label).toLowerCase()}
              </OpenExternalLink>
            ))}
          </div>
        ) : null}
      </TaskPage>
    </div>
  );
}

// One composed control, not a picker plus a redundant echo: the summary line
// only appears when it says something the picker itself can't — "Until I remove it"
// disables and greys the date input, so that state needs a plain-text
// confirmation the picker alone doesn't give.
function GrantExpiryControls({ choice, setChoice, expiry, setExpiry, options, bounds, zone }: {
  choice: string;
  setChoice: (value: string) => void;
  expiry: string;
  setExpiry: (value: string) => void;
  options: ConsentScreenModel["grantExpiry"]["options"];
  /** The days "Pick a date" accepts in `zone` ("" for UTC), as the server checks them. */
  bounds: { min: string; max: string };
  zone: string;
}) {
  const { language } = usePersonDate();
  // Quick-fill chips come from the server's own bounded option set, so the
  // page cannot offer a duration the accept route would reject. The bare date
  // input still accepts any date the server's bounds allow.
  return <div className={styles.grantExpiryRow}>
    {[{id:"once",label:approvalDurationChoiceLabels["24h"],days:null}, ...options, {id:"custom",label:approvalDurationChoiceLabels.custom,days:null}].map(option =>
      <Button tone="outlined" className={styles.chip} data-approval-duration-choice aria-pressed={choice === option.id} key={option.id}
        onClick={() => setChoice(option.id)}>
        {option.label}
      </Button>)}
    {choice === "custom" ? <label className={styles.dateControl}>
      <span>{zone ? approvalEndDateLabel : approvalEndDateLabelUtc}</span>
      <CalendarDateInput data-approval-end-date aria-label={zone ? approvalEndDateLabel : approvalEndDateLabelUtc} className={styles.dateInput} min={bounds.min} max={bounds.max} value={expiry} onChange={event => setExpiry(event.target.value)} />
    </label> : null}
  </div>;
}

export function ConsentInterrupted({ address, message = approvalSubmissionInterrupted }: {
  address?: string | undefined;
  message?: string;
}) {
  return (
    <main className={styles.page} data-approval-page>
      <DataConnectMark address={address} />
      <TaskPage
        title={message}
        intro={<span role="alert">{approvalTryAgainFromApp}</span>}
        submit={<BackToApps label="Back to Apps" />}
      />
    </main>
  );
}

function BackToApps({ label = "Apps" }: { label?: string }) {
  return <a className={buttonClass({ tone: "outlined" })} href="/apps">{label}</a>;
}

/** `appName` is the name this server vouches for, or null: the page then says "this app" and repeats no claimed name. */
export function ConsentFinished({ appName, allowed, reopened }: {
  appName: string | null;
  allowed: boolean;
  reopened?: { refusedByOwner: boolean };
}) {
  const middle = approvalSentenceName(appName, "middle");
  const start = approvalSentenceName(appName);
  const title = allowed
    ? reopened ? approvalAllowed(middle) : `Done. ${start} can now read what you chose.`
    : approvalRefused(reopened?.refusedByOwner === true ? middle : start, reopened?.refusedByOwner === true);
  return (
    <main className={styles.page}>
      <DataConnectMark />
      <TaskPage
        intro={reopened ? undefined : allowed ? `You can close this page and go back to ${middle}.` : "You can close this page."}
        submit={reopened ? <BackToApps /> : undefined}
        title={title}
      />
    </main>
  );
}

function DataConnectMark({ address }: { address?: string | undefined }) {
  // An address that cannot be read is left out, not shown as given.
  const place = address ? approvalServerPlace(address) : "";
  return (
    <header className={styles.railFooter} data-approval-brand>
      <a className={styles.railFooter} href="/">
        <BrandMark />
        <span>DataConnect</span>
      </a>
      {place ? <span className="pdpp-caption">{place}</span> : null}
    </header>
  );
}
