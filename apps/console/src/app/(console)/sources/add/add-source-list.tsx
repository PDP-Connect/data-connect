"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { connectedAccountCountWords } from "../../lib/source-status-words.ts";
import { useAddSourceSearch } from "./use-add-source-search.ts";
import { IcInput } from "@pdpp/brand-react";
import Link from "next/link";
import { type MouseEvent, useEffect, useMemo, useRef } from "react";
import type { CatalogNotFresh } from "../../lib/connector-install-contract.ts";
import { downloadRefusalCopy } from "../../lib/connector-install-transient.ts";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import { chooseToAdd } from "./chosen-to-add.ts";
import {
  ADD_SOURCE_COPY,
  type AddSourceListModel,
  type AddSourceRow,
  addSourceHref,
  hiddenMatchCopy,
  noMatchCopy,
  searchAddSourceList,
} from "./add-source-list-model.ts";
import { BoundedLoading } from "../../components/bounded-loading.tsx";
import { Button } from "../../components/button.tsx";
import { EmptyRows, Row, RowGroup } from "../../components/row.tsx";
import { RetrySourceSetup } from "./retry-source-setup.tsx";
import { SourceSetupLink } from "./source-setup-link.tsx";
import { isUncheckedDefinition } from "../../lib/connector-definition.ts";
import { DefinitionOriginNote, DefinitionRemoval } from "./connector-definition-notice.tsx";
import { useDeveloperMode } from "./use-developer-mode.ts";
import { DEVELOPMENT_SOURCES_SWITCH } from "../../lib/early-feature-flags.ts";
import { extraLabelsForAddSourceRows, groupAddSourceWays, matchingAddSourceWayTitle } from "./add-source-service-rows.ts";

/**
 * One row is one way to add one data source. Its second line holds at most one statement about whether it
 * can be added: why it cannot (the block), or how it connects (the method), never both.
 */
function ServiceRow({ row, name, wayTitle, extraLabel }: {
  row: AddSourceRow;
  /** The shared name of a data source that has several ways; each way is still its own row. */
  name?: string | undefined;
  wayTitle?: string | undefined;
  extraLabel?: string | undefined;
}) {
  const { action, block } = row;
  const shownName = name ?? row.displayName;
  const way = row.collisionWay ?? (name && wayTitle ? { title: wayTitle, accessibleName: `${shownName}, ${wayTitle.toLowerCase()}` } : undefined);
  const blockLinks = block?.links.filter((link) => link.href !== "/data-sources/add") ?? [];
  const grouped = Boolean(name);
  // Each way links to its own accounts rather than claiming a total for the whole service.
  const accountCount = row.accountHref ? row.accountCount : 0;
  const accountLink = accountCount > 0 || row.accountHref !== action?.href ? row.accountHref : undefined;
  const isSimpleLink = action && !block && !accountLink;
  const accessibleName = extraLabel ? `${way?.accessibleName ?? shownName}, ${extraLabel}` : way?.accessibleName;
  const method = block ? null : row.method;
  const matchedWay = grouped ? undefined : wayTitle;
  // Choosing the row is the yes to add it. Not for one still in development or one nobody at DataConnect checked:
  // their page asks first. A press that opens another tab leaves this page, and its choice, alone.
  const rememberChoice = (event: MouseEvent) => {
    if (row.publicTier === "development" || isUncheckedDefinition(row.definition?.origin)) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = (event.target as Element).closest("a");
    if (link?.getAttribute("href") === addSourceHref(row.connectorKey)) chooseToAdd(row.connectorKey);
  };
  return (
    <li onClickCapture={rememberChoice} aria-label={isSimpleLink ? undefined : accessibleName} className="break-inside-avoid" data-testid={`add-source-row-${row.connectorKey}`}>
      <Row
        aria-label={isSimpleLink ? accessibleName : undefined}
        action={!isSimpleLink && action && action.href !== accountLink ? <SourceSetupLink link={action} tone="plain" /> : undefined}
        className={!isSimpleLink && action ? "rr-g-add-way" : undefined}
        href={isSimpleLink ? action.href : undefined}
        mark={<ConnectorMark connectorId={row.connectorKey} icon={row.icon} name={row.displayName} tileSize="subject" />}
        name={shownName}
        prefetch={false}
        second={way || method || matchedWay || extraLabel || accountLink || isUncheckedDefinition(row.definition?.origin) ? (
          <>
            {way ? <>
              <span className="block">{way.title}</span>
            </> : <>
              {method ? <span className="block">{method}</span> : null}
              {matchedWay && matchedWay !== method ? <span className="block">{matchedWay}</span> : null}
            </>}
            {extraLabel ? <span className="block">{extraLabel}</span> : null}
            {accountLink ? (
              <Link className="block tabular-nums underline underline-offset-4" href={accountLink}>
                {accountCount > 0 ? connectedAccountCountWords(accountCount) : ADD_SOURCE_COPY.viewAccount}
              </Link>
            ) : null}
            <DefinitionOriginNote definition={row.definition} />
          </>
        ) : undefined}
      >
        {block ? (
          <div className="rr-g-stack">
            <p className="rr-g-second">{block.message}</p>
            {blockLinks.length || block.checkAgain ? (
              <div className="rr-g-stack">
                {blockLinks.map((link) => <SourceSetupLink key={link.href} link={link} tone="plain" />)}
                {block.checkAgain ? <RetrySourceSetup tone="plain" /> : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </Row>
      <DefinitionRemoval definition={row.definition} name={row.displayName} />
    </li>
  );
}

/** A data source's ways, each its own row under the one name. There is no second choice to make inside a data source. */
function ServiceWays({ name, ways, search, extraLabels }: {
  name: string;
  ways: readonly AddSourceRow[];
  search: string;
  extraLabels: ReadonlyMap<string, string>;
}) {
  const first = ways[0];
  if (!first) return null;
  if (ways.length === 1) {
    return <ServiceRow row={first} wayTitle={matchingAddSourceWayTitle(first, search)} extraLabel={extraLabels.get(first.connectorKey)} />;
  }
  const supported = ways.filter((way) => way.publicTier === "supported" && way.action && !way.block);
  const pick = supported.length === 1 ? supported[0] : undefined;
  const ordered = pick ? [pick, ...ways.filter((way) => way !== pick)] : ways;
  return (
    <>
      {ordered.map((way) => (
        <ServiceRow
          extraLabel={extraLabels.get(way.connectorKey)}
          key={way.connectorKey}
          name={name}
          row={way}
          wayTitle={way.way?.title ?? way.displayName}
        />
      ))}
    </>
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

function useConsumeCatalogRetry(retryToken?: string) {
  useEffect(() => {
    if (!retryToken) { return; }
    const url = new URL(window.location.href);
    if (url.searchParams.get("catalog_retry") !== retryToken) { return; }
    url.searchParams.delete("catalog_retry");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }, [retryToken]);
}

export function AddSourceList({
  model,
  notFresh = null,
  query,
  retryToken,
}: {
  model: AddSourceListModel;
  notFresh?: CatalogNotFresh | null;
  query: string;
  retryToken?: string;
}) {
  useConsumeCatalogRetry(retryToken);
  const [searchText, update] = useAddSourceSearch(query);
  const input = useRef<HTMLInputElement>(null);
  const view = useRef<HTMLDivElement>(null);
  // Set by Clear search: after the cleared list renders, focus goes back to the search field, or
  // to this view when the field is no longer shown, instead of being lost with the button.
  const refocusAfterClear = useRef(false);
  useEffect(() => input.current?.focus(), []);
  useEffect(() => chooseToAdd(null), []);
  useEffect(() => {
    if (!refocusAfterClear.current) return;
    refocusAfterClear.current = false;
    (input.current ?? view.current)?.focus();
  });
  const developerMode = useDeveloperMode();
  // A new catalog model, query or switch gives a fresh result; other renders reuse it.
  const result = useMemo(() => searchAddSourceList(model, searchText, developerMode), [model, searchText, developerMode]);
  const searchNeedle = searchText.trim().toLowerCase();
  const shownRows = result.kind === "rows" ? result.rows : [];
  const shownServiceIds = new Set(shownRows.flatMap((row) => row.serviceId ? [row.serviceId] : []));
  const shownBlocked = result.kind === "rows" ? result.blocked : [];
  const nothingToSearch = !searchNeedle && shownRows.length === 0 && shownBlocked.length === 0;
  const joinsService = (row: AddSourceRow) => row.serviceId && shownServiceIds.has(row.serviceId);
  const allServicesBlocked = !searchNeedle && shownRows.length === 0 && shownBlocked.length > 0;
  const groups = groupAddSourceWays([...shownRows, ...shownBlocked.filter(joinsService)]);
  const separateBlocked = !model.catalogLoading && (searchNeedle || allServicesBlocked)
    ? groupAddSourceWays(shownBlocked.filter((row) => !joinsService(row)))
    : [];
  const extraLabels = extraLabelsForAddSourceRows([...groups, ...separateBlocked], searchNeedle);
  const computerRows = groups.filter((group) => group.ways.every((row) => row.group === "computer"));
  const mainRows = groups.filter((group) => group.ways.some((row) => row.group !== "computer"));
  const renderGroup = (group: (typeof groups)[number]) =>
    <ServiceWays key={group.id} name={group.name} ways={group.ways} search={searchNeedle} extraLabels={extraLabels} />;
  return (
    <div className={`grid gap-4 ${LIST_WIDTH}`} ref={view} tabIndex={-1}>
      {model.catalogLoading ? (
        <BoundedLoading>
          <div className="rr-g-stack">
            <p className="rr-g-second" role="status">{ADD_SOURCE_COPY.catalogLoading}</p>
            <RetrySourceSetup autoCheck label={ADD_SOURCE_COPY.retry} />
          </div>
        </BoundedLoading>
      ) : notFresh ? (
        <div className="rr-g-buttons" data-testid="add-source-not-fresh">
          <p className="rr-g-second" role="status">{ADD_SOURCE_COPY.stale}{notFresh.refusal ? ` ${downloadRefusalCopy[notFresh.refusal]}` : ""}</p>
          <RetrySourceSetup tone="plain" />
        </div>
      ) : model.catalogTransientlyUnavailable ? <AddSourceLoadFailed reason={model.catalogUnavailableReason} /> : null}
      {model.existingAccountsUnavailable ? <p role="status">{ADD_SOURCE_COPY.accountsUnavailable}</p> : null}
      {model.accountsNotInCatalog && !model.catalogLoading ? <p role="status">Some connected sources aren’t in this catalog. <Link href="/data-sources">View Sources</Link></p> : null}
      {nothingToSearch ? null : (
        <>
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
        </>
      )}
      {result.kind === "no-match" ? (
        model.catalogTransientlyUnavailable ? null : (
          <p className="rr-g-second" data-testid="add-source-empty" role="status">
            {noMatchCopy(result.query)}
          </p>
        )
      ) : result.kind === "hidden" ? (
        // One link for everyone: a member's Early features is read-only and says only an admin can change it.
        <p className="rr-g-second" data-testid="add-source-hidden" role="status">
          {hiddenMatchCopy(result.query)}{" "}
          <Link className="text-primary underline" href={`/settings#${DEVELOPMENT_SOURCES_SWITCH.id}`}>Early features</Link>.
        </p>
      ) : (
        <>
          {mainRows.length ? (
            <ul className={LIST_COLUMNS} data-testid="add-source-list">
              {mainRows.map(renderGroup)}
            </ul>
          ) : null}
          {computerRows.length && !mainRows.length ? (
            <>
              <p className="rr-g-second">{ADD_SOURCE_COPY.computerSetupNote}</p>
              <ul className={LIST_COLUMNS} data-testid="add-source-list">
                {computerRows.map(renderGroup)}
              </ul>
            </>
          ) : null}
          {computerRows.length && mainRows.length ? (
            <RowGroup label={ADD_SOURCE_COPY.computerSetup} note={ADD_SOURCE_COPY.computerSetupNote}>
              <ul className={LIST_COLUMNS} data-testid="add-source-computer">
                {computerRows.map(renderGroup)}
              </ul>
            </RowGroup>
          ) : null}
          {!result.rows.length && !result.blocked.length && !notFresh && !model.catalogTransientlyUnavailable ? (
            <div className="rr-g-stack">
              <EmptyRows note={ADD_SOURCE_COPY.empty} />
              <SourceSetupLink link={ADD_SOURCE_COPY.dataSourceUpdates} tone="outlined" />
            </div>
          ) : null}
          {separateBlocked.length ? (
            <RowGroup
              action={allServicesBlocked ? <SourceSetupLink link={ADD_SOURCE_COPY.backToSources} tone="plain" /> : undefined}
              label={ADD_SOURCE_COPY.unavailable}
              note={allServicesBlocked ? ADD_SOURCE_COPY.unavailableNote : undefined}
            >
              <ul className={LIST_COLUMNS}>
                {separateBlocked.map(renderGroup)}
              </ul>
            </RowGroup>
          ) : null}
        </>
      )}
      {searchText.trim() ? <div>
        <Button tone="outlined" onClick={() => { refocusAfterClear.current = true; update(""); }} type="button">{ADD_SOURCE_COPY.clearSearch}</Button>
      </div> : null}
    </div>
  );
}

export function AddSourceLoadFailed({ onRetry, reason, retryToken }: { onRetry?: () => void; reason?: AddSourceListModel["catalogUnavailableReason"]; retryToken?: string }) {
  useConsumeCatalogRetry(retryToken);
  const words = reason === "registry_unreachable" ? ADD_SOURCE_COPY.catalogUnreachable
    : reason === "transient_busy" ? ADD_SOURCE_COPY.catalogBusy
    : reason ? downloadRefusalCopy[reason] : ADD_SOURCE_COPY.loadFailed;
  return (
    <div className="rr-g-stack" data-testid="add-source-load-failed">
      <p className="rr-g-second" role="alert">{words}</p>
      <div className="rr-g-buttons">
        {onRetry ? (
          <Button onClick={onRetry} tone="outlined" type="button">{ADD_SOURCE_COPY.retry}</Button>
        ) : <RetrySourceSetup label={ADD_SOURCE_COPY.retry} retryCatalog={reason !== undefined && reason !== "transient_busy"} />}
      </div>
    </div>
  );
}
