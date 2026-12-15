// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The four page kinds (GRAMMAR.md 1-2). Every page is exactly one; the kind owns the head, the
 * margins, the space between groups and the foot ("Technical details"). A page file supplies
 * content only: groups of rows (`RowGroup` in ./row.tsx), its words, its one action.
 *
 *   ListPage   a head, an optional one-line summary, groups of rows, at most one head action (the add)
 *   ThingPage  a head with the thing's mark and name, a state line with its one action, groups of rows
 *   TaskPage   a head that says the task, the facts needed to decide, one filled button last
 *   CheckPage  a head, a one-sentence verdict, rows of what was checked
 *   TechnicalPage  the target of "Technical details": ids, raw answers and logs in groups; the one
 *                  kind where raw values are set in monospace and folds are allowed
 *   DocumentPage   something to read (Privacy): the head, then prose at reading width
 *
 * Sizes come from the role tokens in styles/grammar-tokens.css, drawn by styles/grammar.css.
 */

import Link from "next/link";
import type { ReactNode, Ref } from "react";
import { type ListGroupData, RowGroups } from "./row.tsx";
import { SupportCopy } from "./support-copy.tsx";
import { TechnicalDetailsLink } from "./technical-details-link.tsx";

export type Crumb = { href?: string; label: string };
export type PageKind = "list" | "thing" | "task" | "check" | "technical" | "document";

type FrameProps = {
  kind: PageKind;
  title: ReactNode;
  recordTitle?: boolean | undefined;
  /** Source headings are not record excerpts: both lines wrap without truncation. */
  sourceHeading?: { under: string | null };
  /** The breadcrumb line: only when the page is not in the menu. */
  trail?: readonly Crumb[] | undefined;
  /** A Thing's mark (its logo tile), drawn 40px left of the name. */
  mark?: ReactNode;
  /** One sentence under the title, in second text. */
  intro?: ReactNode;
  /** What a Thing holds ("1,204 records"), on its own line under the name; never beside the title. */
  count?: ReactNode;
  /** A Thing's state line or a Check's verdict: one sentence at state size, with its one action. */
  state?: ReactNode;
  /** The one head action (a List's "add"). */
  action?: ReactNode;
  /** A Task's buttons, last: one filled, any outlined beside it. */
  submit?: ReactNode;
  /** Keep the Task's buttons below its scrollable content. */
  stickySubmit?: boolean;
  /**
   * With `stickySubmit`: whether the bar is pinned to the window (the default) or follows the end of the content.
   * The page decides, from how much of the window the bar takes; see approvalBarPinned in @pdpp/display.
   */
  submitPinned?: boolean;
  /** The href of this page's "Technical details" page, drawn as the foot. */
  technical?: string | undefined;
  /**
   * Secondary details that live on this page rather than on the linked Technical details page.
   * The only place a page may fold anything (GRAMMAR.md 7).
   */
  technicalFold?: ReactNode;
  /** Name the in-page disclosure separately when it answers a different question. */
  technicalFoldLabel?: string;
  /** A List's groups of rows as data, drawn with the shared row before `children`. */
  rows?: readonly ListGroupData[];
  /** The page's element id, for in-page links. */
  id?: string;
  /** The page takes the shell's full width (Explore's rail and feed); every other part is the same. */
  wide?: boolean;
  /** The body takes the rest of the window's height and the page does not scroll (Chat: the thread scrolls above its message box). */
  fill?: boolean;
  children?: ReactNode;
};

function Trail({ items }: { items: readonly Crumb[] }) {
  return (
    <nav aria-label="Breadcrumb">
      <p className="rr-g-page__trail">
        {items.map((item, index) => (
          // The separator leads the item it introduces, so a line can end after an item but never after a "/".
            <span data-parent={index === items.length - 2 ? "" : undefined} key={`${item.href ?? "here"}:${item.label}`}>
            {index > 0 ? <span aria-hidden="true" className="rr-g-page__trail-sep">/</span> : null}
            {index === items.length - 2 ? <span aria-hidden="true" className="rr-g-page__trail-back">‹</span> : null}
            {item.href ? <Link href={item.href}>{item.label}</Link> : <span aria-current={index === items.length - 1 ? "page" : undefined}>{item.label}</span>}
          </span>
        ))}
      </p>
    </nav>
  );
}

/** A form disclosure for settings already in use, closed unless `open`; an unset label leaves setup unfolded. */
export function SettingsDisclosure({ label, open, onToggle, ref, children }: {
  label: string | undefined;
  open?: boolean;
  onToggle?: (open: boolean) => void;
  ref?: Ref<HTMLDetailsElement>;
  children: ReactNode;
}) {
  if (label === undefined) return <>{children}</>;
  return (
    <details ref={ref} open={open || undefined} onToggle={onToggle ? (event) => onToggle(event.currentTarget.open) : undefined}>
      <summary>{label}</summary>
      <div className="rr-g-stack">{children}</div>
    </details>
  );
}

export function TechnicalDisclosure({ label, children, open }: { label: string; children: ReactNode; open?: boolean }) {
  return (
    <details className="rr-g-technical" open={open || undefined}>
      <summary>{label}</summary>
      {children}
    </details>
  );
}

/**
 * A name with "·" breaks after "·" only, never inside an address or a word; a name without it (an
 * account alone under the heading) breaks after "@" and ".". The label stays unchanged when copied.
 */
function SourceNameBreaks({ value }: { value: string }) {
  const at = value.includes("· ") ? /(?<=· )/u : /(?<=[@.])/u;
  const after = value.includes("· ") ? /· $/u : /[@.]$/u;
  return value.split(at).map((part, index) =>
    <span key={`${index}:${part}`}>{part}{after.test(part) ? <wbr /> : null}</span>);
}

function PageFrame({ kind, title, sourceHeading, recordTitle, trail, mark, intro, count, state, action, submit, stickySubmit, submitPinned = true, technical, technicalFold, technicalFoldLabel = "Technical details", id, wide, fill, rows, children }: FrameProps) {
  const hasBody = Boolean(children || rows?.length);
  const content = (
    <>
      <header className="rr-g-page__head" data-record-title={recordTitle ? "" : undefined}>
        {trail?.length ? <Trail items={trail} /> : null}
        <div className="rr-g-page__title-row">
          <div className="rr-g-page__name">
            {mark ? <span className="rr-g-page__mark">{mark}</span> : null}
            {sourceHeading ? <div className="rr-g-page__source-name">
              <h1 className="rr-g-page__title">{title}</h1>
              {sourceHeading.under ? <p className="rr-g-page__source-account"><bdi><SourceNameBreaks value={sourceHeading.under} /></bdi></p> : null}
            </div> : <h1 className="rr-g-page__title">{title}</h1>}
          </div>
          {action ? <div>{action}</div> : null}
        </div>
        {intro ? <p className="rr-g-page__intro">{intro}</p> : null}
        {count !== undefined && count !== null ? <p className="rr-g-page__count">{count}</p> : null}
        {state ? <div className="rr-g-page__state">{state}</div> : null}
      </header>
      {hasBody ? <div className="rr-g-page__body">{rows?.length ? <RowGroups groups={rows} /> : null}{children}</div> : null}
    </>
  );
  const foot = technical || technicalFold ? (
    <footer className="rr-g-page__foot">
      {technical ? <TechnicalDetailsLink href={technical} /> : null}
      {technicalFold ? <TechnicalDisclosure label={technicalFoldLabel}>{technicalFold}</TechnicalDisclosure> : null}
    </footer>
  ) : null;
  const bar = Boolean(stickySubmit && submit);
  const pinned = bar && submitPinned;
  return (
    <div className="rr-g-page" data-page-kind={kind} data-fill={fill ? "" : undefined} data-wide={wide ? "" : undefined} id={id}>
      {bar ? <div className="rr-g-page__scroll">{content}{foot}</div> : content}
      {submit ? <div className="rr-g-page__submit" data-bar={bar ? (pinned ? "pinned" : "flow") : undefined} data-sticky={pinned ? "" : undefined}>{submit}</div> : null}
      {bar ? null : foot}
    </div>
  );
}

type Common = Omit<FrameProps, "kind" | "count" | "mark" | "state" | "action" | "submit" | "stickySubmit" | "submitPinned" | "rows">;

/** Home, Data sources, Apps, Settings, Tokens, Webhooks... Head, summary, groups of rows. */
export function ListPage({ summary, action, ...rest }: Common & { summary?: ReactNode; action?: ReactNode; state?: ReactNode; rows?: readonly ListGroupData[] }) {
  return <PageFrame kind="list" {...rest} action={action} intro={rest.intro ?? summary} />;
}

/** One source, one app, one record, one sync, one token. `count` is what it holds, on its own line under the name. */
export function ThingPage({ mark, state, count, title, ...rest }: Common & { mark?: ReactNode; state?: ReactNode; count?: ReactNode }) {
  return <PageFrame kind="thing" {...rest} count={count} mark={mark} state={state} title={title} />;
}

/** Add a source, a setup step, connect an app, approve a request. */
export function TaskPage({ submit, mark, stickySubmit, submitPinned, ...rest }: Common & { submit?: ReactNode; mark?: ReactNode; stickySubmit?: boolean; submitPinned?: boolean }) {
  return <PageFrame kind="task" {...rest} mark={mark} stickySubmit={stickySubmit} submitPinned={submitPinned} submit={submit} />;
}

/** Server, a failed sync, any "what went wrong". */
export function CheckPage({ verdict, ...rest }: Common & { verdict?: ReactNode }) {
  return <PageFrame kind="check" {...rest} state={verdict} />;
}

/**
 * The page "Technical details" opens: ids, raw answers and logs for whoever is helping with a problem.
 * Its own shape: the trail back to its owner, groups of rows and raw values (monospace, folds allowed).
 */
export function TechnicalPage({ children, ...props }: Common & { mark?: ReactNode }) {
  return (
    <PageFrame kind="technical" {...props}>
      <SupportCopy kind="technical_details" />
      {children}
    </PageFrame>
  );
}

/** A page to read, not to act on (Privacy): the head, then prose at reading width. */
export function DocumentPage({ children, ...rest }: Common) {
  return (
    <PageFrame kind="document" {...rest}>
      <div className="rr-g-prose">{children}</div>
    </PageFrame>
  );
}
