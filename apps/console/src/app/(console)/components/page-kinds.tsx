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
import type { ReactNode } from "react";
import { type ListGroupData, RowGroups } from "./row.tsx";
import { SupportCopy } from "./support-copy.tsx";
import { TechnicalDetailsLink } from "./technical-details-link.tsx";

export type Crumb = { href?: string; label: string };
export type PageKind = "list" | "thing" | "task" | "check" | "technical" | "document";

type FrameProps = {
  kind: PageKind;
  title: ReactNode;
  /** The breadcrumb line: only when the page is not in the menu. */
  trail?: readonly Crumb[] | undefined;
  /** A Thing's mark (its logo tile), drawn 40px left of the name. */
  mark?: ReactNode;
  /** One sentence under the title, in second text. */
  intro?: ReactNode;
  /** A Thing's state line or a Check's verdict: one sentence at state size, with its one action. */
  state?: ReactNode;
  /** The one head action (a List's "add"). */
  action?: ReactNode;
  /** A Task's buttons, last: one filled, any outlined beside it. */
  submit?: ReactNode;
  /** Keep the Task's buttons in view at the bottom of the window while a long page scrolls. */
  stickySubmit?: boolean;
  /** The href of this page's "Technical details" page, drawn as the foot. */
  technical?: string | undefined;
  /**
   * Technical details that live on this page (ids, raw answers nobody acts on), folded at the foot
   * under "Technical details". The only place a page may fold anything (GRAMMAR.md 7).
   */
  technicalFold?: ReactNode;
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
          <span key={`${item.href ?? "here"}:${item.label}`}>
            {item.href ? <Link href={item.href}>{item.label}</Link> : <span>{item.label}</span>}
            {index < items.length - 1 ? <span aria-hidden="true"> / </span> : null}
          </span>
        ))}
      </p>
    </nav>
  );
}

function PageFrame({ kind, title, trail, mark, intro, state, action, submit, stickySubmit, technical, technicalFold, id, wide, fill, rows, children }: FrameProps) {
  const hasBody = Boolean(children || rows?.length);
  return (
    <div className="rr-g-page" data-page-kind={kind} data-fill={fill ? "" : undefined} data-wide={wide ? "" : undefined} id={id}>
      <header className="rr-g-page__head">
        {trail?.length ? <Trail items={trail} /> : null}
        <div className="rr-g-page__title-row">
          <div className="rr-g-page__name">
            {mark ? <span className="rr-g-page__mark">{mark}</span> : null}
            <h1 className="rr-g-page__title">{title}</h1>
          </div>
          {action ? <div>{action}</div> : null}
        </div>
        {intro ? <p className="rr-g-page__intro">{intro}</p> : null}
        {state ? <div className="rr-g-page__state">{state}</div> : null}
      </header>
      {hasBody ? <div className="rr-g-page__body">{rows?.length ? <RowGroups groups={rows} /> : null}{children}</div> : null}
      {submit ? <div className="rr-g-page__submit" data-sticky={stickySubmit ? "" : undefined}>{submit}</div> : null}
      {technical || technicalFold ? (
        <footer className="rr-g-page__foot">
          {technical ? <TechnicalDetailsLink href={technical} /> : null}
          {technicalFold ? (
            <details className="rr-g-technical">
              <summary>Technical details</summary>
              {technicalFold}
            </details>
          ) : null}
        </footer>
      ) : null}
    </div>
  );
}

type Common = Omit<FrameProps, "kind" | "mark" | "state" | "action" | "submit" | "stickySubmit" | "rows">;

/** Home, Data sources, Apps, Settings, Tokens, Webhooks... Head, summary, groups of rows. */
export function ListPage({ summary, action, ...rest }: Common & { summary?: ReactNode; action?: ReactNode; rows?: readonly ListGroupData[] }) {
  return <PageFrame kind="list" {...rest} action={action} intro={rest.intro ?? summary} />;
}

/** One source, one app, one record, one sync, one token. `count` is what it holds, beside its name. */
export function ThingPage({ mark, state, count, title, ...rest }: Common & { mark?: ReactNode; state?: ReactNode; count?: ReactNode }) {
  const named = count === undefined || count === null ? title : <>{title} <span className="rr-g-page__count">{count}</span></>;
  return <PageFrame kind="thing" {...rest} mark={mark} state={state} title={named} />;
}

/** Add a source, a setup step, connect an app, approve a request. */
export function TaskPage({ submit, mark, stickySubmit, ...rest }: Common & { submit?: ReactNode; mark?: ReactNode; stickySubmit?: boolean }) {
  return <PageFrame kind="task" {...rest} mark={mark} stickySubmit={stickySubmit} submit={submit} />;
}

/** Server, a failed sync, any "what went wrong". */
export function CheckPage({ verdict, ...rest }: Common & { verdict?: ReactNode }) {
  return <PageFrame kind="check" {...rest} state={verdict} />;
}

/**
 * The page "Technical details" opens: ids, raw answers and logs for whoever is helping with a problem.
 * Its own shape: the trail back to its owner, groups of rows and raw values (monospace, folds allowed).
 */
export function TechnicalPage({ support, children, ...props }: Omit<Common, "intro"> & { mark?: ReactNode; /** One sentence saying who this page is for. */ intro: ReactNode; /** The text "Copy details for support" copies (the page title when omitted); the button comes first, on every technical page. */ support?: string }) {
  return (
    <PageFrame kind="technical" {...props}>
      <SupportCopy details={support ?? (typeof props.title === "string" ? props.title : "Technical details")} />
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
