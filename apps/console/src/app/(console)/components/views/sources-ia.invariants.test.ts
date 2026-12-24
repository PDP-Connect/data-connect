// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { NAV_ITEMS } from "@pdpp/brand-react/navigation";
import { productPageNames } from "@pdpp/display/product-words";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { NO_DATA_SOURCES_YET } from "../source-empty-words.ts";
import { buildSourcesDemoSummaries, statusSampleConnectionId } from "../../sources/sources-demo-data.ts";
import { toSourcesView } from "../../sources/sources-view-model.ts";
import { SourcesView } from "../../sources/sources-view.tsx";

Object.assign(globalThis, { React });

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SOURCES = `${HERE}../../sources/`;
const DATA_SOURCES = `${HERE}../../data-sources/`;
const RECORDS_ADD_PAGE_FILE = `${DATA_SOURCES}add/page.tsx`;
const ROUTES_FILE = fileURLToPath(new URL("../../../../../../../reference-implementation/vendor/operator-ui/src/components/views/routes.ts", import.meta.url));
const CONNECT_PAGE_FILE = `${HERE}../../connect/connect-page.tsx`;
const ADD_SUPPORT_FILE = `${HERE}../../lib/source-add-support.ts`;
const SOURCE_SETUP_PRESENTATION_FILE = `${HERE}../../lib/source-setup-presentation.ts`;
const SOURCE_GROUPS_FILE = `${HERE}../../lib/source-groups.ts`;
const ROUTES_ADD_SOURCE_RE = /addSource: `\$\{basePath\}\/\$\{seg\.records\}\/add`/;
const SOURCE_ACTIONABILITY_PROJECTION_RE = /const actionability = projectSourceActionability\(summary\)/;
const RENDERED_VERDICT_STATUS_RE = /const status = actionability\.renderedStatus/;
const RENDERED_VERDICT_PRIMARY_ACTION_RE = /const \{ primaryVerdictAction \} = actionability/;
const RENDERED_VERDICT_NEXT_ACTION_RE = /actionability\.nextAction/;
const INSPECTION_LAYER_FIELDS_RE = /detail_gap_backlog|next_attempt_at|collection_rate|suppressed/;
const RUNTIME_ADVISORY_MODEL_RE = /buildSourcesRuntimeAdvisory\(page\.runtime\)/;
const RUNTIME_ADVISORY_PROP_RE = /runtimeAdvisory=\{runtimeAdvisory\}/;
const RUNTIME_ADVISORY_RENDER_RE = /data-testid="sources-runtime-advisory"/;
const LIST_CONNECTOR_MANIFESTS_RE = /listConnectorManifests\(\)/;
const LIST_OWNER_CONNECTOR_TEMPLATES_RE = /listOwnerConnectorTemplates\(\)/;
const BUILD_CONNECTOR_CATALOG_RE = /buildOwnerConnectorCatalog\(manifests, templates, installSnapshot\?\.catalog \?\? \[\]\)/;
// Add-page decision 1: the page title lives on PageHeader; the catalog has no duplicate heading.
const ADD_SOURCE_TITLE_RE = /title="Add a data source"/;
const SOURCE_PROVIDER_SPECIFIC_COPY_RE = /\b(Amazon|Gmail|GitHub|Slack|ChatGPT|Chase|Notion|Spotify)\b|app password|personal access token/i;
const FORBIDDEN_DEV_STRINGS_RE = /pnpm --dir|packages\/[a-z]|PDPP monorepo checkout|env var per account|pdpp owner-agent connectors|connector_instance_id|source_instance_id|device_token/;
const CONNECT_PAGE_TITLE_RE = /title="Connect an app"/;
// The heading subtitle left (it used banned words); the "Need more data first?" note now points setup to Sources.
// DIRECTION.md Home: setup remains reachable from the app-read page's Add a data source link.


async function sourceFile(name: string): Promise<string> {
  return readFile(`${SOURCES}${name}`, "utf8");
}

// DIRECTION.md, “Data sources /sources”: title, empty state, add action, and the named empty update slot.
test("Sources header and empty state use the specified copy and route", async () => {
  const [page, view] = await Promise.all([readFile(`${DATA_SOURCES}page.tsx`, "utf8"), sourceFile("sources-view.tsx")]);
  assert.match(page, /title=\{productPageNames\.dataSources\}/);
  assert.match(page, /href=\{`\$\{SOURCES_PATH\}\/add`\}>\{productPageNames\.addDataSource\}/);
  // The empty-state sentence has one home (components/source-empty-words.ts); the view must use it.
  assert.match(view, /<Text as="p">\{NO_DATA_SOURCES_YET\}<\/Text>/);
  assert.equal(NO_DATA_SOURCES_YET, "No data sources yet.");
  // DIRECTION.md, “Data sources /sources”: only a truly empty first page uses the all-data-sources empty state.
  assert.match(view, /instances\.length === 0 && !pagingInPlay/);
  assert.match(view, /No data sources on this page\./);
  // DIRECTION.md, “Data sources /sources”: the separate update line uses an empty Suspense fallback.
  assert.match(view, /<Suspense fallback=\{null\}>[\s\S]*<UpdatesReadySlot/);
});

// DIRECTION.md, “Data sources /sources”: controls L1–L21 stay on the list, menu, pager, or source page.
test("each existing list control L1–L21 still has a visible destination", async () => {
  const [view, page, model, sourcePage, technicalPage] = await Promise.all([
    sourceFile("sources-view.tsx"),
    readFile(`${DATA_SOURCES}page.tsx`, "utf8"),
    sourceFile("sources-view-model.ts"),
    readFile(`${SOURCES}[connector]/source-page.tsx`, "utf8"),
    readFile(`${DATA_SOURCES}[connector]/technical/page.tsx`, "utf8"),
  ]);
  const evidence: Array<[string, RegExp]> = [
    ["L1/L2 add source", /Add a data source/],
    ["L3 duplicate review", /Name them/],
    ["L4 duplicate rows", /buildDuplicateSourceReview|instance\.needsOwnerLabel/],
    ["L5 disconnected group", /label="Disconnected"/],
    ["L6 removed group", /label="Removed"/],
    ["L8 row navigation", /href=\{instance\.detailHref\}/],
    ["L9 copyable id", /ariaLabel="Copy connection ID"/],
    ["L10 source page link", /label: "Open this data source"/],
    // DIRECTION.md, “Data sources /sources”: menu copy does not expose server next-action wording.
    ["L11 next step", /statusWords\.action/],
    ["L12 sync/reprocess", /runConnectorNowAction[\s\S]*Reprocess all exports/],
    ["L13 add export", /Add another export/],
    ["L14 details", /Open this data source/],
    ["L15 revoke", /REMOVE_KEEP_LABEL/],
    ["L16 reactivate", /This data source will sync again/],
    ["L17 sync link", /VIEW_SYNC_LABEL/],
    // round-4.md: kind rows link directly into filtered Explore.
    ["L18 explore records", /href=\{`\/explore\?connection=\$\{encodeURIComponent\(connectionId\)\}&stream=\$\{encodeURIComponent\(stream\.name\)\}`\}/],
    ["L19/L20 paging", /<ConnectorSummaryPager/],
    ["L21 saved-session retry", /Remove saved browser session/],
  ];
  const corpus = `${view}\n${page}\n${model}\n${sourcePage}`;
  for (const [control, pattern] of evidence) assert.match(corpus, pattern, `${control} is missing`);
  assert.match(technicalPage, /<SourceTechnicalDetails/);
  assert.match(sourcePage, /<ConnectionIdentityLine/);
  assert.match(sourcePage, /technical=\{`\/data-sources\//);
  assert.match(page, /purgeRetryId/);
  assert.match(page, /SourcesPage addAction=\{addSourceAction\(visible\)\} error=\{params\.error\} message=\{params\.message\} purgeRetryId=\{params\.purge_retry\}/);
});

// DIRECTION.md, “Data sources /sources”: the row action follows the shared table and the menu contains only remaining actions.
test("status actions use their existing handlers and the remaining actions use a real menu", async () => {
  const [view, page, model] = await Promise.all([sourceFile("sources-view.tsx"), readFile(`${DATA_SOURCES}page.tsx`, "utf8"), sourceFile("sources-view-model.ts")]);
  assert.match(view, /const action = instance\.statusWords\.action/);
  // The shared Needs you list assigns emphasis. RowAction uses it for the status action.
  assert.match(view, /const tone = useNeedActionTone\(\);/);
  assert.match(view, /action\.kind === "resume" && instance\.connectionId[\s\S]*action=\{resumeAction\}/);
  assert.match(view, /primaryVerdictAction\?\.kind === "reattach_schedule"[\s\S]*action=\{resumeScheduleAction\}/);
  assert.match(page, /resumeAction=\{resumeConnectionAction\}/);
  assert.match(page, /resumeScheduleAction=\{resumeConnectorScheduleAction\}/);
  assert.match(page, /runNowAction=\{runConnectorNowAction\}/);
  // DIRECTION.md, status row 3: “Set up again” keeps the detail page's existing Add address.
  assert.match(view, /action\.kind === "set_up_again"[\s\S]*source_q=\$\{encodeURIComponent\(instance\.connectorId\)\}/);
  assert.match(view, /Menu\.Trigger[\s\S]*Menu\.Popup/);
  // DIRECTION.md, “Data sources /sources”: Sync now is omitted for server actions owned by another surface.
  assert.match(model, /if \(canSyncFromServer && !rowStartsSync && !serverActionBelongsElsewhere && !instance\.manualStartWithheld\) \{\s*items\.push\(\{ kind: "sync"/);
  assert.match(model, /kind: "add_export"[\s\S]*Add another export/);
  assert.match(model, /kind: "reprocess"[\s\S]*Reprocess all exports/);
  assert.match(view, /setConfirmingRevoke\(true\)/);
  assert.match(view, /setConfirmingReactivate\(true\)/);
  assert.match(view, /data-testid="sources-revoke-ceremony"/);
});

// DIRECTION.md, “Data sources /sources”: the filter stays client-side and paging/error recovery remains below it.
test("filter, notices, loading shape, and pager remain in their specified positions", async () => {
  const [view, page, loading] = await Promise.all([
    sourceFile("sources-view.tsx"),
    readFile(`${DATA_SOURCES}page.tsx`, "utf8"),
    readFile(`${DATA_SOURCES}loading.tsx`, "utf8"),
  ]);
  assert.match(view, /listRows\.length > 10/);
  assert.match(view, /onChange=\{setQuery\}/);
  // DIRECTION.md, “What must stay true” item 2: the note counts the rows the filter searches, not the folded ones.
  assert.match(view, /Filtering the \$\{formatCount\(listRows\.length, language\)\} data sources on this page\./);
  assert.match(page, /error && purgeRetryId/);
  assert.match(view, /sources-runtime-advisory/);
  assert.match(view, /sources-duplicate-review/);
  assert.match(page, /ConnectorSummaryPager/);
  // DIRECTION.md, “Data sources /sources”: loading uses the title-and-rows list shape.
  // The page's own title and button come first, then plain rows (SourcesLoadingSkeleton).
  assert.match(loading, /<SourcesLoadingSkeleton \/>/);
});

test("the Add a data source route exists", async () => {
  const routes = await readFile(ROUTES_FILE, "utf8");
  assert.match(routes, ROUTES_ADD_SOURCE_RE);
});

// Add-page design "Page 1": one list of services that can be connected, found by search.
test("the Add page builds one list of connectable services from the catalog", async () => {
  const [page, read, list, header, boundary] = await Promise.all([
    readFile(RECORDS_ADD_PAGE_FILE, "utf8"),
    readFile(`${SOURCES}add/add-source-catalog-read.ts`, "utf8"),
    readFile(`${SOURCES}add/add-source-list.tsx`, "utf8"),
    readFile(`${SOURCES}add/add-source-header.tsx`, "utf8"),
    readFile(`${SOURCES}add/add-source-status-boundary.tsx`, "utf8"),
  ]);
  assert.match(read, LIST_CONNECTOR_MANIFESTS_RE);
  assert.match(read, LIST_OWNER_CONNECTOR_TEMPLATES_RE);
  assert.match(read, BUILD_CONNECTOR_CATALOG_RE);
  assert.ok(page.includes("startAddSourceCatalogReads({ boundedCatalog: true, checkKeyStorage: true, retryToken"));
  assert.match(page, /buildAddSourceList\(/);
  assert.match(page, /<AddSourceStatusBoundary /);
  assert.match(boundary, /<AddSourceList /);
  assert.match(page, /<AddSourceTask>/);
  assert.match(header, /title=\{ADD_SOURCE_COPY\.heading\}/);
  assert.match(list, /name="source_q"/);
  assert.match(list, /ADD_SOURCE_COPY\.searchPlaceholder/);
  assert.doesNotMatch(list, /<details/);
});

test("Sources still projects summary actionability without putting diagnostics on the list", async () => {
  const [model, view] = await Promise.all([
    sourceFile("sources-view-model.ts"),
    sourceFile("sources-view.tsx"),
  ]);
  assert.match(model, SOURCE_ACTIONABILITY_PROJECTION_RE);
  assert.match(model, RENDERED_VERDICT_STATUS_RE);
  assert.match(model, RENDERED_VERDICT_PRIMARY_ACTION_RE);
  assert.match(model, RENDERED_VERDICT_NEXT_ACTION_RE);
  assert.doesNotMatch(view, INSPECTION_LAYER_FIELDS_RE);
});

test("Sources still renders one global runtime notice from the bounded summary", async () => {
  const [page, view] = await Promise.all([
    readFile(`${DATA_SOURCES}page.tsx`, "utf8"),
    sourceFile("sources-view.tsx"),
  ]);
  assert.match(page, RUNTIME_ADVISORY_MODEL_RE);
  assert.match(page, RUNTIME_ADVISORY_PROP_RE);
  assert.match(view, RUNTIME_ADVISORY_RENDER_RE);
});

test("manual upload rows keep their import actions and existing-source route", async () => {
  const [view, model] = await Promise.all([
    sourceFile("sources-view.tsx"),
    sourceFile("sources-view-model.ts"),
  ]);
  // DIRECTION.md, “Data sources /sources”: the pure menu model supplies the existing import actions.
  assert.match(model, /label: "Add another export"/);
  assert.match(model, /label: "Reprocess all exports"/);
  assert.match(model, /instance\.manualUploadHref/);
  assert.match(model, /connection_id/);
  // DIRECTION.md, “Data sources /sources”: the menu renders the model's remaining controls.
  assert.match(view, /sourceRowMenuItems\(instance, interactive\)/);
  assert.match(model, /instance\.sourceKind !== "manual"/);
});

test("Sources keeps the summary projection separate from the Add catalog", async () => {
  const [page, view] = await Promise.all([
    readFile(`${DATA_SOURCES}page.tsx`, "utf8"),
    sourceFile("sources-view.tsx"),
  ]);
  assert.match(page, /toSourcesView/);
  assert.match(page, /<SourcesView/);
  assert.match(page, /isActiveConnectorRunSummaryStatus[\s\S]*connector-run-summary-status\.ts/);
  assert.match(page, /isActiveConnectorRunSummaryStatus\(\s*s\.last_run\.status\s*\)/);
  assert.doesNotMatch(view, /connection-catalog/);
  assert.doesNotMatch(view, /AddConnectionGuidance/);
});

test("Sources and source setup do not show developer-only strings", async () => {
  const [view, support, groups, presentation] = await Promise.all([
    sourceFile("sources-view.tsx"),
    readFile(ADD_SUPPORT_FILE, "utf8"),
    readFile(SOURCE_GROUPS_FILE, "utf8"),
    readFile(SOURCE_SETUP_PRESENTATION_FILE, "utf8"),
  ]);
  assert.doesNotMatch(view, FORBIDDEN_DEV_STRINGS_RE);
  assert.doesNotMatch(support, FORBIDDEN_DEV_STRINGS_RE);
  assert.doesNotMatch(groups, FORBIDDEN_DEV_STRINGS_RE);
  assert.doesNotMatch(presentation, SOURCE_PROVIDER_SPECIFIC_COPY_RE);
  assert.doesNotMatch(presentation, FORBIDDEN_DEV_STRINGS_RE);
});

// DIRECTION.md, shared shell and Connect pages: data-source setup and app read access remain separate destinations.
test("shared navigation distinguishes Data sources from app access", () => {
  // DIRECTION.md, “The frame and the menu”: the collection surface is Data sources and app access is under Apps.
  assert.equal(NAV_ITEMS.find(item => item.href === "/data-sources")?.label, productPageNames.dataSources);
  const apps = NAV_ITEMS.find(item => item.href === "/apps");
  assert.ok(apps);
  assert.equal(apps.label, productPageNames.apps);
  assert.equal(apps.children?.find(item => item.href === "/connect-an-app")?.label, productPageNames.connectAnApp);
});

test("Connect apps stays a read-access page that points setup to Sources", async () => {
  const connect = await readFile(CONNECT_PAGE_FILE, "utf8");
  const technical = await readFile(`${HERE}../../connect-an-app/technical/page.tsx`, "utf8");
  assert.match(connect, CONNECT_PAGE_TITLE_RE);
  assert.match(connect, /technical="\/connect-an-app\/technical"/);
  assert.match(technical, /href=\{dashboardRoutes\.section\.addSource\}[\s\S]{0,50}Add a data source/);
  assert.doesNotMatch(connect, LIST_CONNECTOR_MANIFESTS_RE);
  assert.doesNotMatch(connect, ADD_SOURCE_TITLE_RE);
});


test("every unfinished setup shows as a row with Continue", () => {
  const sample = (["mixed", "healthy", "attention"] as const).flatMap(buildSourcesDemoSummaries).find((source) => source.connection_id === statusSampleConnectionId(9));
  assert.ok(sample);
  const empty = { ...sample, last_run: null, connection_id: "retired-attempt", total_records: 0, total_records_state: "known_zero" as const, stream_records: [], connection_health: { ...sample.connection_health, conditions: [] } };
  const withRecords = { ...empty, connection_id: "with-records", total_records: 3, total_records_state: "known" as const };
  const another = { ...withRecords, connection_id: "same-kind" };
  const router = { back() {}, forward() {}, push() {}, replace() {}, refresh() {}, prefetch: async () => {}, hmrRefresh() {} };
  const action = async () => {};
  const run = async () => ({ ok: true as const, run_id: "run", trace_id: "trace" });
  const render = (summaries: Parameters<typeof toSourcesView>[0]) => renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: router as never }, createElement(SourcesView, { instances: toSourcesView(summaries), interactive: false, reactivateAction: action, resumeAction: action, resumeScheduleAction: action, revokeAction: action, runNowAction: run })));
  // An unfinished setup always shows as a row under "Setup unfinished" with "Continue", with or without evidence of sign-in or records.
  const retired = render([empty]);
  assert.match(retired, /Setup unfinished/);
  assert.match(retired, /data-source-row="retired-attempt"/);
  assert.match(retired, />Continue</);
  assert.doesNotMatch(retired, /No data sources yet/);
  // A first sync that ran and found nothing is a result, not an unfinished setup.
  assert.doesNotMatch(render([{ ...empty, last_run: sample.last_run }]), /Setup unfinished/);
  const mixed = render([empty, withRecords, another]);
  assert.match(mixed, /Setup unfinished · 3/);
  for (const id of ["retired-attempt", "with-records", "same-kind"]) assert.match(mixed, new RegExp(`data-source-row="${id}"`));
});
