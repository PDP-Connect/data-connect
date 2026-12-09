// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One row for every list in the product (GRAMMAR.md 3, 4, 8):
 *
 *   [mark 32px]? name (15px/500) / one second line (13px, second text) … [trailing]
 *
 * Trailing is exactly one of: a time, a chevron (the row is a link or opens something), one
 * small outlined button (the row has one action), a switch. 56px minimum height; hairlines
 * between rows, none above the first or under the last; a link row is pressed anywhere.
 * Actions on a Thing are rows too ("Rename" / "The name shown in DataConnect"); the
 * destructive one takes `tone="danger"` and its consequence as the second line.
 *
 * No hooks and no directive: server and client components both draw it. A row that opens
 * something passes `onClick` from a client component.
 */

import { SourceName } from "../../../components/source-name.tsx";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import Link from "next/link";
import type { AriaAttributes, ReactNode } from "react";

type Trailing =
  | { time: ReactNode; action?: never; control?: never }
  | { time?: never; action: ReactNode; control?: never }
  | { time?: never; action?: never; control: ReactNode }
  | { time?: never; action?: never; control?: never };

export type RowProps = Trailing & Pick<AriaAttributes, "aria-current" | "aria-label"> & {
  name: ReactNode;
  second?: ReactNode;
  /** Opt into a responsive stylesheet that flows the trailing value with the second line. */
  timeInDetails?: boolean;
  className?: string;
  /** Keep long record context on one line at desktop widths. */
  oneLine?: boolean;
  mark?: ReactNode;
  /**
   * The row is a link: the whole row is the press target, with a chevron unless it shows a time.
   * An independent `action` or `control` sits beside the link as a separate press target.
   */
  href?: string | undefined;
  prefetch?: boolean;
  /** False keeps the page where it is when the link only changes how this page is drawn (a sort). */
  scroll?: boolean;
  /** A separate row menu already supplies the navigation affordance. */
  showChevron?: boolean;
  /** The link leaves DataConnect: a plain anchor (the desktop app opens it in the browser), with an outward arrow. */
  external?: boolean | undefined;
  /** The list's add row ("+ Create a token"): the name in the accent colour after a plus. */
  add?: boolean | undefined;
  /** The row opens something on this page (a confirm, a field): the whole row is a button. */
  onClick?: (() => void) | undefined;
  /** Only for removal and a failure that lost something. */
  tone?: "danger" | undefined;
  /** What the row opened, drawn under it (a confirm, a form). */
  children?: ReactNode;
  id?: string | undefined;
  /** For tests and pictures: what the row is. */
  label?: string | undefined;
  /** Says the row's button opens or closes what is under it. */
  expanded?: boolean | undefined;
  /** The row labels its switch: pressing anywhere on the row toggles it. */
  htmlFor?: string | undefined;
  /** The row submits the form it sits in (Pause syncing): the whole row is the submit button. */
  submit?: boolean | undefined;
  /** For tests: the row's own test id. */
  testId?: string | undefined;
  /** The row's press is not available right now. */
  disabled?: boolean | undefined;
};

function Inner({ mark, name, second, trail, timeInDetails }: { mark?: ReactNode; name: ReactNode; second?: ReactNode; trail: ReactNode; timeInDetails: boolean }) {
  const detail = second ? <span className="rr-g-row__second">{second}</span> : null;
  const trailing = trail ? <span className="rr-g-row__trail">{trail}</span> : <span />;
  return (
    <>
      {mark ? <span className="rr-g-row__mark">{mark}</span> : null}
      <span className="rr-g-row__text">
        <span className="rr-g-row__name">{name}</span>
        {timeInDetails ? <span className="rr-g-row__details">{detail}{trailing}</span> : detail}
      </span>
      {timeInDetails ? null : trailing}
    </>
  );
}

const chevron = <ChevronRight aria-hidden="true" className="rr-g-row__chevron" />;
const outward = <ArrowUpRight aria-hidden="true" className="rr-g-row__chevron" />;

export function Row(props: RowProps) {
  const { name, second, timeInDetails, className, oneLine, mark, href, showChevron = true, external, add, onClick, tone, children, id, label, expanded, htmlFor, submit, testId, disabled, time, action, control } = props;
  // A disabled row with a link is not a link: it is drawn as a plain row, marked unavailable.
  const linkDisabled = Boolean(disabled && href);
  const pressable = Boolean((href && !linkDisabled) || onClick || submit);
  const independentTrail = pressable && !add && !time ? action ?? control : null;
  const trail = add || independentTrail ? null : time ? <span className="rr-g-row__time">{time}</span> : action ?? control ?? (external && !linkDisabled ? outward : pressable && showChevron ? chevron : null);
  const flowingTime = Boolean(timeInDetails && time && !add);
  const common = {
    className: ["rr-g-row", add ? "rr-g-row--add" : null, className].filter(Boolean).join(" "),
    "data-time-flow": flowingTime ? "" : undefined,
    "data-mark": mark ? "" : undefined,
    "data-row": label,
    "data-second": oneLine ? "one" : undefined,
    "data-testid": testId,
    "data-tone": tone,
    "aria-current": props["aria-current"],
    "aria-disabled": linkDisabled ? true : undefined,
    "aria-label": props["aria-label"],
  };
  const inner = <Inner mark={mark} name={add ? <>+ {name}</> : name} second={second} trail={trail} timeInDetails={flowingTime} />;
  // The row keeps one place in the tree whether or not something is open under it, so a press
  // that opens it does not remount the row (and the pressed control keeps its focus).
  let row: ReactNode;
  if (href && !linkDisabled && external) {
    row = (
      <a {...common} href={href} id={id}>
        {inner}
      </a>
    );
  } else if (href && !linkDisabled) {
    row = (
      <Link {...common} href={href} id={id} prefetch={props.prefetch} scroll={props.scroll}>
        {inner}
      </Link>
    );
  } else if (onClick || submit) {
    row = (
      <button {...common} aria-expanded={expanded} disabled={disabled} id={id} onClick={onClick} type={submit ? "submit" : "button"}>
        {inner}
      </button>
    );
  } else if (linkDisabled) {
    // Unavailable: a plain row, never a link and never the switch's label.
    row = (
      <div {...common} id={id}>
        {inner}
      </div>
    );
  } else if (htmlFor) {
    row = (
      <label {...common} htmlFor={htmlFor} id={id}>
        {inner}
      </label>
    );
  } else {
    row = (
      <div {...common} id={id}>
        {inner}
      </div>
    );
  }
  return (
    <>
      {independentTrail ? (
        <div className="rr-g-row rr-g-row--split" data-mark={mark ? "" : undefined}>
          {row}
          <span className="rr-g-row__trail rr-g-row__action">{independentTrail}</span>
        </div>
      ) : row}
      {children ? <div className="rr-g-row__more">{children}</div> : null}
    </>
  );
}

/** A group of rows: a label (13px/500, second text, sentence case) with 32px above it. */
export function RowGroup({
  label,
  note,
  action,
  id,
  children,
}: {
  label?: ReactNode;
  /** One line under the label, when the group needs it. */
  note?: ReactNode;
  /** One quiet link at the label's right ("See all"). */
  action?: ReactNode;
  id?: string | undefined;
  children: ReactNode;
}) {
  return (
    <section className="rr-g-group" id={id}>
      {label || action ? (
        <div className="rr-g-group__head">
          {label ? <h2 className="rr-g-group__label">{label}</h2> : <span />}
          {action ? <span className="rr-g-group__label">{action}</span> : null}
        </div>
      ) : null}
      {note ? <p className="rr-g-group__note">{note}</p> : null}
      <div className="rr-g-group__body">{children}</div>
    </section>
  );
}

/**
 * An empty list is a designed state: one muted row-height line saying what will appear here,
 * then the add action as a row, in the place the first row will take.
 */
export function EmptyRows({
  note,
  add,
}: {
  note: ReactNode;
  add?: { label: string; href?: string; onClick?: () => void } | undefined;
}) {
  return (
    <>
      <p className="rr-g-empty">{note}</p>
      {add ? <Row add href={add.href} label="add" name={add.label} onClick={add.href ? undefined : add.onClick} /> : null}
    </>
  );
}

/** One row of a list, as data: the shared row draws it. No styling inputs; the trailing part is one of time or control. */
export type ListRowData = {
  id: string;
  title: ReactNode;
  second?: ReactNode;
  mark?: ReactNode;
  href?: string | undefined;
  /** For tests and pictures: what the row is. */
  label?: string | undefined;
  /** The title (a string) names data sources or accounts: it wraps after "@", "." and "-" and is never cut. */
  breakName?: boolean;
} & ({ time: ReactNode; control?: never } | { time?: never; control: ReactNode } | { time?: never; control?: never });

/** A group of rows as data: an optional heading with at most one action, and the words shown when it holds no rows. */
export type ListGroupData = {
  id: string;
  heading?: ReactNode;
  note?: ReactNode;
  /** One quiet link at the heading's right. */
  action?: ReactNode;
  rows: readonly ListRowData[];
  /** Shown instead of the group when it has no rows; a group without it is left out. */
  empty?: ReactNode;
};

/** The rows of one group, drawn with the shared row. */
export function RowList({ rows }: { rows: readonly ListRowData[] }) {
  return (
    <>
      {rows.map(({ id, title, breakName, ...rest }) => (
        <Row key={id} name={breakName && typeof title === "string" ? <SourceName value={title} /> : title} {...rest} />
      ))}
    </>
  );
}

/** Lists take their rows as data and draw them here, with the shared row. */
export function RowGroups({ groups }: { groups: readonly ListGroupData[] }) {
  return (
    <>
      {groups.map((group) => {
        if (!group.rows.length && !group.empty) {
          return null;
        }
        return (
          <RowGroup action={group.action} id={group.id} key={group.id} label={group.heading} note={group.note}>
            {group.rows.length ? <RowList rows={group.rows} /> : <p className="rr-g-empty">{group.empty}</p>}
          </RowGroup>
        );
      })}
    </>
  );
}
