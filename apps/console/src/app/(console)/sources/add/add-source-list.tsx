"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useAddSourceSearch } from "./use-add-source-search.ts";
import { IcInput } from "@pdpp/brand-react";
import Link from "next/link";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import {
  ADD_SOURCE_COPY,
  type AddSourceListModel,
  type AddSourceRow,
  cannotAddCopy,
  noMatchCopy,
  notFreshCopy,
  searchAddSourceList,
} from "./add-source-list-model.ts";
import { formatLocalTime } from "../../settings/plain-text.ts";
import { Button, buttonClass } from "../../components/button.tsx";
import {
  getDeveloperModeServerSnapshot,
  getDeveloperModeSnapshot,
  subscribeToDeveloperMode,
} from "../../lib/source-setup-development.ts";

function Row({ row }: { row: AddSourceRow }) {
  return (
    <li className="break-inside-avoid" data-testid={`add-source-row-${row.connectorKey}`}>
      <Link className="flex min-h-11 min-w-0 items-center gap-3 rounded-md px-2 py-2 hover:bg-muted/40" href={row.href}>
        <ConnectorMark connectorId={row.connectorKey} icon={row.icon} name={row.displayName} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-foreground">{row.displayName}</span>
          {row.blockedNote ? <span className="pdpp-caption block text-muted-foreground">{row.blockedNote}</span> : null}
        </span>
        {row.added ? <span className="pdpp-caption text-muted-foreground">Added</span> : null}
      </Link>
    </li>
  );
}

/** One width for the search box and the list; two columns, A to Z down the first, on a wide screen. */
const LIST_WIDTH = "w-full max-w-[720px]";
const LIST_COLUMNS = `${LIST_WIDTH} md:columns-2 md:gap-x-8`;

const SKELETON_ROWS = ["a", "b", "c", "d", "e", "f", "g", "h"] as const;

/** Quiet rows of the same height as real rows; no spinner text. */
export function AddSourceListSkeleton() {
  return (
    <ul aria-hidden className={LIST_COLUMNS} data-testid="add-source-list-loading">
      {SKELETON_ROWS.map((id) => (
        <li className="flex min-h-11 break-inside-avoid items-center gap-3 px-2 py-2" key={id}>
          <span className="size-6 rounded-sm bg-muted/60" />
          <span className="h-4 w-40 rounded-sm bg-muted/60" />
        </li>
      ))}
    </ul>
  );
}

export function AddSourceList({
  model,
  notFresh = null,
  query,
}: {
  model: AddSourceListModel;
  notFresh?: { readonly fetchedAt: string | null } | null;
  query: string;
}) {
  const [searchText, update] = useAddSourceSearch(query);
  const developerMode = useSyncExternalStore(
    subscribeToDeveloperMode,
    getDeveloperModeSnapshot,
    getDeveloperModeServerSnapshot,
  );
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  const result = searchAddSourceList(model, searchText, developerMode);
  return (
    <div className={`grid gap-4 ${LIST_WIDTH}`}>
      {notFresh ? (
        // Formatted in the browser so the time is the person's own, not the server's.
        <p className="pdpp-caption text-muted-foreground" data-testid="add-source-not-fresh" role="status" suppressHydrationWarning>
          {notFreshCopy(notFresh.fetchedAt ? formatLocalTime(notFresh.fetchedAt) : null)}
        </p>
      ) : null}
      {model.accountsNotInCatalog || model.existingAccountsUnavailable ? <p role="status">{model.existingAccountsUnavailable ? "Some connected sources could not be checked." : "Some connected sources aren't in this catalog."} <Link href="/sources">View Sources</Link></p> : null}
      <label className="sr-only" htmlFor="source_q">
        {ADD_SOURCE_COPY.searchPlaceholder}
      </label>
      <IcInput
        autoComplete="off"
        className="min-w-0"
        id="source_q"
        name="source_q"
        onChange={(event) => update(event.currentTarget.value)}
        placeholder={ADD_SOURCE_COPY.searchPlaceholder}
        ref={input}
        type="search"
        value={searchText}
      />
      {result.kind === "rows" ? (
        <ul className="md:columns-2 md:gap-x-8" data-testid="add-source-list">
          {result.rows.map((row) => (
            <Row key={row.connectorKey} row={row} />
          ))}
        </ul>
      ) : (
        <div className="grid justify-items-start gap-2 py-2" data-testid="add-source-empty" role="status">
          <p className="pdpp-caption text-muted-foreground">
            {result.kind === "cannot-add" ? cannotAddCopy(result.name) : noMatchCopy(result.query)}
          </p>
        </div>
      )}
      {searchText.trim() ? <div>
        <Button tone="outlined" onClick={() => update("")} type="button">{ADD_SOURCE_COPY.showAll}</Button>
      </div> : null}
    </div>
  );
}

export function AddSourceLoadFailed({ message = ADD_SOURCE_COPY.loadFailed, href = "/sources/add" }: { message?: string; href?: string }) {
  return (
    <div className="grid gap-2 py-3" data-testid="add-source-load-failed">
      <p className="pdpp-caption text-muted-foreground" role="alert">{message}</p>
      <div>
        <Link className={buttonClass({ tone: "outlined" })} href={href}>
          {ADD_SOURCE_COPY.retry}
        </Link>
      </div>
    </div>
  );
}
