// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

import Link from "next/link";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { createContext, useContext, useState, type ReactNode } from "react";
import { needGroupNameSegments, type NeedKind } from "../lib/need-groups.ts";
import { Button, buttonClass } from "./button.tsx";
import { Row, RowGroup } from "./row.tsx";

type NeedItem = { id: string; row: ReactNode };
export type NeedEntry = (NeedItem & { hasAction: boolean }) | {
  id: string;
  kind: NeedKind;
  name: string;
  names: string;
  note?: string | null;
  /** The data sources the group names, each with its page: a name on the card is always a way to its page. */
  links?: readonly { name: string; href: string }[];
  /** How many names the card shows before "N more" (default three). */
  nameLimit?: number;
  items: readonly NeedItem[];
};

const PrimaryNeed = createContext(false);
const InitiallyOpenNeed = createContext<{ kind: NeedKind | null; key: string | null }>({ kind: null, key: null });

export function OpenNeedOnArrival({ kind, arrival, children }: { kind: NeedKind | null; arrival?: string; children: ReactNode }) {
  const key = kind === null ? null : `${kind}:${arrival ?? ""}`;
  return <InitiallyOpenNeed.Provider value={{ kind, key }}>{children}</InitiallyOpenNeed.Provider>;
}

export function useOpenNeedOnArrival() {
  return useContext(InitiallyOpenNeed);
}

let nextArrival = 0;

/** Use a distinct URL for each explicit visit; router.refresh() keeps that URL. */
export function NeedArrivalLink({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  const router = useContext(AppRouterContext);
  return <Link href={href} className={className} onClick={(event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
        event.shiftKey || event.altKey) return;
    const url = new URL(href, window.location.href);
    if (url.origin !== window.location.origin || url.searchParams.get("need") !== "install") return;
    event.preventDefault();
    url.searchParams.set("need_arrival", `${Date.now().toString(36)}-${(++nextArrival).toString(36)}`);
    if (router) router.push(`${url.pathname}${url.search}${url.hash}`);
    else window.location.assign(url.href);
  }}>{children}</Link>;
}

function needActionTone(primary: boolean) {
  return primary ? "filled" : "outlined";
}

export function useNeedActionTone() {
  return needActionTone(useContext(PrimaryNeed));
}

export function NeedActionLink({ href, children, label }: { href: string; children: ReactNode; label?: string }) {
  const tone = useNeedActionTone();
  return <Link aria-label={label} className={`${buttonClass({ tone })} rr-g-need-action`} href={href}>{children}</Link>;
}

export function NeedListRow({ children, sourceId, menu = false }: {
  children: ReactNode;
  sourceId?: string;
  menu?: boolean;
}) {
  return <li className="rr-g-need-row" data-menu={menu ? "" : undefined} data-source-row={sourceId}>{children}</li>;
}

type NeedsYouProps = {
  entries: readonly NeedEntry[];
  label: string;
  id?: string;
  beforeEntries?: ReactNode;
  children?: ReactNode;
  /** Multiple visible subsets still have only one primary action on the page. */
  allowPrimary?: boolean;
};

/** One filled action, and at most one group open. Expanded rows keep their own actions. */
export function NeedsYou(props: NeedsYouProps) {
  const { kind, key } = useOpenNeedOnArrival();
  return <NeedGroups key={key ?? "plain"} initiallyOpen={kind} {...props} />;
}

function NeedGroups({ entries, label, id, beforeEntries, children, allowPrimary = true, initiallyOpen }: NeedsYouProps & { initiallyOpen: NeedKind | null }) {
  const [open, setOpen] = useState<string | null>(initiallyOpen);
  const firstAction = allowPrimary ? entries.findIndex((entry) => "row" in entry ? entry.hasAction : true) : -1;
  return (
    <div className="rr-g-needs">
      <RowGroup id={id} label={label}>
        {beforeEntries}
        {entries.length > 0 ? (
          <ul className="rr-g-needs-list">
            {entries.map((entry, index) => {
              if ("row" in entry) {
                return <PrimaryNeed.Provider key={entry.id} value={index === firstAction}>{entry.row}</PrimaryNeed.Provider>;
              }
              const expanded = open === entry.id;
              const toggle = () => setOpen(expanded ? null : entry.id);
              const actionLabel = expanded ? "Hide" : entry.kind === "collector" ? "Check your devices" : "Review";
              const links = expanded ? undefined : entry.links;
              const note = entry.note ? <span className="rr-g-need-note">{entry.note}</span> : null;
              return (
                <li className="rr-g-need-row" data-need-kind={entry.kind} key={entry.id}>
                  <div className="rr-g-need-copy">
                    <Row
                      expanded={expanded}
                      name={entry.name}
                      onClick={toggle}
                      showChevron={false}
                      second={<>{entry.links ? null : entry.names}{links ? null : note}</>}
                    />
                    {links ? <NeedNames links={links} limit={entry.nameLimit} note={note} /> : null}
                  </div>
                  <Button aria-expanded={expanded} aria-label={`${actionLabel} ${entry.name}`} className="rr-g-need-action" onClick={toggle} tone={needActionTone(index === firstAction)} type="button">{actionLabel}</Button>
                  {expanded ? (
                    <ul className="rr-g-needs-list rr-g-need-more">
                      {entry.items.map((item) => <PrimaryNeed.Provider key={item.id} value={false}>{item.row}</PrimaryNeed.Provider>)}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
        {children}
      </RowGroup>
    </div>
  );
}

/** The names a group shows, each a link to its page. They sit beside the pressable row, not inside it, so a name stays a real link. */
function NeedNames({ links, limit, note }: { links: readonly { name: string; href: string }[]; limit?: number; note: ReactNode }) {
  const parts = needGroupNameSegments(links.map((link) => link.name), limit);
  let at = 0;
  return (
    <p className="rr-g-second rr-g-need-names">
      {parts.map((part, index) => {
        if ("text" in part) return <span key={index}>{part.text}</span>;
        const link = links[at++];
        return <Link href={link?.href ?? "#"} key={index}>{part.name}</Link>;
      })}
      {note}
    </p>
  );
}
