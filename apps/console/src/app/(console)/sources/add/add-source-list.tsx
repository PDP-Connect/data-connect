"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { connectedAccountCountWords } from "../../lib/source-status-words.ts";
import { useAddSourceSearch } from "./use-add-source-search.ts";
import { IcInput } from "@pdpp/brand-react";
import Link from "next/link";
import { useEffect, useRef } from "react";
import { ConnectorMark } from "../../components/connector-mark.tsx";
import {
  ADD_SOURCE_COPY,
  type AddSourceListModel,
  type AddSourceRow,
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
import { extraLabelsForAddSourceRows, groupAddSourceWays, matchingAddSourceWayTitle } from "./add-source-service-rows.ts";

function ServiceRow({ row, wayTitle, extraLabel }: { row: AddSourceRow; wayTitle?: string | undefined; extraLabel?: string | undefined }) {
  const { action, block, collisionWay } = row;
  const blockLinks = block?.links.filter((link) => link.href !== "/data-sources/add") ?? [];
  const isSimpleLink = action && !block && row.accountCount === 0;
  const accessibleName = extraLabel ? `${collisionWay?.accessibleName ?? row.displayName}, ${extraLabel}` : collisionWay?.accessibleName;
  return (
    <li aria-label={isSimpleLink ? undefined : accessibleName} className="break-inside-avoid" data-testid={`add-source-row-${row.connectorKey}`}>
      <Row
        aria-label={isSimpleLink ? accessibleName : undefined}
        action={!isSimpleLink && action ? <SourceSetupLink link={action} tone="plain" /> : undefined}
        href={isSimpleLink ? action.href : undefined}
        mark={<ConnectorMark connectorId={row.connectorKey} icon={row.icon} name={row.displayName} />}
        name={row.displayName}
        prefetch={false}
        second={collisionWay || row.method || wayTitle || extraLabel || row.accountCount > 0 || isUncheckedDefinition(row.definition?.origin) ? (
          <>
            {collisionWay ? <>
              <span className="block">{collisionWay.title}</span>
            </> : <>
              {row.method ? <span className="block">{row.method}</span> : null}
              {wayTitle && wayTitle !== row.method ? <span className="block">{wayTitle}</span> : null}
            </>}
            {extraLabel ? <span className="block">{extraLabel}</span> : null}
            {row.accountCount > 0 ? <span className="block tabular-nums">{connectedAccountCountWords(row.accountCount)}</span> : null}
            <DefinitionOriginNote origin={row.definition?.origin} />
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
  // The connector counts cannot determine the number of distinct service
  // accounts. Keep counts on single-way rows; don't guess a grouped total.
  return (
    <li className="break-inside-avoid">
      <Row name={name} />
      {ways.some((way) => way.action && !way.block) ? <p className="rr-g-second">How do you want to copy your {name} data?</p> : null}
      <ul>
        {ordered.map((way) => {
          const title = way.way?.title ?? way.displayName;
          const extraLabel = extraLabels.get(way.connectorKey);
          const blockLinks = way.block?.links.filter((link) => link.href !== "/data-sources/add") ?? [];
          const second = [
            way === pick ? "Recommended" : null,
            way.block ? way.block.message : !way.action ? ADD_SOURCE_COPY.unavailable : way.way?.summary,
          ].filter(Boolean).join(" · ") || undefined;
          return (
            <li key={way.connectorKey}>
              <Row
                action={way.block && way.action ? <SourceSetupLink link={way.action} tone="plain" /> : undefined}
                href={way.action && !way.block ? way.action.href : undefined}
                name={title}
                prefetch={false}
                second={extraLabel || isUncheckedDefinition(way.definition?.origin) ? (
                  <>{second}{extraLabel ? <span className="block">{extraLabel}</span> : null}<DefinitionOriginNote origin={way.definition?.origin} /></>
                ) : second}
              >
                {blockLinks.length || way.block?.checkAgain ? (
                  <div className="rr-g-stack">
                    {blockLinks.map((link) => <SourceSetupLink key={link.href} link={link} tone="plain" />)}
                    {way.block?.checkAgain ? <RetrySourceSetup tone="plain" /> : null}
                  </div>
                ) : null}
              </Row>
              <DefinitionRemoval definition={way.definition} name={way.displayName} />
            </li>
          );
        })}
      </ul>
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
  notFresh?: { readonly fetchedAt: string | null } | null;
  query: string;
  retryToken?: string;
}) {
  useConsumeCatalogRetry(retryToken);
  const [searchText, update] = useAddSourceSearch(query);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  const developerMode = useDeveloperMode();
  const result = searchAddSourceList(model, searchText, developerMode);
  const searchNeedle = searchText.trim().toLowerCase();
  const nothingToSearch = model.rows.length === 0 && model.blocked.length === 0 && !searchText.trim();
  const shownRows = result.kind === "rows" ? result.rows : [];
  const shownServiceIds = new Set(shownRows.flatMap((row) => row.serviceId ? [row.serviceId] : []));
  const shownBlocked = result.kind === "rows" ? result.blocked : [];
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
    <div className={`grid gap-4 ${LIST_WIDTH}`}>
      {model.catalogLoading ? (
        <BoundedLoading>
          <div className="rr-g-stack">
            <p className="rr-g-second" role="status">{ADD_SOURCE_COPY.catalogLoading}</p>
            <RetrySourceSetup autoCheck label={ADD_SOURCE_COPY.retry} />
          </div>
        </BoundedLoading>
      ) : notFresh ? (
        <div className="rr-g-buttons" data-testid="add-source-not-fresh">
          <p className="rr-g-second" role="status">{ADD_SOURCE_COPY.stale}</p>
          <RetrySourceSetup tone="plain" />
        </div>
      ) : model.catalogTransientlyUnavailable ? <AddSourceLoadFailed reason={model.catalogUnavailableReason} /> : null}
      {model.existingAccountsUnavailable ? <p role="status">{ADD_SOURCE_COPY.accountsUnavailable}</p> : null}
      {model.accountsNotInCatalog && !model.catalogLoading ? <p role="status">Some connected sources aren't in this catalog. <Link href="/data-sources">View Sources</Link></p> : null}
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
        <Button tone="outlined" onClick={() => update("")} type="button">{ADD_SOURCE_COPY.clearSearch}</Button>
      </div> : null}
    </div>
  );
}

export function AddSourceLoadFailed({ onRetry, reason, retryToken }: { onRetry?: () => void; reason?: AddSourceListModel["catalogUnavailableReason"]; retryToken?: string }) {
  useConsumeCatalogRetry(retryToken);
  const words = reason === "registry_unreachable" ? ADD_SOURCE_COPY.catalogUnreachable
    : reason === "transient_busy" ? ADD_SOURCE_COPY.catalogBusy : ADD_SOURCE_COPY.loadFailed;
  return (
    <div className="rr-g-stack" data-testid="add-source-load-failed">
      <p className="rr-g-second" role="alert">{words}</p>
      <div className="rr-g-buttons">
        {onRetry ? (
          <Button onClick={onRetry} tone="outlined" type="button">{ADD_SOURCE_COPY.retry}</Button>
        ) : <RetrySourceSetup label={ADD_SOURCE_COPY.retry} retryCatalog={reason === "registry_unreachable"} />}
      </div>
    </div>
  );
}
