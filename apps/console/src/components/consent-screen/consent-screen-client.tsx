// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

/**
 * The consent screens. A request that names no data source opens the picker (`consent-picker.tsx`); a request
 * that is already decided in its parts is shown as a review, drawn here. Both are drawn from the same model.
 *
 * Every fact on these pages comes from the authorization server's consent
 * challenge (`ConsentScreenModel`). The page owns the SENTENCES; the
 * server owns the FACTS. Where only the server can know whether a statement
 * is true — what the client said its purpose was, whether it made a retention
 * promise — the statement itself arrives in the model and is rendered as-is.
 *
 * Connector marks use the resolved connector identity and optional icon from
 * the server. Source IDs and opaque grant-selection values remain separate.
 * Older servers without display identity get ConnectorMark's letter tile, as on every other page.
 */

import { ApprovingAsLine, NotYouForm, useNotYou } from "./approving-as.tsx";
import { SourceName } from "../source-name.tsx";
import {
  approvalCopies,
  approvalHeldDataLabel,
  approvalAccessMode,
  approvalDuration,
  approvalEndSentence,
  approvalReviewHeadline,
  approvalSentenceName,
  approvalLabels,
  approvalConfirmFirst,
  approvalConfirmation,
  approvalPickerNeedsSource,
  approvalBarPinned,
  approvalIdentity,
  approvalReviewNote,
  approvalSummaryLine,
  recordIdentifierDisclosure,
  approvalSourceCount,
  approvalSourceMatches,
  approvalSourceSearchFrom,
  approvalSourceWords,
} from "@pdpp/display";
import { approvalFoot, approvalSections } from "../../../../../reference-implementation/vendor/display/src/identity/approval-words.ts";
import { approvalHiddenTickedSummary, approvalTypePreview } from "../../../../../reference-implementation/vendor/display/src/identity/approval-sources.ts";
import { IcInput } from "@pdpp/brand-react";
import { TaskPage, TechnicalDisclosure } from "@/app/(console)/components/page-kinds.tsx";
import { RowGroup } from "@/app/(console)/components/row.tsx";
import { StateMark } from "@/app/(console)/components/state-mark.tsx";
import { Check } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode, Fragment } from "react";
import { formatCount } from "@pdpp/display/plain-words";
import { usePersonDate } from "@/app/(console)/history/person-date-context.tsx";
import { OpenExternalLink } from "@/app/(console)/components/open-external-link.tsx";
import { technicalListLabel, technicalLists } from "./consent-stream-presentation.ts";
import { ConsentPicker, type ConsentPickerProps } from "./consent-picker.tsx";
import {
  AllowButton,
  ApprovalSourceMark,
  BackToApps,
  chosenFrom,
  ClientMark,
  clientTrustFacts,
  DataConnectMark,
  displayedAccounts,
  initialSelection,
  matchingSources,
  purposeLine,
  searchQueryFor,
  usePersonClock,
  vouchedAppName,
} from "./consent-screen-parts.tsx";
import styles from "./consent-screen.module.css";

export { ConsentFinished, ConsentInterrupted } from "./consent-screen-parts.tsx";

/** The review's own form, so the tick (drawn at the end of the page) posts with it. */
const REVIEW_FORM_ID = "console-approval-review";
import type {
  ConsentReviewFacts,
  ConsentScreenModel,
  ConsentSourceModel,
  ConsentStreamModel,
} from "./consent-screen-model.ts";
import { clientPublishedLinks, plainCopy, plainCopyKeepingName } from "./consent-screen-model.ts";
import { Button, buttonClass } from "../../app/(console)/components/button.tsx";
import { PendingButton } from "../../app/(console)/components/pending-button.tsx";
import { PICK_FIELD } from "./consent-form-decision.ts";

function exactUtcCutoffSentence(end: string | number, language: string): string {
  const sentence = approvalEndSentence(end, { includeTime: true, language, timeZone: "UTC" });
  return sentence ? `${sentence.slice(0, -1)} UTC.` : "";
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

type ConsentScreenProps =
  | (ConsentPickerProps & { review?: undefined })
  | {
      acceptAction?: undefined;
      allowFormAction?: undefined;
      dataConnectAddress?: string;
      demoOnly?: boolean;
      denyFormAction?: undefined;
      model: ConsentScreenModel;
      openKinds?: boolean;
      problem?: undefined;
      rejectAction?: undefined;
      review: ConsentReviewProps;
      technicalHref?: undefined;
      technicalSource?: undefined;
    };

export function ConsentScreen(props: ConsentScreenProps) {
  if (!props.review) return <ConsentPicker {...props} />;
  return <ConsentReview dataConnectAddress={props.dataConnectAddress} model={props.model} review={props.review} />;
}

/** A pending request as sent: nothing can be changed, only allowed or refused. */
function ConsentReview({ dataConnectAddress, model, review }: {
  dataConnectAddress: string | undefined;
  model: ConsentScreenModel;
  review: ConsentReviewProps;
}) {
  const { language } = usePersonDate();
  const vouchedName = vouchedAppName(model.client, review.facts.identityChecked !== false);
  const notYouToken = useNotYou(Boolean(model.approver));
  const [showHeldData, setShowHeldData] = useState(false);
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const failureRef = useRef<HTMLParagraphElement>(null);
  // Whether the decision bar is pinned to the window: only while it takes at most a third of the window's height.
  // The bar measures the same pinned or not, so this never flips itself back.
  const [barPinned, setBarPinned] = useState(false);
  // The person's own tick on "This is what I want to share." It starts unticked and nothing else sets it.
  const [confirmed, setConfirmed] = useState(false);
  const [clock] = usePersonClock();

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
  }, []);
  // A failed approval is said in the page, so bring it into view rather than into the bar.
  useEffect(() => {
    failureRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [review.failed]);

  const accountLabels = useMemo(() => displayedAccounts(model.sources), [model.sources]);
  const chosenSources = chosenFrom(model.sources, initialSelection(model.sources));
  const query = searchQueryFor(search);
  const visibleSources = useMemo(() => matchingSources(model.sources, accountLabels, query), [accountLabels, model.sources, query]);
  const hiddenTickedCount = chosenSources.filter(({ source }) => !visibleSources.includes(source)).length;
  const hiddenTickedSummary = approvalHiddenTickedSummary(hiddenTickedCount, chosenSources.length - hiddenTickedCount);
  const technical = technicalLists(visibleSources);
  function clearSearch() {
    setSearch("");
    searchRef.current?.focus();
  }

  const nothingChosen = chosenSources.length === 0;
  const policyLinks = clientPublishedLinks(model.client.policyLinks);
  const durationSentence = review.facts.expiresAt
    ? clock?.timeZone ? approvalEndSentence(review.facts.expiresAt, { ...clock, includeTime: true, language }) : exactUtcCutoffSentence(review.facts.expiresAt, language)
    : approvalDuration(review.facts.accessMode, null);
  // One fact greys Allow and picks the reason shown above it; the server still decides what may be approved.
  const allowBlocked = nothingChosen || !confirmed;
  // The foot says two things in two places: the summary line (what is chosen and for how long) and, only while Allow
  // is greyed, the reason.
  let summary = "";
  let reason = "";
  if (model.sources.length) {
    if (nothingChosen) {
      reason = approvalPickerNeedsSource;
    } else if (!confirmed) {
      reason = approvalConfirmFirst;
    }
    if (!nothingChosen && durationSentence) {
      summary = approvalSummaryLine(chosenSources.length, durationSentence);
    }
  }

  const buttons = (
    <div key="actions" className="rr-g-buttons" data-approval-actions>
      <form action={review.approveAction} id={REVIEW_FORM_ID}>
        <input name="approval_id" type="hidden" value={review.facts.approvalId} />
        <input name="kind" type="hidden" value="consent" />
        <input name="request_uri" type="hidden" value={review.facts.requestUri} />
        <input name="approval_review_revision" type="hidden" value={model.reviewDigest} />
        <AllowButton disabled={allowBlocked} type="submit" />
      </form>
      <form action={review.denyAction}>
        <input name="approval_id" type="hidden" value={review.facts.approvalId} />
        <input name="kind" type="hidden" value="consent" />
        <input name="deny_confirmation" type="hidden" value="yes" />
        <PendingButton tone="outlined" size="large" type="submit" data-approval-action="deny" pendingLabel="Working…">{approvalLabels.deny}</PendingButton>
      </form>
    </div>
  );
  // The foot's parts, in the one order every approval page uses; the technical details are the page's own foot above.
  const foot = approvalFoot<ReactNode>({
    actions: buttons,
    confirmation: model.sources.length > 0 ? (
      <label key="confirmation" className={styles.confirmTick} data-approval-foot="confirmation">
        <input
          checked={confirmed}
          form={REVIEW_FORM_ID}
          name={PICK_FIELD.confirm}
          onChange={(event) => setConfirmed(event.target.checked)}
          type="checkbox"
          value="1"
        />{" "}
        {approvalConfirmation}
      </label>
    ) : null,
    // While Allow is greyed this line is its reason, as plain words directly above the two buttons.
    reason: reason ? <p key="reason" data-approval-foot="reason" data-approval-reason>{reason}</p> : null,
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
      {approvalAccessMode(review.facts.accessMode) ? <p data-approval-access-mode>{approvalAccessMode(review.facts.accessMode)}</p> : null}
      <p>{durationSentence}</p>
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
  const searchBox = model.sources.length > approvalSourceSearchFrom(true) ? (
    <>
      <div className={styles.searchRow}>
        <IcInput
          data-approval-search
          aria-label={approvalSourceWords.find}
          ref={searchRef}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Escape") setSearch(""); }}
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
      {query ? <div className={styles.searchCount} role="status">
        {approvalSourceMatches(visibleSources.length, model.sources.length, language)}
      </div> : null}
    </>
  ) : null;
  const noMatch = visibleSources.length === 0 ? (
    <div className={styles.searchEmpty}>
      {approvalSourceWords.noMatch.before}{search}{approvalSourceWords.noMatch.after}
    </div>
  ) : null;

  const read = (
    <RowGroup
      label={model.sources.length ? approvalLabels.read : undefined}
      note={model.sources.length ? approvalReviewNote : undefined}
    >
      <section aria-label="Data sources" className={styles.recordsSection}>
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
        ) : (
          <>
            {searchBox}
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
        )}
        {technical.length ? (
          <TechnicalDisclosure label={technicalListLabel(technical.length, language)} open={Boolean(query)}>
            {technical.map(({ source, stream }) => (
              <div key={stream.id} className={styles.streamList}>
                <p className="rr-g-second"><bdi>{source.name}</bdi>{accountLabels.get(source.connectionId || source.id) ? <> · <bdi>{accountLabels.get(source.connectionId || source.id)}</bdi></> : null}</p>
                <ReviewStreamRow stream={stream} limit={review.facts.limits[stream.id]} />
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
    identity: <WhoIsAsking key="identity" client={model.client} purpose={purposeLine(model, vouchedName)} unchecked={!review.facts.identityChecked ? { claimedName: review.facts.claimedName } : undefined} />,
    duration: model.sources.length ? <Fragment key="duration">{duration}</Fragment> : null,
    after: afterYouAllow ? <Fragment key="after">{afterYouAllow}</Fragment> : null,
    read: <Fragment key="read">{read}</Fragment>,
  });

  return (
    <div ref={pageRef} className={styles.page} data-approval-page data-review={review.technicalHref ? "" : undefined} data-hydrated={clock === null ? "false" : "true"}>
      {review.technicalHref ? null : <DataConnectMark address={dataConnectAddress} />}
      <TaskPage
        mark={<ClientMark client={model.client} />}
        stickySubmit
        submitPinned={barPinned}
        submit={decision}
        technical={review.technicalHref}
        technicalFold={review.technical}
        intro={model.approver ? <ApprovingAsLine name={model.approver.name} ready={notYouToken !== null} /> : undefined}
        title={approvalReviewHeadline(vouchedName, model.sources.map(source => source.name))}
      >
        {model.approver ? <NotYouForm challenge={model.challenge} csrfToken={notYouToken} /> : null}
        {review.failed ? (
          <p role="alert" ref={failureRef}>
            <StateMark tone="attention">{review.failed}</StateMark>
          </p>
        ) : null}
        <div data-approval-terms>
          {identity}
          <fieldset className={styles.controls} data-approval-groups>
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
