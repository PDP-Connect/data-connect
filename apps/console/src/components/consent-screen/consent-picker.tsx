// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

/**
 * The page where the person picks what an app may read: who is asking and what happens afterwards beside one row per
 * data source, and a foot that says what Allow gives and until when (apps/console/GRAMMAR.md 7).
 *
 * It is a change of view over the same model and decision as before: the facts come from the authorization server's
 * consent challenge (`ConsentScreenModel`), the sentences from `@pdpp/display`, and the server still checks every
 * field of what is sent. Before its scripts run it is a plain form; `consent-form-decision.ts` reads what it posts.
 */

import { grantExpiryDateBounds, resolveGrantExpiry } from "pdpp-reference-implementation/hosted-mcp-grant-expiry";
import {
  approvalBarPinned,
  approvalBrowserZone,
  approvalCheckDates,
  approvalChooseEndDate,
  approvalDurationChoiceLabels,
  approvalEnd,
  approvalEndDateLabel,
  approvalEndDateLabelUtc,
  approvalEndDayPrefill,
  approvalEndOfDay,
  approvalLabels,
  approvalNothingCopied,
  approvalPickerNote,
  approvalSourceMatches,
  approvalSourceSearchFrom,
  approvalSourceWords,
  approvalSubmissionInterrupted,
  approvalSummaryWords,
  approvalZoneChanged,
  groupApprovalSources,
  HOSTED_SINGLE_USE_TTL_MS,
} from "@pdpp/display";
import { countWords } from "@pdpp/display/plain-words";
import {
  approvalBulkLabels,
  approvalChooseSource,
  approvalChosenCount,
  approvalFootWords,
  approvalLimitLabels,
  approvalMoreLabels,
  approvalChosenUnlisted,
  approvalNotInSelectAll,
  approvalOpenToChoose,
  approvalPickerAfter,
  approvalPickerHeadline,
  approvalPickerIdentity,
  approvalRecordParts,
  approvalRowTypeCount,
  approvalSomeLimited,
} from "../../../../../reference-implementation/vendor/display/src/identity/approval-words.ts";
import { approvalHiddenTickedSummary, approvalRowAccounts, approvalServiceGroupKey, approvalShortTypeNames } from "../../../../../reference-implementation/vendor/display/src/identity/approval-sources.ts";
import { IcInput } from "@pdpp/brand-react";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { OpenExternalLink } from "@/app/(console)/components/open-external-link.tsx";
import { StateMark } from "@/app/(console)/components/state-mark.tsx";
import { CalendarDateInput } from "@/app/(console)/history/calendar-date-input.tsx";
import { usePersonDate } from "@/app/(console)/history/person-date-context.tsx";
import { TechnicalRequest } from "@/app/consent/technical-request.tsx";
import { Select } from "@/components/ui/select.tsx";
import { Button, buttonClass } from "../../app/(console)/components/button.tsx";
import { SourceName } from "../source-name.tsx";
import { ApprovingAsLine, NotYouForm, useNotYou } from "./approving-as.tsx";
import { PICK_FIELD, PICK_FORM_ID, pickerSources, selectionFromFields } from "./consent-form-decision.ts";
import { leftColumnStays, leftColumnVariables } from "./left-column.ts";
import type {
  ConsentActionResult,
  ConsentDecision,
  ConsentScreenModel,
  ConsentSourceModel,
  ConsentStreamModel,
} from "./consent-screen-model.ts";
import { clientPublishedLinks, plainCopy } from "./consent-screen-model.ts";
import {
  AllowButton,
  ApprovalSourceMark,
  ClientMark,
  clientTrustFacts,
  ConsentFinished,
  ConsentInterrupted,
  DataConnectMark,
  displayedAccounts,
  fieldDisplayLabel,
  initialSelection,
  matchingSources,
  searchDepth,
  purposeLine,
  searchQueryFor,
  type SelectionState,
  usePersonClock,
  vouchedAppName,
} from "./consent-screen-parts.tsx";
import { ordinaryListsChosen, withBulkChoice } from "./consent-stream-presentation.ts";
import { humanDate, limitSummary } from "./limit-summary.ts";
import styles from "./consent-screen.module.css";

interface FieldSelectionState {
  [streamId: string]: {
    [fieldName: string]: boolean;
  };
}

type Ranges = Record<string, { since: string; until: string }>;

export interface ConsentPickerProps {
  /** This DataConnect's public origin; the header says where it is in people's words. */
  dataConnectAddress?: string;
  demoOnly?: boolean;
  model: ConsentScreenModel;
  /** Start with every source's types showing. */
  openKinds?: boolean;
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
  /**
   * The page that shows the request as sent. With it the page carries a link to the technical details and none of
   * that text inline: the text is as long as the request, and every byte of the page crosses a slow link first.
   */
  technicalHref?: string;
  /** Where the same text is read when the person opens technical details in place. */
  technicalSource?: string;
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

/** A saved limit counts while its type is chosen; on an unticked type it is kept for when that type is ticked again. */
function limitedNow(source: ConsentSourceModel, { fieldSelection, ranges, selection }: Pick<RowChoices, "fieldSelection" | "ranges" | "selection">, language: string): boolean {
  return source.streams.some(stream => selection[source.id]?.[stream.name]
    && streamLimitSummary(stream, fieldSelection[stream.id] ?? {}, language, ranges[stream.id]));
}

/** What the person can change about one source and its types; the rows share it. */
interface RowChoices {
  fieldSelection: FieldSelectionState;
  ranges: Ranges;
  selection: SelectionState;
  searchQuery: string;
  removeLimits: (streams: readonly ConsentStreamModel[]) => void;
  selectFields: (stream: ConsentStreamModel, all: boolean) => void;
  setRange: (streamId: string, key: "since" | "until", value: string) => void;
  toggleField: (streamId: string, fieldName: string, checked: boolean) => void;
  toggleSource: (source: ConsentSourceModel, checked: boolean) => void;
  toggleStream: (sourceId: string, streamName: string) => void;
}

/** One type of data in a source's opened list: its own tick, and its limits on fields and dates. */
function TypeRow({ choices, formId, scripted, searchFields, source, stream }: {
  choices: RowChoices;
  formId: string | undefined;
  scripted: boolean;
  /** The search matched this source by a field's name only, so the type holding that field shows its limits. */
  searchFields: boolean;
  source: ConsentSourceModel;
  stream: ConsentStreamModel;
}) {
  const [limiting, setLimiting] = useState(false);
  const { language } = usePersonDate();
  const { searchQuery } = choices;
  const selected = Boolean(choices.selection[source.id]?.[stream.name]);
  const selectedFields = choices.fieldSelection[stream.id] ?? {};
  const range = choices.ranges[stream.id] ?? { since: "", until: "" };
  const limits = streamLimitSummary(stream, selectedFields, language, range);
  const hasFieldMatch = searchFields && stream.fields.some(field => searchQueryFor(fieldDisplayLabel(field)).includes(searchQuery));
  const showLimits = hasFieldMatch || limiting;
  const tickId = `consent-${stream.id}-tick`;
  const bulkId = `consent-${stream.id}-bulk`;
  const emptyId = `consent-${stream.id}-empty`;
  const limitsId = `consent-${stream.id}-limits`;
  const sinceInputId = `consent-${stream.id}-since`;
  const untilInputId = `consent-${stream.id}-until`;
  const describedBy = [stream.inventoryOnly ? bulkId : "", stream.nothingCopied ? emptyId : ""].filter(Boolean).join(" ");

  return (
    <div className={styles.type} data-approval-type>
      <div className={styles.typeHead}>
        <input
          aria-describedby={describedBy || undefined}
          checked={selected}
          form={formId}
          id={tickId}
          name={formId ? PICK_FIELD.stream : undefined}
          onChange={() => choices.toggleStream(source.id, stream.name)}
          type="checkbox"
          value={formId ? stream.id : undefined}
        />
        <div className={styles.typeText}>
          <label className={styles.typeName} htmlFor={tickId}><bdi>{stream.label}</bdi></label>
          {stream.inventoryOnly ? <span className={styles.note} id={bulkId}>{approvalNotInSelectAll}</span> : null}
          {stream.nothingCopied ? <span className={styles.note} data-nothing-copied id={emptyId}>{approvalNothingCopied}</span> : null}
          {limits ? <span className={styles.note}>{limits}</span> : null}
        </div>
        {scripted ? <span className={styles.typeActions}>
          <Button tone="link" aria-controls={limitsId} aria-expanded={showLimits} aria-label={`${limits ? approvalLimitLabels.change : approvalLimitLabels.add}, ${stream.label}`} disabled={hasFieldMatch} onClick={() => setLimiting(value => !value)}>
            {limits ? approvalLimitLabels.change : approvalLimitLabels.add}
          </Button>
          {limits ? <Button tone="link" onClick={() => choices.removeLimits([stream])}>{approvalLimitLabels.remove}</Button> : null}
        </span> : null}
      </div>
      {showLimits ? (
        <div className={styles.limits} id={limitsId}>
          {stream.sentence ? <p className={styles.note} data-approval-stream-description><bdi>{plainCopy(stream.sentence)}</bdi></p> : null}
          {stream.timePhrase ? (
            <div className={styles.streamRange}>
              {stream.timeMeaning ? <p className={styles.timeMeaning}>Dates use: <bdi>{stream.timeMeaning}</bdi></p> : null}
              {range.since || range.until ? (
                <span className={styles.caption}>{dataRangeSummary(stream, range, language)}</span>
              ) : null}
              <div><label className={styles.caption} htmlFor={sinceInputId}>From</label>
                <CalendarDateInput
                  aria-label={`${stream.timePhrase} since`}
                  className={styles.dateInput}
                  id={sinceInputId}
                  onChange={(e) => choices.setRange(stream.id, "since", e.target.value)}
                  max={range.until || undefined}
                  value={range.since}
                />
              </div><div><label className={styles.caption} htmlFor={untilInputId}>To</label>
                <CalendarDateInput
                  aria-label={`${stream.timePhrase} until`}
                  className={styles.dateInput}
                  id={untilInputId}
                  onChange={(e) => choices.setRange(stream.id, "until", e.target.value)}
                  min={range.since || undefined}
                  value={range.until}
                /></div>
            </div>
          ) : (
            <p className={`${styles.caption} ${styles.streamRange}`}>No date range for this type of data.</p>
          )}
          {range.since && range.until && range.until < range.since ? <p role="alert">To must be on or after From.</p> : null}
          {stream.fields.length > 0 ? (
            <fieldset className={styles.fieldList}>
              <legend className={`${styles.caption} ${styles.fieldPanelLegend}`}>
                <span>Fields</span>
                <span className={styles.fieldBulkActions}>
                  <Button tone="link" className={styles.fieldBulkAction} onClick={() => choices.selectFields(stream, true)}>Select all</Button>
                  <span aria-hidden="true">·</span>
                  <Button tone="link" className={styles.fieldBulkAction} onClick={() => choices.selectFields(stream, false)}>Select none</Button>
                </span>
              </legend>
              {stream.fields.map((field) => (
                <label className={styles.fieldOption} key={field.name}>
                  <input
                    checked={Boolean(selectedFields[field.name])}
                    disabled={field.required}
                    onChange={(event) => choices.toggleField(stream.id, field.name, event.target.checked)}
                    type="checkbox"
                  />
                  <span>
                    <span className={styles.caption}><bdi>{searchQuery && searchQueryFor(fieldDisplayLabel(field)).includes(searchQuery) ? <mark>{fieldDisplayLabel(field)}</mark> : fieldDisplayLabel(field)}</bdi></span>
                    {field.required && <span className={styles.fieldRequired}>Always included</span>}
                    {field.description && <span className={styles.note}><bdi>{plainCopy(field.description)}</bdi></span>}
                  </span>
                </label>
              ))}
            </fieldset>
          ) : (
            <p className={styles.caption}>
              {stream.fieldsTotal > 0
                ? `This request includes all ${stream.fieldsTotal} fields in ${stream.label.toLowerCase()}.`
                : `This request includes every field in ${stream.label.toLowerCase()}.`}
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** What a closed row lists: what the source holds, by short names; the types no bulk choice reaches are left to the opened list. */
function previewLabels(source: ConsentSourceModel): string[] {
  const ordinary = source.streams.filter(stream => !stream.inventoryOnly);
  return approvalShortTypeNames(source.name, (ordinary.length ? ordinary : source.streams).map(stream => stream.label));
}

/** One data source: its tick, its account, what it holds, and the control that opens its types. */
function SourceRow({ account, active, choices, formId, hidden, initiallyOpen, scripted, source }: {
  account: string;
  active: boolean;
  choices: RowChoices;
  /** The plain form this source's ticks belong to, so a browser without scripts can still send them. */
  formId: string | undefined;
  hidden: boolean;
  initiallyOpen: boolean;
  /**
   * False for the page as served, before its scripts have run: each type has its own box and its list is open; the
   * source's own box, the counts and the button that opens a list are what a script adds, so they are not drawn.
   */
  scripted: boolean;
  source: ConsentSourceModel;
}) {
  const { language } = usePersonDate();
  const { searchQuery, selection } = choices;
  const total = source.streams.length;
  const chosen = source.streams.filter(stream => selection[source.id]?.[stream.name]).length;
  const limited = limitedNow(source, choices, language);
  const allSelected = ordinaryListsChosen(source, selection[source.id]);
  const [isOpen, setIsOpen] = useState(initiallyOpen || source.streams.some((s) => s.selected));
  const depth = searchQuery ? searchDepth(source, account, searchQuery) : "source";
  // A search opens a row when the match is inside it, but closing one must still work while filtering. A fold made during a search
  // belongs to that query only: it is ignored once the query changes, and the row's own state is left alone.
  const [searchFold, setSearchFold] = useState<{ query: string; open: boolean } | null>(null);
  const searchOpen = searchQuery && searchFold?.query === searchQuery ? searchFold.open : null;
  const expanded = searchOpen ?? (isOpen || depth !== "source");
  const toggle = () => searchQuery ? setSearchFold({ query: searchQuery, open: !expanded }) : setIsOpen(!expanded);
  const archiveLine = source.archived ? source.archiveNote ?? account : "";
  // An older server sent the full archive name and put its note in the account field.
  const shownAccount = source.archived && source.archiveNote === undefined ? "" : account;
  const count = approvalRowTypeCount(chosen, total, language);
  const countLabel = `${count.count} ${count.noun}${limited ? `, ${approvalSomeLimited}` : ""}`;
  const rowName = [source.name, shownAccount].filter(Boolean).join(", ");
  // The closed row's own line leaves out the types no bulk choice reaches, so a ticked one is named beside it. Where a source holds
  // no others, its line lists them all, and naming the ticked ones helps only while some are not.
  const alsoChosen = chosen < total || source.streams.some(stream => !stream.inventoryOnly)
    ? source.streams.filter(stream => stream.inventoryOnly && selection[source.id]?.[stream.name]).map(stream => stream.label) : [];
  const alsoChosenLine = alsoChosen.length ? `${alsoChosen.length < chosen ? approvalChosenUnlisted.also : approvalChosenUnlisted.only} ${alsoChosen.join(", ")}` : "";
  // The types no bulk choice reaches stand last, each with its own tick.
  const types = [...source.streams].sort((a, b) => Number(Boolean(a.inventoryOnly)) - Number(Boolean(b.inventoryOnly)));

  return (
    <div className={styles.source} data-active={active} data-approval-source hidden={hidden}>
      <div className={styles.pickRow} data-account-head data-approval-source-head data-open={expanded && scripted ? "" : undefined}>
        <label className={styles.pickLabel} data-approval-source-label>
          {scripted ? (
            <input
              aria-label={`${[rowName, archiveLine].filter(Boolean).join(", ")}, ${[countLabel, alsoChosenLine].filter(Boolean).join(". ")}`}
              checked={allSelected}
              disabled={!source.streams.some(stream => !stream.inventoryOnly)}
              onChange={(e) => choices.toggleSource(source, e.target.checked)}
              ref={(el) => {
                if (el) el.indeterminate = chosen > 0 && !allSelected;
              }}
              type="checkbox"
            />
          ) : <span aria-hidden="true" className={styles.boxSpace} />}
          <span aria-hidden="true" className={styles.mark}><ApprovalSourceMark source={source} /></span>
          <span className={styles.pickText}>
            <span className={styles.pickName}>
              <span><SourceName value={source.name} /></span>
              {shownAccount ? <span className={styles.account} data-approval-account><SourceName value={shownAccount} /></span> : null}
            </span>
            {archiveLine ? <span className={styles.note}><bdi>{archiveLine}</bdi></span> : null}
            <span className={styles.preview} data-approval-type-preview>
              {previewLabels(source).map((label, index) => <Fragment key={index}>{index ? ", " : null}<bdi>{label}</bdi></Fragment>)}
            </span>
            {alsoChosenLine && !expanded ? <span className={styles.note} data-approval-also-chosen><bdi>{alsoChosenLine}</bdi></span> : null}
          </span>
        </label>
        {scripted ? (
          <Button tone="quiet" aria-expanded={expanded} aria-controls={`types-${source.id}`} className={styles.open} data-approval-disclosure onClick={toggle}>
            <span data-approval-type-count>{count.count}{" "}<span className={styles.countNoun}>{count.noun}</span>{limited ? <span> · {approvalSomeLimited}</span> : null}</span>
            <span className="sr-only">, types of data for {rowName}</span>
            <span aria-hidden="true" className={styles.chevron} data-open={expanded} />
          </Button>
        ) : null}
      </div>
      <div className={styles.types} data-approval-streams id={`types-${source.id}`} hidden={scripted && !expanded}>
        {types.map(stream => <TypeRow choices={choices} formId={formId} key={stream.id} scripted={scripted} searchFields={depth === "fields"} source={source} stream={stream} />)}
      </div>
    </div>
  );
}

/** The day, or the time under two days away, without the "until" the foot says itself. */
function endShown(end: string | number, clock: { now: number; timeZone: string; language: string }): string {
  return approvalEnd(end, clock).replace(/^until\s+/u, "");
}

/** When a length on the list ends if Allow is pressed now; null for no end and for a day picked by hand. */
function lengthEnd(choice: string, now: number): string | number | null {
  if (choice === "once") return now + HOSTED_SINGLE_USE_TTL_MS;
  const expiry = resolveGrantExpiry(choice, "continuous", now);
  return "expiresAt" in expiry ? expiry.expiresAt ?? null : null;
}

/**
 * The control in the foot: a real select, so a phone uses its own list and a keyboard works, under a label drawn
 * to read as part of the sentence.
 */
function LengthSelect({ choice, clock, drawn, formId, options, onChoose }: {
  choice: string;
  clock: { now: number; timeZone: string } | null;
  drawn: string;
  formId: string | undefined;
  options: ConsentScreenModel["grantExpiry"]["options"];
  onChoose: (value: string) => void;
}) {
  const { language } = usePersonDate();
  const list = [
    { id: "once", label: approvalDurationChoiceLabels["24h"] },
    ...options,
    // A day picked by hand needs the page's scripts.
    ...(clock ? [{ id: "custom", label: approvalDurationChoiceLabels.custom }] : []),
  ];
  const labelled = (option: { id: string; label: string }) => {
    const end = clock?.timeZone && option.id !== "custom" ? lengthEnd(option.id, clock.now) : null;
    return end !== null && clock ? `${option.label} · ${endShown(end, { ...clock, language })}` : option.label;
  };
  return (
    <span className={styles.length} data-approval-duration data-bare={drawn ? undefined : ""}>
      <span aria-hidden="true" className={styles.lengthDrawn}>
        {drawn ? <span data-approval-duration-drawn>{drawn}</span> : null}
        <span className={styles.chevron} data-open />
      </span>
      <Select aria-label={approvalLabels.duration} className={styles.lengthSelect} form={formId} name={PICK_FIELD.duration} onChange={event => onChoose(event.target.value)} value={choice}>
        {list.map(option => <option key={option.id} value={option.id}>{labelled(option)}</option>)}
      </Select>
    </span>
  );
}

export function ConsentPicker({
  acceptAction,
  allowFormAction,
  dataConnectAddress,
  demoOnly = false,
  denyFormAction,
  model: inputModel,
  openKinds = false,
  problem,
  rejectAction,
  technicalHref,
  technicalSource,
}: ConsentPickerProps) {
  const { language } = usePersonDate();
  const vouchedName = vouchedAppName(inputModel.client, true);
  // A picker leaves out types an owner cannot choose.
  const model = useMemo(() => ({ ...inputModel, sources: pickerSources(inputModel.sources) }), [inputModel]);
  const notYouToken = useNotYou(Boolean(model.approver));
  const [selection, setSelection] = useState<SelectionState>(() => initialSelection(model.sources));
  const [fieldSelection, setFieldSelection] = useState<FieldSelectionState>(() => initialFieldSelection(model.sources));
  const [ranges, setRanges] = useState<Ranges>({});
  const [showMore, setShowMore] = useState(false);
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const identityRef = useRef<HTMLElement>(null);
  const afterRef = useRef<HTMLElement>(null);
  const footRef = useRef<HTMLElement>(null);
  const failureRef = useRef<HTMLParagraphElement>(null);
  // Whether the foot is pinned to the window: only while it takes at most a third of the window's height.
  // It measures the same pinned or not, so this never flips itself back.
  const [pinned, setPinned] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [expiry, setExpiry] = useState("");
  const [durationChoice, setDurationChoice] = useState(model.grantExpiry.defaultId);
  const noEndDate = durationChoice === "never";
  const accessMode = durationChoice === "once" ? "single_use" : "continuous";
  const submitting = useRef(false);
  const [submitState, setSubmitState] = useState<"idle" | "submitting" | "failed">("idle");
  const [completed, setCompleted] = useState<"accept" | "reject" | null>(null);
  const [submitError, setSubmitError] = useState<Extract<ConsentActionResult, { ok: false }> | null>(null);
  // Allow and Deny are plain form posts until the page's scripts run (see consent-form-decision.ts).
  const plainForm = allowFormAction !== undefined;
  const formId = plainForm ? PICK_FORM_ID : undefined;
  // The reason a form post came back here stays until the person tries again.
  const [problemOpen, setProblemOpen] = useState(true);
  // Read the browser's clock after hydration. Before then the page claims no date.
  const [clock, setClock] = usePersonClock();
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

  // The foot's height is the same pinned or not, so the answer holds until the window or the foot's words change.
  // While it is pinned the window scrolls a focused control clear of it. The left column stays in view only while
  // its lower part keeps a usable height under everything the styles take from the window (left-column.ts); the
  // styles decide at which widths.
  useEffect(() => {
    const foot = footRef.current;
    const grid = gridRef.current;
    const identity = identityRef.current;
    if (!foot || !grid || !identity) return;
    const root = document.documentElement;
    const measure = () => {
      const footHeight = foot.getBoundingClientRect().height;
      const identityHeight = identity.getBoundingClientRect().height;
      const pin = approvalBarPinned(footHeight, window.innerHeight);
      setPinned(pin);
      root.style.scrollPaddingBottom = pin ? `${footHeight}px` : "";
      const column = { identity: identityHeight, foot: pin ? footHeight : 0 };
      for (const [name, value] of Object.entries(leftColumnVariables(column))) grid.style.setProperty(name, value);
      grid.toggleAttribute("data-stick", leftColumnStays({ ...column, after: afterRef.current?.scrollHeight ?? 0, viewport: window.innerHeight }));
    };
    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(foot);
    observer?.observe(identity);
    if (afterRef.current) observer?.observe(afterRef.current);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
      root.style.scrollPaddingBottom = "";
    };
  }, [completed]);
  // A failed approval is said in the page, so bring it into view.
  useLayoutEffect(() => {
    failureRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [submitError]);

  // A browser that ticked a type or chose a length before the scripts arrived holds that in the form, not in this
  // page's state. Take it in once, as the form is attached (never drop a tick), so Allow, the counts and the next press
  // agree with what is on screen.
  const tookFormTicks = useRef(false);
  const takeFormTicks = (form: HTMLFormElement | null) => {
    if (!form || tookFormTicks.current) return;
    tookFormTicks.current = true;
    const fields = new FormData(form);
    const ticked = selectionFromFields(model.sources, fields);
    setSelection(previous => Object.fromEntries(model.sources.map(source => [
      source.id,
      Object.fromEntries(source.streams.map(stream => [stream.name, Boolean(ticked[source.id]?.[stream.name] || previous[source.id]?.[stream.name])])),
    ])));
    const length = fields.get(PICK_FIELD.duration);
    if (typeof length === "string") setDurationChoice(length);
  };

  const serviceKey = (source: ConsentSourceModel) => approvalServiceGroupKey(source.connectorId ?? "", source.name);
  // Accounts of one service stand together; each row says which account it is.
  const ordered = useMemo(() => groupApprovalSources(model.sources, serviceKey).flat(), [model.sources]);
  const accountLabels = useMemo(() => displayedAccounts(inputModel.sources), [inputModel.sources]);
  const rowAccounts = useMemo(() => approvalRowAccounts(ordered.map(source => ({
    key: source.id,
    service: serviceKey(source),
    account: accountLabels.get(source.connectionId || source.id) ?? "",
  }))), [accountLabels, ordered]);
  const chosenSources = model.sources.flatMap(source => {
    const streams = source.streams.filter(stream => selection[source.id]?.[stream.name]);
    return streams.length ? [{ source, streams }] : [];
  });

  const query = searchQueryFor(search);
  const visibleSources = useMemo(() => matchingSources(ordered, accountLabels, query), [accountLabels, ordered, query]);
  const hiddenTickedCount = chosenSources.filter(({ source }) => !visibleSources.includes(source)).length;
  const hiddenTickedSummary = approvalHiddenTickedSummary(hiddenTickedCount, chosenSources.length - hiddenTickedCount);
  const activeSource = visibleSources[activeIndex];
  // Enter ticks or unticks a found source; one with only types that take their own tick has to be opened.
  const activeCue = !activeSource ? ""
    : !activeSource.streams.some(stream => !stream.inventoryOnly) ? approvalOpenToChoose
      : `Enter ${ordinaryListsChosen(activeSource, selection[activeSource.id]) ? "unticks" : "ticks"} it.`;
  const found = activeSource ? `${activeSource.name}, ${rowAccounts.get(activeSource.id) || "data source"}. ${activeCue}`
    : query ? approvalSourceMatches(visibleSources.length, model.sources.length, language) : "";
  // Chosen sources that the search hides are said too, in the words the page shows.
  const searchStatus = hiddenTickedSummary ? `${found.replace(/\.$/u, "")}. ${hiddenTickedSummary}` : found;
  function clearSearch() {
    setSearch("");
    setActiveIndex(-1);
    searchRef.current?.focus();
  }

  const choices: RowChoices = {
    fieldSelection,
    ranges,
    selection,
    searchQuery: query,
    removeLimits(streams) {
      const ids = new Set(streams.map(stream => stream.id));
      const fields = Object.fromEntries(streams.map(stream => [stream.id, Object.fromEntries(stream.fields.map(field => [field.name, true]))]));
      setFieldSelection(previous => ({ ...previous, ...fields }));
      setRanges(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => !ids.has(id))));
    },
    selectFields(stream, selectAll) {
      setFieldSelection(previous => ({
        ...previous,
        [stream.id]: Object.fromEntries(stream.fields.map((field) => [field.name, selectAll || field.required])),
      }));
    },
    setRange(streamId, key, value) {
      setRanges(previous => ({
        ...previous,
        [streamId]: { since: previous[streamId]?.since ?? "", until: previous[streamId]?.until ?? "", [key]: value },
      }));
    },
    toggleField(streamId, fieldName, checked) {
      setFieldSelection(previous => ({
        ...previous,
        [streamId]: { ...previous[streamId], [fieldName]: checked },
      }));
    },
    toggleSource(source, checked) {
      setSelection(previous => ({ ...previous, [source.id]: withBulkChoice(source, checked, previous[source.id]) }));
    },
    toggleStream(sourceId, streamName) {
      setSelection(previous => ({
        ...previous,
        [sourceId]: { ...previous[sourceId], [streamName]: !previous[sourceId]?.[streamName] },
      }));
    },
  };

  function selectShown(checked: boolean) {
    setSelection(previous => ({ ...previous, ...Object.fromEntries(visibleSources.map(source => [
      source.id, withBulkChoice(source, checked, previous[source.id]),
    ])) }));
  }

  const allStreams = model.sources.flatMap(source => source.streams);
  const limitedSources = model.sources.filter(source => limitedNow(source, choices, language));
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
    } else if (e.key === "Enter" && activeSource) {
      e.preventDefault();
      choices.toggleSource(activeSource, !ordinaryListsChosen(activeSource, selection[activeSource.id]));
    } else if (e.key === "Escape") {
      setSearch("");
      setActiveIndex(-1);
    }
  }

  /**
   * The decision, in the shape the challenge API accepts. Only sources with at
   * least one chosen stream are included: a source checked but fully narrowed
   * to nothing is not a grant, and submitting it would make the server reject
   * the whole approval for an empty stream set. It is built at the press on Allow,
   * and that press is the person's confirmation, so it says so.
   */
  function buildDecision(): ConsentDecision {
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
      confirmed: true,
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
    if (demoOnly) {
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
  const busy = submitState === "submitting";
  // The scripts have run once the clock is read; until then the page is only what the server sent.
  const hydrated = clock !== null;
  // The page as served, before its scripts have run. It shows what is true without them (the choices, the form), and
  // leaves out what only a script can do: the counts, the reason Allow is blocked, and the controls that would do nothing.
  const scripted = !plainForm || hydrated;
  const offersSources = model.sources.length > 0;
  const oneSource = model.sources.length === 1;
  const failure = submitError?.message ?? (problemOpen ? problem : undefined);
  // One fact greys Allow and picks the reason the foot gives; the server still decides what may be approved.
  const allowBlocked = nothingChosen || invalidRange || invalidExpiry;
  const reason = !offersSources || !scripted ? ""
    : nothingChosen ? approvalChooseSource
      : invalidExpiry ? (expiry ? `Choose a date from ${humanDate(endBounds.min, language)} to ${humanDate(endBounds.max, language)}.` : approvalChooseEndDate)
        : invalidRange ? approvalCheckDates : "";

  // What the foot's sentence says between the count and the control, and what the control reads. A length whose
  // date the page cannot know yet is said as a length.
  const customPicked = durationChoice === "custom";
  const end = clock?.timeZone && !customPicked && !noEndDate ? lengthEnd(durationChoice, clock.now) : null;
  const lengthLabel = durationChoice === "once" ? approvalDurationChoiceLabels["24h"]
    : model.grantExpiry.options.find(option => option.id === durationChoice)?.label ?? "";
  const lengthDrawn = customPicked ? ""
    : noEndDate ? (scripted ? "you remove it" : lengthLabel)
      : end !== null && clock ? endShown(end, { ...clock, language }) : lengthLabel;
  const lengthLead = !scripted ? approvalLabels.duration
    : customPicked ? approvalFootWords.untilEndOf
      : noEndDate || end !== null ? approvalFootWords.until : "for";
  // A chosen day is shown in the field; the words say it too once, for a day that ends in UTC.
  const customUtc = customPicked && !endZone && approvalEndOfDay(expiry, true) !== "";

  if (completed) {
    return <ConsentFinished allowed={completed === "accept"} appName={vouchedName} />;
  }

  if (submitError?.terminal) {
    return <ConsentInterrupted address={dataConnectAddress} message={submitError.message} />;
  }

  const client = model.client;
  const headline = approvalPickerHeadline({ name: client.nameNotice ? null : client.name, ...clientTrustFacts(client) });
  const identity = approvalPickerIdentity({ name: client.nameNotice ? null : client.name, clientId: client.id, returnHost: client.returnTo, ...clientTrustFacts(client) });
  const purpose = purposeLine(model, vouchedName);
  // This page opens only when the app sent no authorization_details, so the app stated no time limit.
  const after = approvalPickerAfter(null);
  const policyLinks = clientPublishedLinks(client.policyLinks);
  const chosenOfOrdinary = visibleSources.some(source => source.streams.some(stream => !stream.inventoryOnly) && !ordinaryListsChosen(source, selection[source.id]));
  const anyChosenShown = visibleSources.some(source => source.streams.some(stream => selection[source.id]?.[stream.name]));
  const searchable = model.sources.length > approvalSourceSearchFrom(false) && scripted;

  const allow = (
    <AllowButton
      disabled={busy || (allowBlocked && scripted)}
      form={formId}
      // The press is the confirmation the server asks for. A plain form posts it from this button and no other.
      name={formId ? PICK_FIELD.confirm : undefined}
      value={formId ? "1" : undefined}
      onClick={plainForm ? undefined : () => submit("accept")}
      type={plainForm ? "submit" : "button"}
    >
      {busy ? "Working…" : approvalLabels.allow}
    </AllowButton>
  );

  return (
    <div className={`${styles.page} ${styles.picker}`} data-approval-page data-hydrated={clock === null ? "false" : "true"}>
      <div className={styles.pickerGrid} ref={gridRef}>
        <div className={styles.pickerBrand}><DataConnectMark address={dataConnectAddress} /></div>
        <header className={styles.who} data-approval-identity ref={identityRef}>
          <span className={styles.appMark}><ClientMark client={client} /></span>
          <h1 className={styles.headline}>{headline.before}{headline.name ? <bdi>{headline.name}</bdi> : null}{headline.after}</h1>
          {purpose ? <p><bdi>{purpose}</bdi></p> : null}
          {identity.checkedBy ? <p data-approval-address><bdi>{identity.checkedBy}</bdi></p> : null}
          {identity.warning ? <p data-approval-warning>{identity.warning}</p> : null}
          {identity.goesBack ? <p className={styles.note} data-approval-return><bdi>{identity.goesBack}</bdi></p> : null}
          {identity.id ? <p className={styles.note}><bdi>{identity.id}</bdi></p> : null}
          {model.approver ? <p><ApprovingAsLine name={model.approver.name} ready={notYouToken !== null} /></p> : null}
          {model.approver ? <NotYouForm challenge={model.challenge} csrfToken={notYouToken} /> : null}
          {failure ? (
            <p role="alert" ref={failureRef}>
              <StateMark tone="attention">{failure}</StateMark>
            </p>
          ) : null}
        </header>
        <fieldset className={styles.choose} data-approval-groups disabled={busy}>
          <section aria-label="Data sources" data-approval-sources>
            {offersSources ? <>
              <h2 className={styles.heading}>{approvalLabels.read}</h2>
              <p className={styles.note}>{approvalPickerNote}</p>
              {searchable ? (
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
                  {search ? <Button tone="link" aria-label="Clear search" className={styles.searchClear} onClick={clearSearch}>×</Button> : null}
                </div>
              ) : null}
              <span className="sr-only" role="status" aria-atomic="true">{searchStatus}</span>
              {scripted && !oneSource ? (
                <div className={styles.chosenLine}>
                  <p className={styles.note} data-approval-chosen role="status">{approvalChosenCount(chosenSources.length, model.sources.length, language)}</p>
                  <div className={styles.bulk} data-approval-bulk>
                    {chosenOfOrdinary ? <Button tone="link" onClick={() => selectShown(true)}>{query ? approvalBulkLabels.allShown : approvalBulkLabels.all}</Button> : null}
                    {anyChosenShown ? <Button tone="link" onClick={() => selectShown(false)}>{query ? approvalBulkLabels.noneShown : approvalBulkLabels.none}</Button> : null}
                  </div>
                </div>
              ) : null}
              {limitedSources.length ? <div className={styles.bulkLimits}><span>{countWords(limitedSources.length, { one: "data source limited", other: "data sources limited" }, language)} · </span><Button tone="link" onClick={() => choices.removeLimits(allStreams)}>{approvalBulkLabels.removeLimits}</Button></div> : null}
              {hiddenTickedSummary ? <div className={styles.hiddenTicked}>
                <span>{hiddenTickedSummary}</span>
                <Button tone="link" className={styles.fieldBulkAction} onClick={clearSearch}>{approvalBulkLabels.showAll}</Button>
              </div> : null}
              {visibleSources.length === 0 ? (
                <p className={styles.searchEmpty}>{approvalSourceWords.noMatch.before}{search}{approvalSourceWords.noMatch.after}</p>
              ) : null}
              <div className={styles.sources}>
                {ordered.map(source => {
                  const visibleIndex = visibleSources.indexOf(source);
                  return (
                    <SourceRow
                      account={rowAccounts.get(source.id) ?? ""}
                      active={visibleIndex >= 0 && visibleIndex === activeIndex}
                      choices={choices}
                      formId={formId}
                      hidden={visibleIndex < 0}
                      initiallyOpen={openKinds || oneSource}
                      key={source.id}
                      scripted={scripted}
                      source={source}
                    />
                  );
                })}
              </div>
            </> : (
              <div className={styles.searchEmpty}>
                <p>{approvalSourceWords.empty}</p>
                <div className="rr-g-buttons">
                  {/* A new tab, so this page stays open for the person to come back to. */}
                  <OpenExternalLink className={buttonClass({ tone: "outlined" })} href="/data-sources/add" rel="noopener" target="_blank">
                    Add a data source
                  </OpenExternalLink>
                </div>
              </div>
            )}
          </section>
        </fieldset>
        {offersSources ? (
          <section aria-labelledby="approval-after" className={styles.after} data-approval-after ref={afterRef}>
            <h2 className={styles.heading} id="approval-after">{approvalLabels.after}</h2>
            <div className={styles.facts} data-approval-outcomes>
              {after.lines.map(line => <p key={line}>{line}</p>)}
            </div>
            {/* Without scripts nothing can open the rest, so it is all there. */}
            {scripted ? (
              <Button tone="link" aria-controls="approval-more" aria-expanded={showMore} className={styles.more} data-approval-held-toggle onClick={() => setShowMore(open => !open)}>
                {showMore ? approvalMoreLabels.less : approvalMoreLabels.more}
              </Button>
            ) : null}
            <div className={styles.facts} hidden={scripted && !showMore} id="approval-more">
              {after.parts.map(part => (
                <div key={part.heading}>
                  <h3 className={styles.partHeading}>{part.heading}</h3>
                  <p>{part.text}</p>
                </div>
              ))}
            </div>
            {policyLinks.length > 0 ? (
              <div className="rr-g-links">
                {policyLinks.map((link) => (
                  <OpenExternalLink href={link.href} key={link.href} rel="noopener noreferrer nofollow" target="_blank">
                    <bdi>{client.name}</bdi>'s {plainCopy(link.label).toLowerCase()}
                  </OpenExternalLink>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}
        {/* Keyed to the request: another one starts closed, holding nothing of the last. */}
        <TechnicalLine hydrated={hydrated} href={technicalHref} key={technicalSource ?? model.challenge} model={model} parts={offersSources ? approvalRecordParts : ""} source={technicalSource} />
      </div>

      <aside aria-label="Your choice" className={styles.foot} data-bar={pinned ? "pinned" : "flow"} data-picker-foot ref={footRef}>
        <div className={styles.footInner}>
          {plainForm && offersSources ? (
            <form action={allowFormAction} id={PICK_FORM_ID} ref={takeFormTicks} onSubmit={event => {
              event.preventDefault();
              // Only a press on Allow allows, whatever else submits the form.
              const pressed = (event.nativeEvent as SubmitEvent).submitter;
              if (pressed?.getAttribute("name") === PICK_FIELD.confirm) void submit("accept");
            }}>
              <input name={PICK_FIELD.reviewDigest} type="hidden" value={model.reviewDigest} />
              {/* Enter on a tick box presses the form's first submit button that is not switched off (Chromium passes over
                  a disabled one and would press Allow). This one closes a dialog, and there is none, so nothing is sent. */}
              <span hidden><Button aria-hidden="true" formMethod="dialog" tabIndex={-1} tone="outlined" type="submit" /></span>
            </form>
          ) : null}
          <div className={styles.sentence}>
            {offersSources ? (
              // The control stays in the page while nothing is chosen: without scripts it is how the length is sent.
              <div className={styles.until} data-approval-summary data-approval-foot="summary" hidden={scripted && nothingChosen}>
                {scripted ? <b>{countWords(chosenSources.length, approvalSummaryWords.source, "en-US")}</b> : null}
                {" "}<span>{lengthLead}</span>{" "}
                {customPicked ? (
                  <CalendarDateInput data-approval-end-date aria-label={endZone ? approvalEndDateLabel : approvalEndDateLabelUtc} className={styles.dateInput} min={endBounds.min} max={endBounds.max} value={expiry} onChange={event => chooseDay(event.target.value)} />
                ) : null}
                {customUtc ? <span>{approvalFootWords.utc}</span> : null}
                <LengthSelect choice={durationChoice} clock={clock} drawn={lengthDrawn} formId={formId} onChoose={chooseLength} options={model.grantExpiry.options} />
              </div>
            ) : null}
            {offersSources && !nothingChosen ? (
              <p className={styles.keeps} data-approval-foot="keeps">{approvalFootWords.keeps} <a href="#approval-after">{approvalFootWords.keepsMore}</a></p>
            ) : null}
            {reason ? <p className={styles.reason} data-approval-foot="reason" data-approval-reason>{reason}</p> : null}
          </div>
          <div className={styles.actions} data-approval-actions>
            {denyFormAction ? (
              <form action={denyFormAction} onSubmit={event => { event.preventDefault(); void submit("reject"); }}>
                <Button tone="outlined" size="large" data-approval-action="deny" disabled={busy} type="submit">
                  {approvalLabels.deny}
                </Button>
              </form>
            ) : (
              <Button tone="outlined" size="large" data-approval-action="deny" disabled={busy} onClick={() => submit("reject")}>
                {approvalLabels.deny}
              </Button>
            )}
            {offersSources ? allow : null}
          </div>
        </div>
      </aside>
    </div>
  );
}

/**
 * The line that closes the list, with the technical details. They open in place, so no tick is lost, and are read
 * only when opened. Without scripts it is a link to their own page.
 */
function TechnicalLine({ href, hydrated, model, parts, source }: {
  href: string | undefined;
  hydrated: boolean;
  model: ConsentScreenModel;
  parts: string;
  source: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [read, setRead] = useState<{ value: unknown } | "failed" | null>(null);
  // What was read belongs to one opening: closing drops it, and an answer that arrives for an earlier one is ignored.
  const opening = useRef(0);
  async function toggle() {
    const current = ++opening.current;
    setOpen(!open);
    setRead(null);
    if (open || !source) return;
    try {
      const response = await fetch(source, { cache: "no-store" });
      // A signed-out person is sent to sign in, which answers with a page: the link below goes there properly.
      if (!response.ok || response.redirected) throw new Error("not the request");
      const value: unknown = await response.json();
      if (current === opening.current) setRead({ value });
    } catch {
      if (current === opening.current) setRead("failed");
    }
  }
  return (
    <div className={styles.technical} data-approval-technical>
      <p className={styles.note}>
        {parts ? <span data-approval-record-identifiers>{parts} </span> : null}
        {hydrated ? (
          <Button tone="link" aria-controls="approval-technical" aria-expanded={open} onClick={toggle}>{approvalLabels.technical}</Button>
        ) : href ? <a href={href}>{approvalLabels.technical}</a> : null}
      </p>
      {/* Always in the page and outside the part that is loading, so a screen reader hears its words change. */}
      <span className="sr-only" role="status" data-approval-technical-status>{!open || !source ? "" : read === null ? "Loading technical details" : read === "failed" ? "Technical details could not load here" : ""}</span>
      <div aria-busy={open && Boolean(source) && read === null} hidden={!open} id="approval-technical">
        {!open ? null : !source ? <TechnicalRequest value={model} />
          : read === "failed" ? <p><a href={href}>Open technical details</a></p>
            : read ? <TechnicalRequest value={read.value} /> : <p aria-hidden="true" className={styles.note}>Loading…</p>}
      </div>
    </div>
  );
}
