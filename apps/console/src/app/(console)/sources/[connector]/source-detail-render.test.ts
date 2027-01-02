// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { sourceOwnName } from "./source-header-lines.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { mock, test } from "node:test";
import * as navigation from "next/navigation";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { recountRenderCounts } from "../../../../../../../reference-implementation/test/fixtures/recount-render-counts.ts";
import { hasPrimaryOwnerLocalDeviceRemediation, primaryRequiredAction } from "../../lib/source-actionability.ts";
import type { RefConnectorSummary } from "../../lib/ref-client.ts";
import { canStartSync, sourceStateSentence, sourceStatusWords, type SourceStatusRow } from "../../lib/source-status-words.ts";
import { lifecycleCases, START_LABELS, startCases } from "../../lib/start-control.matrix.ts";
import { AGREEMENT_STATES, agreementPractice } from "./agreement-practice.ts";
import { buildRecoveryDemoModel } from "./source-detail-demo-data.ts";
import * as practice from "./source-page-practice.ts";

Object.assign(globalThis, { React });

const NO_SEND_FAILURE = /could not send/;
const NOW = new Date("2026-11-24T12:00:00.000Z");
/** The language and zone the page was written in, unless a test names its own. */
const PERSON = { language: "en-US", zone: 0 } as const;

function Link({ children, href, ...props }: React.ComponentProps<"a"> & { href: string }) {
  return createElement("a", { ...props, href }, children);
}

function IcButton({ children, className, variant = "default", ...props }: React.ComponentProps<"button"> & {
  size?: string;
  variant?: string;
}) {
  delete props.size;
  return createElement("button", { ...props, className: [className, `variant-${variant}`].filter(Boolean).join(" "), "data-variant": variant, type: props.type ?? "button" }, children);
}

function IcInput({ className, ...props }: React.ComponentProps<"input"> & { className?: string }) {
  return createElement("input", { ...props, className });
}

function Section({ action, children, description, id, title }: {
  action?: React.ReactNode;
  children?: React.ReactNode;
  description?: React.ReactNode;
  id?: string;
  title: React.ReactNode;
}) {
  return createElement("section", { id },
    createElement("header", null, createElement("h2", null, title), action),
    description ? createElement("p", null, description) : null,
    children
  );
}

function PageHeader({ actions, breadcrumbs, count, description, title }: {
  actions?: React.ReactNode;
  breadcrumbs?: { href: string; label: string }[];
  count?: string;
  description?: React.ReactNode;
  title: React.ReactNode;
}) {
  return createElement("header", null,
    createElement("nav", null, breadcrumbs?.map((item) => createElement(Link, { href: item.href, key: item.href }, item.label))),
    createElement("h1", null, title),
    description ? createElement("p", null, description) : null,
    count ? createElement("p", null, count) : null,
    actions
  );
}

function DataList({ ariaLabel, children }: { ariaLabel?: string; children: React.ReactNode }) {
  return createElement("ul", { "aria-label": ariaLabel }, children);
}

function StatusBadge({ status, vocabulary }: { status: string; vocabulary: Record<string, { label: string }> }) {
  return createElement("span", { "data-status-badge": status }, vocabulary[status]?.label ?? status);
}

function IcTimestamp({ value }: { value: string }) {
  return createElement("time", { dateTime: value }, value);
}

function Caption({ as, children, ...rest }: { as?: string; children?: React.ReactNode } & Record<string, unknown>) {
  return createElement(as ?? "span", rest, children);
}

function Shell({ children }: { children: React.ReactNode }) {
  return createElement("div", { "data-testid": "shell" }, children);
}

function ConnectorMark() {
  return createElement("span", { "aria-hidden": true, "data-testid": "connector-mark" });
}

function SourceStatusText({ status }: { status: { words: string } }) {
  return createElement("span", null, status.words);
}

mock.module("server-only", { namedExports: {} });
mock.module("next/headers", { namedExports: { headers: async () => new Headers({ "accept-language": "en-US" }), cookies: async () => ({ get: () => undefined }) } });
mock.module("next/navigation", {
  namedExports: {
    ...navigation,
    notFound: () => { throw new Error("unexpected notFound"); },
    redirect: (href: string) => { throw new Error(`unexpected redirect: ${href}`); },
    useRouter: () => ({ refresh() {} }),
  },
});
mock.module("next/link", { namedExports: { default: Link } });
mock.module("@pdpp/brand-react", {
  namedExports: {
    Caption,
    IcButton,
    IcInput,
    IcTimestamp,
    buttonVariants: ({ size, variant }: { size?: string; variant?: string } = {}) =>
      `button-size-${size ?? "md"} variant-${variant ?? "default"}`,
  },
});
function Callout({ children, className }: { children: React.ReactNode; className?: string }) {
  return createElement("div", { className, "data-testid": "callout" }, children);
}
mock.module("@pdpp/operator-ui/components/primitives", {
  namedExports: { Callout, DataList, IcTimestamp, PageHeader, Section, StatusBadge },
});
mock.module("@pdpp/operator-ui/components/copy-button", {
  namedExports: {
    CopyButton: ({ ariaLabel }: { ariaLabel: string }) => createElement("button", { "aria-label": ariaLabel, type: "button" }, "Copy"),
  },
});
mock.module(new URL("../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: Shell },
});
mock.module(new URL("../../components/connector-mark.tsx", import.meta.url).href, { namedExports: { ConnectorMark } });
mock.module(new URL("../../components/source-status-text.tsx", import.meta.url).href, { namedExports: { SourceStatusText } });
mock.module("../../components/server-unreachable.tsx", {
  namedExports: { ServerUnreachable: () => null },
});
mock.module(new URL("../../syncs/[runId]/pending-run-code.tsx", import.meta.url).href, {
  namedExports: {
    PendingRunCode: ({ runId, fallback }: { runId: string; fallback: React.ReactNode }) =>
      runId === "run-active-with-code" ? createElement("button", { "data-run": runId }, "Submit code") : fallback,
  },
});
mock.module(new URL("../actions.ts", import.meta.url).href, {
  namedExports: { runConnectorNowAction: async () => ({ ok: true }) },
});
mock.module(new URL("./actions.ts", import.meta.url).href, {
  namedExports: {
    deleteConnectionAction: async () => {},
    removeConnectionInPlaceAction: async () => {},
    pauseConnectionAction: async () => {},
    renameConnectionAction: async () => ({ ok: true, display_name: "Name" }),
    resetAndSyncConnectionAction: async () => ({ ok: true }),
    resumeConnectionAction: async () => {},
    resumeSetupConnectionAction: async () => {},
    revokeConnectionAction: async () => {},
  },
});
mock.module(new URL("./confirmation-actions.ts", import.meta.url).href, {
  namedExports: { acknowledgeConnectionLossAction: async () => {}, confirmCoverageHorizonAction: async () => {} },
});
mock.module(new URL("./config-actions.ts", import.meta.url).href, {
  namedExports: { confirmConfigAction: async () => {}, proposeConfigAction: async () => {} },
});
mock.module(new URL("./requested-deletions-action.ts", import.meta.url).href, {
  namedExports: { answerRequestedDeletionsAction: async () => null },
});
mock.module(new URL("./install-connector-action.ts", import.meta.url).href, {
  namedExports: { installConnectorForSourceAction: async () => ({ ok: true }) },
});
mock.module(new URL("../add/connector-install-actions.ts", import.meta.url).href, {
  namedExports: { updateConnectorAction: async () => ({ ok: true }) },
});
mock.module(new URL("./source-update-view-model.ts", import.meta.url).href, {
  namedExports: { buildSourceUpdateModel: () => null },
});

const longAccountName = "avery.long.account.for.workspace@engineering.example.test";
mock.module(new URL("./source-page-practice.ts", import.meta.url).href, {
  namedExports: {
    ...practice,
    buildSourcePracticeModel: (state: string) => {
      const removal = /^remove-(active|paused|revoked|draft|never)-(none|some|uploaded)$/.exec(state);
      if (removal) {
        const [, status = "", holds] = removal;
        // The practice source that never connected holds nothing; the other one holds records.
        const model = practice.buildSourcePracticeModel(status === "never" ? "status-2" : "other-accounts");
        assert.ok(model);
        const count = holds === "some" ? 3 : 0;
        const streams = model.streams.slice(0, 1).map((stream) => ({ ...stream, count_state: count ? "known" as const : "known_zero" as const, record_count: count, retained_record_count: count }));
        const connectionStatus = status === "never" ? model.overview.connectionStatus : status;
        return {
          ...model,
          overview: { ...model.overview, connectionStatus },
          source: {
            ...model.source,
            ...(status === "never" ? {} : { status }),
            ...(holds === "uploaded" ? { source_kind: "manual" } : {}),
            stream_records: streams.map((stream) => ({ count_state: stream.count_state, last_updated: null, record_count: count, retained_record_count: count, stream: stream.name })),
            total_records: count,
            total_records_state: count ? "known" as const : "known_zero" as const,
          },
          streams,
        };
      }
      if (state !== "heading-account-wrap") return practice.buildSourcePracticeModel(state);
      const model = practice.buildSourcePracticeModel("other-accounts");
      const device = buildRecoveryDemoModel(1).sourceInstances[0];
      assert.ok(model && device);
      return {
        ...model,
        source: { ...model.source, display_name: longAccountName },
        sourceInstances: [device, {
          ...device,
          connector_instance_id: "cin_heading_second",
          source_instance_id: "src_heading_second",
        }],
      };
    },
  },
});

const renderedPage = (async () => {
  const { default: ConnectorPage } = await import("../../data-sources/[connector]/page.tsx");
  return ConnectorPage;
})();

async function renderDemo(demo: string): Promise<JSDOM> {
  const ConnectorPage = await renderedPage;
  const page = await ConnectorPage({ params: Promise.resolve({ connector: "cin_demo_claude_code_workstation" }), searchParams: Promise.resolve({ demo }) });
  return new JSDOM(renderToStaticMarkup(page));
}

test("the source route keeps its full account under the service title and breaks after punctuation", async () => {
  const { window } = await renderDemo("heading-account-wrap");
  const header = window.document.querySelector("header.rr-g-page__head");
  assert.equal(header?.querySelector("h1")?.textContent, "Northwind");
  const account = [...(header?.querySelectorAll("p") ?? [])].find((line) => line.textContent === longAccountName);
  assert.ok(account, "the full account is visible under the service title");
  assert.deepEqual(
    [...account.querySelectorAll("wbr")].map((point) => point.previousSibling?.textContent?.slice(-1)),
    [".", ".", ".", ".", "@", ".", "."],
  );
});

function visibleOutsideDetails(dom: JSDOM): string {
  const document = dom.window.document.cloneNode(true) as Document;
  for (const details of [...document.querySelectorAll("details")]) details.remove();
  return (document.body.textContent ?? "").replace(/\s+/gu, " ").trim();
}

test("an archived entry’s page names it, says where it came from, offers no sync, schedule or new account, and offers an app", async () => {
  const dom = await renderDemo("archive-leftover");
  const header = dom.window.document.querySelector("header.rr-g-page__head");
  const heading = header?.querySelector("h1")?.textContent ?? "";
  assert.ok(heading.length > 0 && !heading.includes("cin_"), `the heading is a name, never an id: ${heading}`);
  // The heading is the service; the account it had is the line under it, as on any source page.
  assert.equal(heading, "Northwind");
  assert.ok([...(header?.querySelectorAll("p") ?? [])].some((line) => line.textContent === "scene-account"), "the account is the line under the heading");
  const text = visibleOutsideDetails(dom);
  assert.match(text, /Saved from a data source that was removed\./);
  // "Connect an app": the approval chooser offers an archived entry that holds records, so an app can be given it.
  assert.doesNotMatch(text, /Sync now|\bConnect\b(?! an app)|Needs your action|Add another|Schedule|Set up again|Pause/);
  assert.ok(dom.window.document.querySelector('a[href="/connect-an-app"]'), "it offers to connect an app");
  assert.match(text, /Apps that can read this ?No app can read this\./, "it says which apps can read it: here, none");
  assert.doesNotMatch(text, /No app can read this yet/, "no \"yet\" on an archived entry’s page");
});

test("an archived source shows what was saved without early or unchecked notices", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const { definitionOriginNote } = await import("../../lib/connector-definition.ts");
  const base = buildRecoveryDemoModel(1, false);
  const model = {
    ...base,
    manifest: { ...base.manifest, capabilities: { ...base.manifest.capabilities, public_listing: { tier: "preview" as const } } },
    source: {
      ...base.source,
      manual_start: { admitted: false, reason: "connector_install_invalid", until: null } as const,
      source_visibility: "archived" as const,
    },
  };
  const originNote = definitionOriginNote({ origin: "added_on_server", removal: "available" });
  const updateDemo = { confirmed: true, connectorKey: model.connectorId, currentVersion: "1.0.0", otherSources: [], targetDigest: "next", targetVersion: "2.0.0" };
  const html = renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), originNote, updateDemo }));
  const text = visibleOutsideDetails(new JSDOM(html));
  assert.match(text, /Saved from a data source that was removed\./);
  assert.doesNotMatch(text, /is an early data source|DataConnect has not checked it|needs a repair|Update available|2\.0\.0/);
});

test("unresolved device commands do not offer an empty steps panel", async () => {
  const dom = await renderDemo("device-no-steps");
  assert.doesNotMatch(visibleOutsideDetails(dom), /Command unavailable/);
  assert.ok(![...dom.window.document.querySelectorAll("button")].some((node) => node.textContent === "What to do"));
});



test("every status row keeps the shared state choice and its actions", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  for (let row = 1; row <= 25; row++) {
    const dom = await renderDemo(`status-${row}`);
    assert.equal(dom.window.document.querySelector('[data-status-row]')?.getAttribute("data-status-row"), String(row));
    const model = buildRecoveryDemoModel(row as SourceStatusRow);
    const sentence = sourceStateSentence(model.source, { now: NOW, name: model.source.connector_display_name ?? model.manifest.display_name ?? model.displayName });
    if (![11, 14, 15, 16, 19, 20].includes(row)) assert.ok(dom.window.document.querySelector('[data-testid="source-state-sentence"]')?.textContent?.startsWith(sentence.text), `row ${row}`);
    assert.ok(dom.window.document.querySelector('a[href*="/technical"]'));
    assert.equal(dom.window.document.querySelector('details[data-testid="source-details"]'), null);
  }
});

// round-4.md: kind rows now open filtered Explore.
test("record kinds use human names, known counts, and dates", async () => {
  const dom = await renderDemo("atlas");
  const row = dom.window.document.querySelector('a[href$="stream=messages"]');
  assert.match(row?.textContent ?? "", /Messages/);
  assert.match(row?.textContent ?? "", /428/);
  assert.match(row?.textContent ?? "", /newest/);
});

test("connected sources show What is here only when there is a record detail or action", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  for (const row of [8, 16] as const) {
    const base = buildRecoveryDemoModel(row, false);
    const model: ReturnType<typeof buildRecoveryDemoModel> = {
      ...base,
      manualUploadHref: null,
      source: { ...base.source, stream_records: [], total_records: 0, total_records_state: "known_zero" as const },
      streams: [],
    };
    const render = (view: typeof model) => new JSDOM(renderToStaticMarkup(
      createElement(ConnectorPageView, { language: "en-US", model: view, now: NOW.toISOString(), updateDemo: null }),
    )).window.document;
    const headings = (document: Document) => [...document.querySelectorAll("h2")].map((heading) => heading.textContent);
    assert.ok(!headings(render(model)).includes("What is here"), `row ${row}: the heading has no rows or actions`);
    const upload = render({ ...model, manualUploadHref: "/connect/manual-upload/fixture" });
    assert.ok(headings(upload).includes("What is here"));
    assert.ok(upload.querySelector('a[href="/connect/manual-upload/fixture"]'));
  }
});

test("an interrupted WhatsApp chat export ends with one upload action in the notice", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const base = buildRecoveryDemoModel(16, false);
  const manifest = JSON.parse(readFileSync(new URL(
    "../../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/whatsapp/manifest.json",
    import.meta.url
  ), "utf8")) as typeof base.manifest & { connector_id: string; connector_key: string; display_name: string };
  assert.equal(manifest.setup?.modality, "manual_or_upload");
  const connectionId = "cin_whatsapp_export";
  const uploadHref = `/connect/manual-upload/${manifest.connector_key}?connection_id=${connectionId}`;
  const source = {
    ...base.source,
    acquisition_coverage: null,
    connector_id: manifest.connector_id,
    connector_display_name: manifest.display_name,
    display_name: manifest.display_name,
    source_kind: "manual" as const,
    last_successful_run: null,
    last_run: {
      ...base.source.last_run!,
      status: "abandoned" as const,
      terminal_reason: "controller_terminated_before_run_finished",
      failure_reason: null,
      trigger_kind: "manual",
    },
  };
  const model = {
    ...base, connectionId, connectorId: manifest.connector_key,
    connectorInstanceId: connectionId, manifest, manualUploadHref: uploadHref,
    schedule: null, source,
  };
  const doc = new JSDOM(renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US",
    model, now: NOW.toISOString(), updateDemo: null,
  }))).window.document;
  const sentence = doc.querySelector('[data-testid="source-state-sentence"]');
  assert.equal(sentence?.textContent?.trim(), "DataConnect closed while this export was being copied. What it copied is kept.");
  const actions = [...doc.querySelectorAll('[data-testid="source-actions"] a, [data-testid="source-actions"] button')];
  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.textContent?.trim(), "Add the export again to finish");
  assert.equal(actions[0]?.getAttribute("href"), uploadHref);
  assert.equal(doc.querySelectorAll(`a[href="${uploadHref}"]`).length, 1);
  assert.equal(doc.body.textContent?.split("Add the export again to finish").length, 2);
});

test("a source that is not a file export keeps the old words after the same abandoned run", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const base = buildRecoveryDemoModel(16, false);
  assert.notEqual(base.source.source_kind, "manual");
  const source = {
    ...base.source,
    last_run: { ...base.source.last_run!, status: "abandoned" as const, terminal_reason: "controller_terminated_before_run_finished", failure_reason: null, trigger_kind: "manual" },
  };
  const doc = new JSDOM(renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US",
    model: { ...base, source }, now: NOW.toISOString(), updateDemo: null,
  }))).window.document;
  const sentence = doc.querySelector('[data-testid="source-state-sentence"]')?.textContent ?? "";
  assert.match(sentence, /^DataConnect closed while this sync was running\./);
  assert.doesNotMatch(doc.body.textContent ?? "", /Add the export again to finish|this export was being copied/);
});

test("technical page keeps the two acknowledgement journeys and original evidence", async () => {
  const { SourceTechnicalDetails } = await import("./source-page.tsx");
  const dom = new JSDOM(renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US", model: buildRecoveryDemoModel(16, true), now: NOW.toISOString() })));
  assert.ok(dom.window.document.querySelector("#history-confirmation form [name=earliest_available]"));
  assert.ok(dom.window.document.querySelector("#history-confirmation form [name=acknowledged_by]"));
  assert.ok(dom.window.document.querySelector('[data-testid="stream-collection-facts"]'));
  assert.match(dom.window.document.body.textContent ?? "", /14 events/);
  assert.ok(dom.window.document.querySelector('[data-testid="diagnostics-details"]'));
});

test("the technical page labels a reason the data source gave and DataConnect does not recognise, inside the folded sync details", async () => {
  const { SourceTechnicalDetails } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(16, true);
  const failed = { ...model.source.last_run!, status: "failed", failure_reason: null, terminal_reason: "connector_reported_failed", connector_error: { code: "some_new_source_code", retryable: false } };
  const withReason = { ...model, source: { ...model.source, last_run: failed } };
  const dom = new JSDOM(renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US", model: withReason, now: NOW.toISOString() })));
  const line = dom.window.document.querySelector('details[data-testid="sync-details"] [data-testid="unrecognized-reason"]');
  assert.equal(line?.textContent, "Reason this data source gave: some_new_source_code");
  const none = new JSDOM(renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US", model, now: NOW.toISOString() })));
  assert.equal(none.window.document.querySelector('[data-testid="unrecognized-reason"]'), null);
  // Free text from the data source is never rendered, only a bounded identifier.
  const prose = { ...model, source: { ...model.source, last_run: { ...failed, connector_error: { message: "the upstream said: boom-7731 for jane@example.test", retryable: false } } } };
  const html = renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US", model: prose, now: NOW.toISOString() }));
  assert.doesNotMatch(html, /boom-7731|jane@example|upstream said/);
  assert.equal(new JSDOM(html).window.document.querySelector('[data-testid="unrecognized-reason"]'), null);
});

test("a held update and its reason are in the source heading before other accounts and records", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(19, true);
  const updateDemo = {
    confirmed: true, connectorKey: model.connectorId, currentVersion: "0.1.30", otherSources: [],
    targetDigest: "next", targetVersion: "1.0.1",
    held: { at: null, digest: "next", kinds: [], reason: "renames_records" as const, version: "1.0.1" },
  };
  const html = renderToStaticMarkup(createElement(ConnectorPageView, {
    language: "en-US", model, now: NOW.toISOString(), updateDemo, viewerCanUpdateConnectors: true,
    otherAccounts: createElement("p", null, "Other accounts"),
  }));
  const doc = new JSDOM(html).window.document;
  const offer = doc.querySelector(".rr-g-page__head #source-update");
  assert.match(offer?.textContent ?? "", /would store records you already have a second time/);
  assert.equal(offer?.querySelector("button")?.textContent, "Update");
  assert.ok(html.indexOf('id="source-update"') < html.indexOf("Other accounts"));
});

// Second step of the row's "Update": the source's own page says why it stopped and holds the one control that runs the update.
test("the source page of a stop that needs an update holds the update control, once", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(16, true);
  const failed = { ...model.source.last_run!, status: "failed", failure_reason: null, terminal_reason: "connector_reported_failed", connector_error: { code: "selector_broke", retryable: false, recovery_hint: { action: "update_selector" } } };
  const withStop = { ...model, source: { ...model.source, last_run: failed } };
  const updateDemo = { confirmed: true, connectorKey: "claude-code", currentVersion: "1.4.0", otherSources: [], targetDigest: "sha256:" + "b".repeat(64), targetVersion: "1.5.0" };
  const html = renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model: withStop, now: NOW.toISOString(), updateDemo, updateReady: true, viewerCanUpdateConnectors: true }));
  assert.match(html, /can’t read it yet|can’t read it yet/);
  assert.equal([...html.matchAll(/<button[^>]*aria-label="Update [^"]*"[^>]*>Update<\/button>/g)].length, 1, "one Update control that runs the update");
  assert.doesNotMatch(html, /<a\b[^>]*>Update<\/a>/, "no second Update that only links");
});

// Risk: the source page said nothing of a ready update to a member, while Home and the list offered them Update (Dot, #1479).
test("the source page of a stop that needs an update asks a member to get an admin, with no Update control", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(16, true);
  const failed = { ...model.source.last_run!, status: "failed", failure_reason: null, terminal_reason: "connector_reported_failed", connector_error: { code: "selector_broke", retryable: false, recovery_hint: { action: "update_selector" } } };
  const withStop = { ...model, source: { ...model.source, last_run: failed } };
  const html = renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model: withStop, now: NOW.toISOString(), updateDemo: null, updateReady: true, viewerCanUpdateConnectors: false }));
  assert.match(html, /Ask an admin to update it\./);
  assert.doesNotMatch(html, />Update<\/(button|a)>/, "no Update a member cannot use");
});

// The server's admission answer decides whether a manual start exists; the stop's preferred step is only a suggestion.
type ManualStart = NonNullable<RefConnectorSummary["manual_start"]>;
const REFUSED: ManualStart = { admitted: false, reason: "provider_pressure_cooldown", until: null };
async function renderStopPage(connector_error: unknown, { armed, updateReady, manual_start }: { armed: boolean; updateReady?: boolean; manual_start?: RefConnectorSummary["manual_start"] }) {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const base = buildRecoveryDemoModel(16, true);
  const last_run = { ...base.source.last_run!, status: "failed", failure_reason: null, terminal_reason: "connector_reported_failed", trigger_kind: "scheduled", connector_error } as never;
  const schedule = armed
    ? { ...(base.source.schedule ?? {}), object: "schedule", enabled: true, effective_mode: "automatic", human_attention_needed: false, ineligibility_reason: null, scheduler_backoff: null, next_due_at: new Date(NOW.getTime() + 30 * 60_000).toISOString() } as never
    : null;
  // A source DataConnect starts itself (an account, not a device that pushes), so a manual start is possible at all.
  const model = { ...base, schedule, overview: { ...base.overview, localDeviceProgress: null }, source: { ...base.source, source_kind: "account", last_run, schedule, manual_start } } as typeof base;
  const updateDemo = updateReady ? { confirmed: true, connectorKey: "claude-code", currentVersion: "1.4.0", otherSources: [], targetDigest: "sha256:" + "b".repeat(64), targetVersion: "1.5.0" } : null;
  // The owner reads this page: they may update.
  const html = renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), updateDemo, updateReady, viewerCanUpdateConnectors: true }));
  const document = new JSDOM(html).window.document;
  const manualStarts = [...document.querySelectorAll("button, a")].filter((node) => /^(Sync now|Sync again|Try again|Retry sync)\b/.test(node.textContent?.trim() ?? ""));
  return { document, manualStarts, text: document.body.textContent ?? "" };
}

test("the source page of a stop with no hint still offers its retry, so the checks below can fail", async () => {
  const { manualStarts } = await renderStopPage({ code: "some_new_source_code", retryable: false }, { armed: false });
  assert.ok(manualStarts.length > 0, "the baseline stop offers a manual start");
});

test("the source page gives a runtime retry or a not_retriable stop its generic Sync now unless the server refused, armed or not", async () => {
  const runtime = { code: "some_new_source_code", retryable: false, recovery_hint: { action: "retry_by_runtime" } };
  const terminal = { code: "some_new_source_code", retryable: false, recovery_hint: { action: "not_retriable" } };
  for (const armed of [true, false]) for (const manual_start of [undefined, { admitted: true as const }]) {
    const label = `${armed ? "armed" : "no schedule"}, ${manual_start ? "admitted" : "unknown"}`;
    const retry = await renderStopPage(runtime, { armed, manual_start });
    assert.match(retry.text, /asked DataConnect to try again later\./, label);
    assert.equal(/try again on its own/.test(retry.text), armed, label);
    assert.deepEqual(retry.manualStarts.map((node) => node.textContent?.trim()), ["Sync now"], `runtime retry: the server did not refuse, so the page starts one, ${label}`);
    const never = await renderStopPage(terminal, { armed, manual_start });
    assert.match(never.text, /said this sync can.t succeed by trying again\./, label);
    assert.doesNotMatch(never.text, /try again on its own|next check/, label);
    assert.deepEqual(never.manualStarts.map((node) => node.textContent?.trim()), ["Sync now"], `not_retriable, ${label}`);
  }
  for (const armed of [true, false]) for (const error of [runtime, terminal]) {
    const refused = await renderStopPage(error, { armed, manual_start: REFUSED });
    assert.deepEqual(refused.manualStarts.map((node) => node.textContent?.trim()).filter((label) => label !== "Force run anyway"), [], `refused, ${armed ? "armed" : "no schedule"}`);
  }
});

test("a stop that needs an update shows the one Update control, and the generic Sync now whenever the server does not refuse a start", async () => {
  for (const hint of ["update_selector", "retry_on_connector_upgrade"]) for (const armed of [true, false]) {
    const error = { code: "some_new_source_code", retryable: false, recovery_hint: { action: hint } };
    const ready = await renderStopPage(error, { armed, updateReady: true });
    const updates = [...ready.document.querySelectorAll("button, a")].filter((node) => node.textContent?.trim() === "Update");
    assert.equal(updates.length, 1, `${hint}: one Update`);
    // An update being ready does not take the ordinary Sync now away: the server's answer alone decides it.
    for (const manual_start of [undefined, { admitted: true as const }]) {
      const beside = await renderStopPage(error, { armed, updateReady: true, manual_start });
      assert.equal([...beside.document.querySelectorAll("button, a")].filter((node) => node.textContent?.trim() === "Update").length, 1, `${hint}: one Update beside Sync now, ${manual_start ? "admitted" : "unknown"}`);
      assert.deepEqual(beside.manualStarts.map((node) => node.textContent?.trim()), ["Sync now"], `${hint}: ready Update beside an ordinary Sync now, ${manual_start ? "admitted" : "unknown"}`);
    }
    const readyRefused = await renderStopPage(error, { armed, updateReady: true, manual_start: REFUSED });
    assert.equal([...readyRefused.document.querySelectorAll("button, a")].filter((node) => node.textContent?.trim() === "Update").length, 1, `${hint}: Update stays when the start is refused`);
    assert.deepEqual(readyRefused.manualStarts.map((node) => node.textContent?.trim()).filter((label) => label !== "Force run anyway"), [], `${hint}: ready Update, refused start`);
    // No update is ready: the stop has no step, and the generic start is the server's to give.
    const none = await renderStopPage(error, { armed, updateReady: false });
    assert.deepEqual(none.manualStarts.map((node) => node.textContent?.trim()), ["Sync now"], `${hint}: no update ready, nothing refuses a start`);
    const refused = await renderStopPage(error, { armed, updateReady: false, manual_start: REFUSED });
    assert.deepEqual(refused.manualStarts.map((node) => node.textContent?.trim()).filter((label) => label !== "Force run anyway"), [], `${hint}: refused`);
  }
});

test("a source the server could not answer for offers no Sync now, with or without an update ready, and the refusal’s time is on the page in words", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const error = { code: "some_new_source_code", retryable: false, recovery_hint: { action: "update_selector" } };
  for (const armed of [true, false]) for (const updateReady of [false, true]) {
    const unknown = await renderStopPage(error, { armed, updateReady, manual_start: null });
    assert.deepEqual(unknown.manualStarts.map((node) => node.textContent?.trim()).filter((label) => label !== "Force run anyway"), [], `unknown, ${armed ? "armed" : "no schedule"}, update ${updateReady ? "ready" : "not ready"}: nothing promises a start`);
    assert.equal(canStartSync(coolingModel(null).source), false);
  }
  const { SourceTechnicalDetails } = await import("./source-page.tsx");
  const refusal = { admitted: false as const, reason: "provider_pressure_cooldown", until: new Date(NOW.getTime() + 20 * 60_000).toISOString() };
  const model = coolingModel(refusal);
  const dom = new JSDOM(renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US", model, now: NOW.toISOString() })));
  const detail = dom.window.document.querySelector('[data-testid="cooldown-detail"]');
  assert.equal(detail?.textContent, "DataConnect can sync it again in 20 minutes.");
  const cooling = dom.window.document.querySelector('[data-testid="detail-action-cooldown-wait"]');
  assert.equal(cooling?.getAttribute("title"), null, "the time is not hidden in a tooltip");
  assert.doesNotMatch(dom.window.document.querySelector('[data-testid="cooldown-detail"]')?.parentElement?.textContent ?? "", new RegExp(refusal.until.slice(0, 16)), "no raw timestamp beside the action");
});

test("the technical page says a cooldown’s time in the person’s own language", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const { SourceTechnicalDetails } = await import("./source-page.tsx");
  const refusal = { admitted: false as const, reason: "provider_pressure_cooldown", until: new Date(NOW.getTime() + 20 * 60_000).toISOString() };
  const dom = new JSDOM(renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "de-DE", zone: "Europe/Berlin", model: coolingModel(refusal), now: NOW.toISOString() })));
  assert.equal(dom.window.document.querySelector('[data-testid="cooldown-detail"]')?.textContent, "DataConnect can sync it again in 20 Minuten.");
});

test("an install the server will not run is worded on the technical page, and unverified files are said in the source page's main body with the reinstall button, with no Sync now", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const { SourceTechnicalDetails } = await import("./source-page.tsx");
  for (const [reason, expected] of [["connector_install_invalid", /needs a repair\./], ["connector_not_installed", /needs a repair\./]] as const) {
    const model = coolingModel({ admitted: false, reason, until: null });
    const dom = new JSDOM(renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US", model, now: NOW.toISOString() })));
    assert.match(dom.window.document.querySelector('[data-testid="reinstall-detail"]')?.textContent ?? "", expected, reason);
    const page = await renderModelPage(model);
    assert.deepEqual(page.manualStarts.filter((label) => label !== "Force run anyway"), [], `${reason}: no Sync now`);
    if (reason === "connector_install_invalid") {
      assert.match(page.text, expected, "the main body says the files could not be checked");
      assert.equal([...page.document.querySelectorAll("button")].filter((node) => node.textContent?.trim() === "Repair").length, 1, "one button that reinstalls it");
    }
  }
});

test("unverified files lead the source page, with the last good sync below the fault", async () => {
  const base = buildRecoveryDemoModel(23, false);
  const lastSuccess = "2026-11-24T11:50:00.000Z";
  const manual_start = { admitted: false, reason: "connector_install_invalid", until: null } as const;
  const model = {
    ...base,
    manifest: { ...base.manifest, capabilities: { ...base.manifest.capabilities, public_listing: { tier: "development" as const } } },
    source: { ...base.source, manual_start, connection_health: { ...base.source.connection_health, last_success_at: lastSuccess } },
  };
  const { document } = await renderModelPage(model);
  const status = document.querySelector("header .rr-g-page__state")?.textContent ?? "";
  assert.match(status, /^.+ needs a repair\./);
  assert.match(status, /Last synced 10 minutes ago/);
  assert.match(document.querySelector("header")?.textContent ?? "", /needs a repair\..*Repair.*is an early data source/, "status, button, then the early note");
  assert.ok(![...document.querySelectorAll("button .rr-g-row__name")].some(node => node.textContent === "Copy everything again"));
  assert.doesNotMatch(status, /\bSynced just now\./);
});

test("an uncopied account has no reset row and a closed Rename has no details", async () => {
  const base = buildRecoveryDemoModel(16, false);
  const { document } = await renderModelPage({
    ...base,
    source: {
      ...base.source,
      source_kind: "account",
      last_device_sync_at: null,
      last_successful_run: null,
      connection_health: { ...base.source.connection_health, last_success_at: null },
      stream_records: [],
    },
  });
  assert.ok(![...document.querySelectorAll("button .rr-g-row__name")].some(node => node.textContent?.startsWith("Copy everything")));
  const rename = document.querySelector("[data-testid=rename-connection]");
  assert.ok(rename);
  assert.ok(!rename.nextElementSibling?.classList.contains("rr-g-row__more"), "closed Rename has no empty details");
});

test("device sources name the computer separately and say whether this is a first copy", async () => {
  const base = buildRecoveryDemoModel(23, false);
  for (const [copied, displayName] of [[false, "this-computer"], [true, "This computer Claude Code"]] as const) {
    const source = {
      ...base.source,
      display_name: displayName,
      source_kind: "local_device" as const,
      last_successful_run: copied ? base.source.last_successful_run : null,
      connection_health: { ...base.source.connection_health, last_success_at: copied ? NOW.toISOString() : null },
      stream_records: [],
    };
    const { document } = await renderModelPage({ ...base, completeAccountCount: 2, source });
    assert.equal(document.querySelector(".rr-g-page__source-account")?.textContent, "This computer");
    const rows = [...document.querySelectorAll("button .rr-g-row__name")].map(node => node.textContent);
    assert.ok(rows.includes(copied ? "Copy everything again" : "Copy everything"));
    assert.ok(rows.includes(`Remove ${document.querySelector("h1")?.textContent}`));
    assert.ok(!rows.some(label => label?.startsWith("Remove This computer")));
  }
});

test("a page of one of two unnamed accounts says when it was added, as the list does", async () => {
  const base = buildRecoveryDemoModel(23, false);
  const source = { ...base.source, connection_account_identity: null, connection_added_at: "2026-11-12T12:00:00Z", display_name: null, source_kind: "account" as const };
  const under = async (extra: Partial<typeof base.source>) => {
    const { document } = await renderModelPage({ ...base, source: { ...source, ...extra } as typeof base.source });
    return document.querySelector(".rr-g-page__source-account")?.textContent ?? null;
  };
  assert.match((await under({ connection_has_sibling: true })) ?? "", /^added\sNov\s12$/u);
  assert.equal(await under({ connection_has_sibling: false }), null);
});

test("the remove form and the server's check use one name for a computer's source", () => {
  for (const saved of ["this-computer", "this-computer Claude Code", "This computer Claude Code"]) {
    assert.equal(sourceOwnName({ connector_id: "claude-code", display_name: saved, source_kind: "local_device" }, "Claude Code"), "This computer");
  }
  assert.equal(sourceOwnName({ connector_id: "claude-code", display_name: "Office laptop", source_kind: "local_device" }, "Claude Code"), "Office laptop");
  assert.equal(sourceOwnName({ connector_id: "steam", display_name: "Weekend", source_kind: "account" }, "Steam"), "Weekend");
});

test("file verification keeps the pending code and Stop for a sync already running", async () => {
  const base = buildRecoveryDemoModel(11, false);
  const lastRun = base.source.last_run;
  assert.ok(lastRun);
  const runId = "run-active-with-code";
  const model = {
    ...base,
    source: {
      ...base.source,
      last_run: { ...lastRun, run_id: runId },
      manual_start: { admitted: false, reason: "connector_install_invalid", until: null } as const,
      owner_state: { ...base.source.owner_state!, resolver: "needs_owner" as const },
      rendered_verdict: { ...base.source.rendered_verdict!, required_actions: [{
        affects: [], audience: "owner", cta: "Enter the code", kind: "add_info",
        satisfied_when: { kind: "attention_resolved" }, surface: { kind: "provider_interaction" },
        target: { kind: "sync", run_id: runId }, terminal: false, urgency: "now",
      }] } as RefConnectorSummary["rendered_verdict"],
      connection_health: { ...base.source.connection_health, conditions: [{
        expires_at: null, id: "AttentionClear:otp_required", message: "Enter the code", observed_at: null,
        origin: "runtime", reason: "otp_required", remediation: null, sensitivity: "owner" as const,
        severity: "blocked" as const, status: "false" as const, type: "AttentionClear",
      }] },
    },
  };
  const { document } = await renderModelPage(model);
  const status = document.querySelector("header .rr-g-page__state");
  assert.match(status?.textContent ?? "", /^.+ needs a repair\./);
  assert.equal(status?.querySelector("button[data-run]")?.getAttribute("data-run"), runId);
  assert.ok(Array.from(status?.querySelectorAll("button") ?? []).some(button => button.textContent === "Stop"));
});

test("a running sync that waits for a sign-in names the step and opens the sync where it is done", async () => {
  const base = buildRecoveryDemoModel(11, false);
  const lastRun = base.source.last_run;
  assert.ok(lastRun);
  const action = {
    affects: [], audience: "owner" as const, cta: "Complete the requested action", kind: "add_info" as const,
    satisfied_when: { kind: "attention_resolved" as const }, surface: { kind: "provider_interaction" as const },
    target: { kind: "sync" as const, run_id: "run-sign-in" }, terminal: false, urgency: "now" as const,
  };
  const { document } = await renderModelPage({
    ...base,
    connectionPrimaryAction: action,
    source: {
      ...base.source,
      last_run: { ...lastRun, run_id: "run-sign-in" },
      owner_state: { ...base.source.owner_state!, resolver: "needs_owner" as const },
      rendered_verdict: { ...base.source.rendered_verdict!, required_actions: [action] },
      connection_health: { ...base.source.connection_health, conditions: [{
        expires_at: null, id: "AttentionClear:manual_action_required", message: "x", observed_at: null,
        origin: "runtime", reason: "manual_action_required", remediation: null, sensitivity: "owner" as const,
        severity: "blocked" as const, status: "false" as const, type: "AttentionClear",
      }] },
    },
  });
  const status = document.querySelector("header .rr-g-page__state");
  assert.match(status?.textContent ?? "", /is waiting for you to finish a step\./);
  assert.doesNotMatch(status?.textContent ?? "", /Syncing now/);
  const step = Array.from(status?.querySelectorAll("a") ?? []).find(link => link.textContent === "Finish the step");
  assert.equal(step?.getAttribute("href"), "/sync-history/run-sign-in/stream");
});

test("unverified files withhold the controls that would start an import", async () => {
  const base = buildRecoveryDemoModel(23, false);
  const model = {
    ...base,
    manualUploadHref: "/connect/manual-upload/example",
    source: { ...base.source, source_kind: "manual" as const, manual_start: { admitted: false, reason: "connector_install_invalid", until: null } as const },
  };
  const { document, text } = await renderModelPage(model);
  assert.equal(document.querySelector('a[href="/connect/manual-upload/example"]'), null);
  assert.doesNotMatch(text, /Read the files again/);
});

async function renderModelPage(model: ReturnType<typeof buildRecoveryDemoModel>) {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const html = renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), updateDemo: null }));
  const document = new JSDOM(html).window.document;
  const manualStarts = [...document.querySelectorAll("button, a")].filter((node) => /^(Sync now|Sync again|Try again|Retry sync)\b/.test(node.textContent?.trim() ?? "")).map((node) => node.textContent?.trim());
  const resumes = [...document.querySelectorAll("button, a")].filter((node) => /^Resume/.test(node.textContent?.trim() ?? "")).length;
  return { document, manualStarts, resumes, text: document.body.textContent ?? "" };
}

test("the source page shows one Early sentence under the name only for a source in development", async () => {
  const base = buildRecoveryDemoModel(16, false);
  for (const tier of ["supported", "preview", "development", undefined] as const) {
    const model = {
      ...base,
      manifest: {
        ...base.manifest,
        display_name: "Example Source",
        capabilities: { ...base.manifest.capabilities, public_listing: tier === undefined ? {} : { tier } },
      },
    };
    const { document } = await renderModelPage(model);
    const notices = [...document.querySelectorAll("header .rr-g-page__intro")]
      .filter((node) => node.textContent?.includes("is an early data source."));
    assert.equal(notices.length, tier === "development" ? 1 : 0);
    if (notices[0]) assert.equal(notices[0].textContent, "Example Source is an early data source. It may stop working.");
  }
});

// A failure back-off schedules the next automatic attempt; the server still admits a manual start, so the page keeps its Sync now.
// Only the server's own refusal (`manual_start`, here a provider-pressure cooldown) hides it.
function coolingModel(manual_start: RefConnectorSummary["manual_start"]) {
  const base = buildRecoveryDemoModel(16, true);
  const last_run = { ...base.source.last_run!, status: "failed", failure_reason: null, terminal_reason: "connector_reported_failed", trigger_kind: "scheduled", connector_error: { code: "upstream_unavailable", message: "x", retryable: true } } as never;
  const next = new Date(NOW.getTime() + 20 * 60_000).toISOString();
  const schedule = { ...(base.source.schedule ?? {}), object: "schedule", enabled: true, effective_mode: "automatic", human_attention_needed: false, ineligibility_reason: null, next_due_at: next,
    scheduler_backoff: { backoff_applied: true, recommended_health_state: "cooling_off", next_run_at: next, consecutive_failures: 2, reason_class: "upstream_unavailable" } } as never;
  return { ...base, schedule, overview: { ...base.overview, localDeviceProgress: null }, source: { ...base.source, source_kind: "account", last_run, schedule, manual_start } } as typeof base;
}

test("a source cooling off on an ordinary failure back-off says it retries on its own and still offers Sync now", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  for (const manual_start of [undefined, { admitted: true as const }]) {
    const backedOff = await renderModelPage(coolingModel(manual_start));
    assert.match(backedOff.text, /on its own/);
    assert.equal(canStartSync(coolingModel(manual_start).source), true);
    assert.ok(backedOff.manualStarts.length > 0, `the server admits a manual start during a failure back-off (${manual_start ? "admitted" : "unknown"})`);
  }
});

test("a source the server refuses a manual start offers no Sync now, and offers it again once the server admits one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const refusal = { admitted: false as const, reason: "provider_pressure_cooldown", until: new Date(NOW.getTime() + 20 * 60_000).toISOString() };
  const refused = await renderModelPage(coolingModel(refusal));
  assert.match(refused.text, /on its own|slow/);
  assert.equal(canStartSync(coolingModel(refusal).source), false);
  assert.deepEqual(refused.manualStarts.filter((label) => label !== "Force run anyway"), []);
  // The server's answer is what changes the page: the same source, admitted now (the cooldown ended), starts one. The check can fail.
  const admitted = await renderModelPage(coolingModel({ admitted: true }));
  assert.ok(admitted.manualStarts.length > 0, "an admitted start is offered");
});

// A schedule that is off is the person's own frequency choice: the page offers no Resume, and a run-now follows the server.
test("a schedule that is off offers no Resume, and its one run-now follows the server’s answer, whatever the newest stop suggests", async () => {
  const paused = (connector_error: unknown, manual_start?: RefConnectorSummary["manual_start"]) => {
    const base = agreementPractice("schedule-off-failure")!;
    const last_run = { ...base.source.last_run!, status: "failed", failure_reason: null, terminal_reason: "connector_reported_failed", connector_error } as never;
    // An account DataConnect starts itself, so a run-now is possible at all.
    return { ...base, overview: { ...base.overview, localDeviceProgress: null }, source: { ...base.source, last_run, manual_start } } as typeof base;
  };
  const ordinary = await renderModelPage(paused({ code: "some_new_source_code", retryable: false }));
  assert.equal(ordinary.resumes, 0, "nothing is paused");
  assert.equal(ordinary.manualStarts.length, 1, "an ordinary stop keeps one run-now");
  for (const recovery_hint of [{ action: "not_retriable" }, { action: "retry_by_runtime" }]) {
    const error = { code: "some_new_source_code", retryable: false, recovery_hint };
    const page = await renderModelPage(paused(error));
    assert.equal(page.resumes, 0, recovery_hint.action);
    assert.ok(page.manualStarts.length > 0, `${recovery_hint.action}: the stop’s hint does not remove the run-now`);
    const refused = await renderModelPage(paused(error, { admitted: false, reason: "run_already_active", until: null }));
    assert.equal(refused.resumes, 0, recovery_hint.action);
    assert.deepEqual(refused.manualStarts, [], `${recovery_hint.action}: the server refused, so no run-now`);
  }
});

// A finished sync never says "trying again on its own", so the retry decision of a back-off does not follow it onto the page.
test("a sync that finished while the schedule is cooling off carries no stop decision: the page offers a manual start again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const cooling = (status: string) => {
    const base = buildRecoveryDemoModel(16, true);
    const next = new Date(NOW.getTime() + 20 * 60_000).toISOString();
    const schedule = { ...(base.source.schedule ?? {}), object: "schedule", enabled: true, effective_mode: "automatic", human_attention_needed: false, ineligibility_reason: null, next_due_at: next,
      scheduler_backoff: { backoff_applied: true, recommended_health_state: "cooling_off", next_run_at: next, consecutive_failures: 2, reason_class: "retry" } } as never;
    const last_run = { ...base.source.last_run!, status, failure_reason: null, terminal_reason: null, connector_error: null, known_gaps: [] } as never;
    const source = { ...base.source, source_kind: "account", last_run, schedule, owner_state: { ...base.source.owner_state!, resolver: "system_degraded" } } as typeof base.source;
    return { ...base, schedule, overview: { ...base.overview, localDeviceProgress: null }, source } as typeof base;
  };
  const finished = cooling("succeeded");
  assert.equal(canStartSync(finished.source), true);
  assert.doesNotMatch(sourceStatusWords(finished.source, { now: NOW }).words, /on its own/);
  const page = await renderModelPage(finished);
  assert.ok(page.manualStarts.length > 0, "the finished sync lets the person start another");
});

// A completed run never inherits a stop's policy, even when its own recognised gap says a retry is coming.
test("a sync that finished with a recognised gap while cooling off still offers the base Sync now on the page", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const base = buildRecoveryDemoModel(16, true);
  const next = new Date(NOW.getTime() + 20 * 60_000).toISOString();
  const schedule = { ...(base.source.schedule ?? {}), object: "schedule", enabled: true, effective_mode: "automatic", human_attention_needed: false, ineligibility_reason: null, next_due_at: next,
    scheduler_backoff: { backoff_applied: true, recommended_health_state: "cooling_off", next_run_at: next, consecutive_failures: 1, reason_class: "upstream_unavailable" } } as never;
  const gap = { kind: "skip_result", stream: "messages", reason: "upstream_unavailable" };
  const last_run = { ...base.source.last_run!, status: "succeeded_with_gaps", failure_reason: null, terminal_reason: null, connector_error: null, known_gaps: [gap] } as never;
  const collection_report = [{ stream: "messages", coverage_condition: "retryable_gap", collected: 0 }] as never;
  // A measured zero held and nothing copied: the gap reaches the main line, so its cause joins the words.
  const source = { ...base.source, source_kind: "account", stream_records: [{ stream: "messages", last_updated: null, record_count: 0, retained_record_count: 0, count_state: "known" }], last_run, schedule, collection_report, owner_state: { ...base.source.owner_state!, resolver: "healthy" } } as typeof base.source;
  const model = { ...base, schedule, overview: { ...base.overview, localDeviceProgress: null }, source } as typeof base;
  const words = sourceStatusWords(source, { now: NOW });
  assert.match(words.words, /on its own/, "the words still say a retry is coming");
  assert.equal(canStartSync(source), true);
  const page = await renderModelPage(model);
  assert.ok(page.manualStarts.length > 0, "the completed run keeps the base manual start");
});

test("a source without recent syncs has no history section", async () => {
  for (const state of ["status-19", "status-20", "status-22", "status-22-failed-last-run"]) {
    const dom = await renderDemo(state);
    assert.doesNotMatch(visibleOutsideDetails(dom), /Sync history|No syncs yet|Sync history are not listed here/);
  }
});

test("a paused device has no remote Resume action", async () => {
  const dom = await renderDemo("status-10-local-device");
  const controls = [...dom.window.document.querySelectorAll("button, a")].map((element) => element.textContent?.trim());
  assert.ok(!controls.includes("Resume"));
  assert.ok(controls.includes("View this device"));
});

// The main page's words are tested against every development state, using the
// actual controls, update component, settings editor and management dialogs.
test("every practice state obeys the words and folds contract", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const { SOURCE_PRACTICE_STATES } = await import("./source-page-practice.ts");
  const { bannedCopyProblems, visibleText } = await import("../add/banned-copy.ts");
  const extra = /\b(?:details|diagnostics|version|collector|retained|coverage|covered|considered|fetched|gaps?|retryable|dead-lettered|outbox|heartbeat|posture|freshness|backoff|configuration|revision|events|run)\b|\bsync position\b|\bsaved browser session\b|\bnot measured\b|\bnobody has described\b|\b(?:cin|run|conn|dsi|dev)_[a-z0-9_]+\b|\b(?:PDPP|interaction|assistance|surface|stream)\b|close this tab/iu;
  const problems: string[] = [];
  for (const state of SOURCE_PRACTICE_STATES) {
    const dom = await renderDemo(state);
    const document = dom.window.document;
    const technicalLinks = [...document.querySelectorAll('a[href*="/technical"]')].filter((node) => node.textContent === "Technical details");
    assert.equal(technicalLinks.length, 1, state);
    assert.equal(technicalLinks[0]?.textContent, "Technical details");
    technicalLinks[0]?.parentElement?.remove();
    const html = document.body.innerHTML;
    problems.push(...bannedCopyProblems(html, { allowWords: ["install"] }).map((problem) => `${state}: ${problem}`));
    const own = html.replace(/<details\b[^>]*>\s*<summary\b[^>]*>\s*What went wrong\s*<\/summary>[\s\S]*?<\/details>/gu, "");
    const hit = visibleText(own).replaceAll("sign-in details", "sign-in").match(extra);
    if (hit) problems.push(`${state}: ${hit[0]}`);
    for (const details of document.querySelectorAll("details")) assert.equal(details.querySelector("summary")?.textContent?.trim(), "What went wrong", state);
    const headings = [...document.querySelectorAll("h2")].map((heading) => heading.textContent);
    if (headings.includes("Schedule")) {
      assert.ok(headings.indexOf("What is here") < headings.indexOf("Schedule"), state);
      assert.ok(headings.indexOf("Schedule") < headings.indexOf("Manage"), state);
    }
    if (headings.includes("Settings")) assert.ok(headings.indexOf("Settings") < headings.indexOf("Manage"), state);
  }
  assert.deepEqual(problems, []);
});

test("practice states cover partial copies, missing kinds, settings, accounts and each confirmation", async () => {
  const cases = [
    ["partly-more-coming", /3 of the 27 messages are not copied yet\./],
    ["partly-some-lost", /3 of the 27 messages are not copied yet\./],
    ["didnt-come", /Not copied: messages\./],
    ["settings-choices", /Settings[\s\S]*Increase this to copy older messages\./],
    ["settings-question", /Awaiting your confirmation/],
    ["settings-left-out", /Not copied: sessions\. You can change this under “What to keep”\./],
    ["settings-left-out-question", /An app asked to keep everything except sessions\. Nothing changes until you confirm\./],
    ["other-accounts", /Also connected: Northwind \(work\)/],
    ["device-healthy", /It runs on Work computer, last heard from/],
  ] as const;
  for (const [state, pattern] of cases) assert.match((await renderDemo(state)).window.document.body.textContent ?? "", pattern, state);
  for (const state of ["dialog-reset", "dialog-disconnect", "dialog-delete", "dialog-delete-running"]) assert.ok((await renderDemo(state)).window.document.querySelector('[role="alertdialog"]'), state);
});

test("the technical practice route has its heading, explanation and way back", async () => {
  const { default: TechnicalPage } = await import("../../data-sources/[connector]/technical/page.tsx");
  const html = await TechnicalPage({ params: Promise.resolve({ connector: "cin_demo_claude_code_workstation" }), searchParams: Promise.resolve({ demo: "technical" }) });
  const document = new JSDOM(renderToStaticMarkup(html)).window.document;
  assert.equal(document.querySelector("h1")?.textContent, "Technical details for Claude Code workstation");
  assert.match(document.body.textContent ?? "", /Where nothing has been measured, this page says “not measured”\. It never guesses\./);
  assert.ok(document.querySelector('nav a[href="/data-sources/cin_demo_claude_code_workstation"]'));
  assert.doesNotMatch(document.body.textContent ?? "", /Back to/);
});

test("the main device steps keep exactly the technical page’s resolved commands", async () => {
  const { SourceTechnicalDetails } = await import("./source-page.tsx");
  const { ConnectionDeviceRecoverySteps } = await import("./connection-diagnostics.tsx");
  const { bannedCopyProblems } = await import("../add/banned-copy.ts");
  const model = buildRecoveryDemoModel(16, true);
  const technical = new JSDOM(renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US", model, now: NOW.toISOString() }))).window.document;
  const main = new JSDOM(renderToStaticMarkup(createElement(ConnectionDeviceRecoverySteps, {
    connectionHealth: model.connectionHealth, connectionId: model.connectorInstanceId ?? model.connectionId,
    connectorId: model.connectorId, localDeviceProgress: model.overview.localDeviceProgress ?? null,
    providerOrigin: model.providerOrigin, renderedVerdict: model.connectionRenderedVerdict, sourceInstances: model.sourceInstances,
  }))).window.document;
  const selector = '[data-testid="diagnostics-outbox-remediation-command"]';
  const commands = (document: Document) => [...document.querySelectorAll(selector)].map((node) => node.textContent);
  assert.ok(commands(main).length > 0);
  assert.deepEqual(commands(main), commands(technical));
  for (const command of main.querySelectorAll(selector)) command.remove();
  assert.deepEqual(bannedCopyProblems(main.body.innerHTML), []);
  assert.equal(main.querySelector("details"), null);
});

test("queued upload progress never claims that pending work is currently being sent", async () => {
  const { ConnectionRecoverySummary } = await import("./connection-diagnostics.tsx");
  const model = buildRecoveryDemoModel(16, true);
  const health = model.connectionHealth;
  const progress = model.overview.localDeviceProgress;
  if (!health || !progress) throw new Error("recovery demo is missing local-device evidence");

  const pendingProgress = (heartbeatAt: string | null, ingestAt: string | null, heartbeatStatus: string | null) => ({
    ...progress,
    last_heartbeat_at: heartbeatAt,
    last_heartbeat_status: heartbeatStatus,
    last_ingest_at: ingestAt,
    outbox_counts: { dead_letter: 0, pending: 5, stale_leases: 0, total: 8 },
    records_pending: 5,
  });
  const render = (
    outbox: "active" | "unknown" | "stalled",
    localDeviceProgress: NonNullable<typeof progress>,
    renderedVerdict: typeof model.connectionRenderedVerdict = null,
  ) => {
    const connectionHealth = {
      ...health,
      axes: { ...health.axes, outbox },
      detail_gap_backlog: null,
    };
    return new JSDOM(renderToStaticMarkup(createElement(ConnectionRecoverySummary, { person: PERSON,
      connectionHealth,
      localDeviceProgress,
      now: NOW.toISOString(),
      renderedVerdict,
      sourceInstances: model.sourceInstances,
    }))).window.document;
  };

  const yesterday = new Date(NOW.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const cases = [
    render("active", pendingProgress(NOW.toISOString(), yesterday, "retrying")),
    render("unknown", pendingProgress(null, null, null)),
    render("stalled", pendingProgress(yesterday, yesterday, "healthy")),
  ];
  for (const document of cases) {
    const copy = document.body.textContent ?? "";
    assert.match(copy, /Saved uploads waiting to send/);
    assert.match(copy, /has uploads waiting to send/);
    assert.match(copy, /Waiting to send: 5 of 8 total uploads/);
    assert.doesNotMatch(copy, /is sending saved records in the background/);
    assert.doesNotMatch(copy, /do not need to do anything while this count goes down/);
  }

  const actionable = render("active", pendingProgress(NOW.toISOString(), yesterday, "retrying"), model.connectionRenderedVerdict);
  assert.equal(hasPrimaryOwnerLocalDeviceRemediation(model.connectionRenderedVerdict), true);
  assert.equal(actionable.querySelector('[data-testid="diagnostics-background-drain"]'), null);
});

test("a source whose import stopped at the per-run limit says more history is still to come", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const base = buildRecoveryDemoModel(24, true);
  const [device] = base.sourceInstances;
  assert.ok(device);
  const text = (heartbeatStatus: string, reasons: string[]) => {
    const model = {
      ...base,
      sourceInstances: [{
        ...device,
        last_heartbeat_status: heartbeatStatus,
        local_collector_gaps: { last_updated_at: NOW.toISOString(), pending_count: reasons.length, reasons },
      }],
    };
    const html = renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), updateDemo: null }));
    return visibleOutsideDetails(new JSDOM(html));
  };

  const continuing = text("retrying", ["policy_budget"]);
  assert.match(continuing, /More history is still to come/);
  assert.match(continuing, /Each run sends the next part/);
  // A collector that reports itself stopped may be one that does not continue.
  const stopped = text("blocked", ["policy_budget"]);
  assert.match(stopped, /More history is still to come/);
  assert.doesNotMatch(stopped, /Each run sends the next part/);
  assert.doesNotMatch(text("healthy", []), /More history/);
  assert.doesNotMatch(text("retrying", ["connector_child_failure"]), /More history/);
});

test("a source DataConnect syncs itself says its older history is still coming, and never promises a start the schedule will not make", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const base = buildRecoveryDemoModel(24, true);
  const schedule = { effective_mode: "automatic", interval_seconds: 86_400, next_due_at: new Date(NOW.getTime() + 20 * 3_600_000).toISOString() };
  const text = (state: "continuing" | "stopped" | null, enabled: boolean, admitted = true, followingSyncNow = false) => {
    const model = {
      ...base,
      schedule: { ...schedule, enabled } as never,
      source: { ...base.source, manual_start: { admitted } as never, ...(state ? { history_import: { state, ...(followingSyncNow ? { continuing_after_sync_now: true as const } : {}) } } : {}) },
      sourceInstances: [],
    };
    const html = renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), updateDemo: null }));
    return visibleOutsideDetails(new JSDOM(html));
  };

  const automatic = text("continuing", true);
  assert.match(automatic, /More history is still to come/);
  assert.match(automatic, /still importing your older history\. It copies one part at a time and starts the next part on its own\./);
  const manual = text("continuing", false);
  assert.match(manual, /Each sync copies the next part/);
  assert.doesNotMatch(manual, /on its own/);
  assert.match(text("continuing", false, true, true), /starts the next part on its own/);
  const stopped = text("stopped", true);
  // Both ways to stop are covered: the saved position stayed where it was, or it moved and nothing new was saved.
  assert.match(stopped, /There may be more history to copy, but the last syncs made too little progress\. DataConnect will try again at the next check\. The records copied so far are kept\./);
  assert.doesNotMatch(stopped, /still importing|got no further/);
  const off = text("stopped", false);
  assert.match(off, /made too little progress\. To try again, choose Sync now\. The records copied so far are kept\./, "a source that is off promises no next check, and names the step");
  assert.doesNotMatch(text("stopped", false, false), /choose Sync now/, "a step the server refuses is not named");
  assert.doesNotMatch(text(null, true), /More history/);
});

test("a recovery retry floor does not promise an automatic dispatch", async () => {
  const { ConnectionRecoverySummary } = await import("./connection-diagnostics.tsx");
  const model = buildRecoveryDemoModel(16, true);
  const health = model.connectionHealth;
  if (!health?.detail_gap_backlog) throw new Error("recovery demo is missing backlog evidence");
  const retryAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const connectionHealth = {
    ...health,
    next_attempt_at: null,
    detail_gap_backlog: { ...health.detail_gap_backlog, next_attempt_at: retryAt },
  };
  const document = new JSDOM(renderToStaticMarkup(createElement(ConnectionRecoverySummary, { person: PERSON,
    connectionHealth,
    localDeviceProgress: null,
    now: new Date().toISOString(),
    renderedVerdict: null,
    sourceInstances: model.sourceInstances,
  }))).window.document;
  const retryLine = document.querySelector('[data-testid="diagnostics-recovery-next-attempt"]')?.textContent ?? "";
  assert.match(retryLine, /Retry allowed/);
  assert.doesNotMatch(retryLine, /Tries again/);
});

test("an informational known gap is not described as an unexplained copy failure", async () => {
  const { SourceTechnicalDetails } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(16, true);
  const latestKnownGaps = [
    { reason: "out_of_scope", severity: "informational", stream: "messages" },
    { reason: "user_disabled", severity: "informational", stream: "messages" },
  ];
  const html = renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US",
    model: { ...model, latestKnownGaps },
    now: NOW.toISOString(),
  }));
  const document = new JSDOM(html).window.document;
  const lines = [...(document.querySelector('[data-testid="raw-source-errors"]')?.querySelectorAll("li") ?? [])]
    .map((line) => line.textContent ?? "");
  assert.match(lines[0] ?? "", /outside what you’ve chosen to collect/);
  assert.match(lines[0] ?? "", /Code: out_of_scope/);
  assert.match(lines[1] ?? "", /turned off in your collection settings/);
  assert.match(lines[1] ?? "", /Code: user_disabled/);
  assert.doesNotMatch(lines.join(" "), /Some records could not be copied/);
});

test("technical details explain when none of the recovery commands can be shown", async () => {
  const { SourceTechnicalDetails } = await import("./source-page.tsx");
  const model = { ...buildRecoveryDemoModel(16, true), sourceInstances: [] };
  const document = new JSDOM(
    renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US", model, now: NOW.toISOString() })),
  ).window.document;
  const panel = document.querySelector('[data-testid="diagnostics-outbox-remediation"]');
  assert.ok(panel);
  assert.equal(panel.querySelector('[data-testid="diagnostics-outbox-remediation-command"]'), null);
  assert.doesNotMatch(panel.textContent ?? "", /Run the commands? below/);
  assert.match(panel.textContent ?? "", /The commands for this source aren’t available on this page\./);
});


test("a kind with no count is never 'Not counted yet' and never called empty: it is left out", async () => {
  const document = (await renderDemo("uncounted-kind")).window.document;
  assert.equal(document.querySelector('a[href$="stream=sessions"]'), null);
  const text = document.body.textContent ?? "";
  assert.doesNotMatch(text, /Not counted yet/);
  assert.doesNotMatch(text, /Nothing yet in .*Sessions/);
});

test("unknown counts are omitted while known zero remains a fact", async () => {
  const document = (await renderDemo("unknown-count")).window.document;
  assert.doesNotMatch(document.querySelector('a[href$="stream=messages"]')?.textContent ?? "", /999|count unavailable|not measured/);
  assert.equal(document.querySelector('a[href$="stream=sessions"]'), null);
  assert.match(document.querySelector('[data-testid="empty-kinds"]')?.textContent ?? "", /Nothing yet in .*Sessions/);
});

test("a device without server steps says what to look for and offers no empty panel", async () => {
  const document = (await renderDemo("status-8-owner-device")).window.document;
  const control = [...document.querySelectorAll("a, button")].find((node) => node.textContent?.trim() === "What to do");
  assert.equal(control, undefined);
  assert.match(document.querySelector('[data-testid="source-state-sentence"]')?.textContent ?? "", /Open DataConnect on/);
});

test("an overdue real schedule never prints a next check", async () => {
  const { ScheduleSummary } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(19);
  const html = renderToStaticMarkup(createElement(ScheduleSummary, { person: PERSON, displayName: model.displayName, schedule: model.schedule, scheduleError: null, sourceInstances: [], now: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) }));
  assert.doesNotMatch(html, /Next check/);
});

test("state-specific sections, counts and sentences do not contradict each other", async () => {
  for (const state of ["status-3", "status-1", "status-18"]) {
    const document = (await renderDemo(state)).window.document;
    const text = document.body.textContent ?? "";
    assert.doesNotMatch(text, /Copy everything again|Disconnect and keep the records|Pause syncing/, state);
    if (state === "status-3") assert.match(text, /Not checked while disconnected\./);
    else assert.ok(![...document.querySelectorAll("h2")].some((node) => node.textContent === "Schedule"));
  }
  for (const state of ["partly-more-coming", "partly-some-lost", "didnt-come", "dialog-delete-running"]) {
    const document = (await renderDemo(state)).window.document;
    assert.doesNotMatch(document.querySelector('[data-testid="source-state-sentence"]')?.textContent ?? "", /Up to date/);
  }
  const more = (await renderDemo("partly-more-coming")).window.document;
  assert.doesNotMatch(more.body.textContent ?? "", /Northwind could not send/);
  assert.match(more.querySelector("header")?.textContent ?? "", /60 records/);
  const empty = (await renderDemo("status-7")).window.document;
  assert.match(empty.querySelector("header")?.textContent ?? "", /0 records/);
  const unknown = (await renderDemo("unknown-count")).window.document;
  assert.doesNotMatch(unknown.querySelector("header")?.textContent ?? "", /records/);
  const install = (await renderDemo("status-4")).window.document.body.textContent ?? "";
  assert.equal(install.split("Claude Code needs a repair.").length, 2);
  assert.equal([...((await renderDemo("status-10")).window.document.querySelectorAll("a, button"))].filter((node) => /Resume/.test(node.textContent ?? "")).length, 1);
});

test("a source that never connected offers only retry and removal", async () => {
  const document = (await renderDemo("status-2")).window.document;
  const text = document.body.textContent ?? "";
  assert.match(text, /Claude Code was never connected\./);
  assert.match(text, /Set up again/);
  assert.match(text, /Takes Claude Code off your list\. There is nothing to erase\./);
  assert.doesNotMatch(text, /What is here|Schedule|Add another|Rename|Delete and erase|Copy everything again|Manage|Apps that can read this|Also connected/);
});

// What the remove section offers, for every state of a source with and without records.
for (const [state, offered] of [
  ["remove-active-none", "keep or erase"],
  ["remove-active-some", "keep or erase"],
  ["remove-paused-none", "keep or erase"],
  ["remove-paused-some", "keep or erase"],
  ["remove-revoked-none", "erase, with the name typed"],
  ["remove-revoked-some", "erase, with the name typed"],
  ["remove-draft-none", "delete, nothing to erase"],
  ["remove-draft-some", "keep or erase"],
  ["remove-never-none", "delete, nothing to erase"],
  ["remove-never-some", "erase, with the name typed"],
] as const) {
  test(`the page offers "${offered}" for ${state.slice(7).replace("-", " with ")} records`, async () => {
    const section = (await renderDemo(state)).window.document.querySelector("#danger-zone");
    assert.ok(section);
    const text = section.textContent ?? "";
    const says = /There is nothing to erase\./.test(text)
      ? "delete, nothing to erase"
      : /You choose whether to keep its saved records\./.test(text)
        ? "keep or erase"
        : "erase, with the name typed";
    assert.equal(says, offered, text);
  });
}

test("a source made from an upload says its file goes too", async () => {
  const text = (await renderDemo("remove-draft-uploaded")).window.document.querySelector("#danger-zone")?.textContent ?? "";
  assert.match(text, /deletes any file you uploaded for it\. No records are saved\./);
  assert.doesNotMatch(text, /nothing to erase/);
});

test("management questions show their sentence once with compact confirmation controls", async () => {
  for (const state of ["dialog-reset", "dialog-disconnect", "dialog-delete"]) {
    const document = (await renderDemo(state)).window.document;
    const panel = document.querySelector('[role="alertdialog"]');
    assert.ok(panel);
    assert.match(panel.className, /rr-g-stack/);
    // Where the panel offers a choice, each answer carries its own consequence and no sentence stands above them.
    const sentence = panel.querySelector('[id$="-sentence"], fieldset .rr-g-second')?.textContent;
    assert.ok(sentence);
    assert.equal((document.body.textContent ?? "").split(sentence).length, 2, state);
    const buttons = [...panel.querySelectorAll("button")];
    assert.equal(buttons.at(-1)?.textContent, "Cancel");
    assert.equal(buttons.at(-1)?.parentElement, buttons[0]?.parentElement);
    assert.match(buttons[0]?.parentElement?.className ?? "", /rr-g-buttons/);
    if (state === "dialog-delete") assert.equal(buttons[0]?.getAttribute("data-tone"), "danger");
    if (state === "dialog-disconnect") assert.equal(buttons[0]?.getAttribute("data-tone"), "outlined");
  }
});

test("settings show one explanation per choice, a narrow number, and only useful controls", async () => {
  const document = (await renderDemo("settings-choices")).window.document;
  const settings = document.querySelector("#configuration");
  assert.ok(settings);
  assert.equal((settings.textContent ?? "").split("Increase this to copy older messages.").length, 2);
  assert.match(settings.textContent ?? "", /Last changed/);
  assert.ok(![...settings.querySelectorAll("button")].some((node) => node.textContent === "Cancel"));
  // The Field shape draws a number narrow (grammar.css, --field-number-width).
  assert.ok(settings.querySelector('.rr-g-field input[type="number"]'));
  const pending = (await renderDemo("settings-question")).window.document.querySelector("#configuration");
  assert.match(pending?.textContent ?? "", /ChatGPT asked to change this/);
  assert.ok([...pending?.querySelectorAll("button") ?? []].some((node) => node.textContent === "Don’t change"));
});


test("the unmeasured-completeness practice state uses the shared plain sentence and sync button", async (t) => {
  // Day words ("yesterday") depend on the calendar day, so the clock stays inside one day.
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const document = (await renderDemo("unmeasured-completeness")).window.document;
  assert.match(document.querySelector('[data-testid="source-state-sentence"]')?.textContent ?? "", /^Synced 2 hours ago\.$/);
  const syncs = [...document.querySelectorAll("button")].filter((node) => node.textContent?.trim() === "Sync now");
  assert.equal(syncs.length, 1, "Sync now is offered once");
  // The sync status and the button that acts on it sit together at the top, before the sections and the Manage rows.
  const actions = document.querySelector('[data-testid="source-actions"]');
  assert.ok(actions && syncs[0] && actions.contains(syncs[0]), "Sync now sits with the sync status");
  const sentence = document.querySelector('[data-testid="source-state-sentence"]');
  assert.ok(sentence && sentence.compareDocumentPosition(actions) & 4, "the button follows the sentence");
  const manage = [...document.querySelectorAll("section")].find((node) => node.querySelector("h2")?.textContent === "Manage");
  assert.ok(manage && actions.compareDocumentPosition(manage) & 4, "the button comes before Manage");
  assert.equal(manage.textContent?.includes("Sync now"), false, "Manage does not repeat it");
});


test("real-data shapes never expose raw errors or actionless waiting states", async () => {
  const raw = await renderDemo("raw-error");
  assert.doesNotMatch(visibleOutsideDetails(raw), /offset=|refusing_to_advance|machine_failure/);
  assert.match(visibleOutsideDetails(raw), /Not copied: messages/);
  const waiting = await renderDemo("waiting-unknown");
  assert.match(visibleOutsideDetails(waiting), /The last sync stopped\. DataConnect couldn’t tell why/);
  assert.ok([...waiting.window.document.querySelectorAll("button")].some((node) => node.textContent === "Try again"));
  const code = await renderDemo("waiting-for-code");
  assert.match(visibleOutsideDetails(code), /Northwind is waiting for a security code\./);
  assert.ok([...code.window.document.querySelectorAll("a")].some((node) => node.textContent === "Enter the code" && node.getAttribute("href") === "/sync-history/run-code"));
  const archive = await renderDemo("archive-leftover");
  assert.doesNotMatch(visibleOutsideDetails(archive), /Sync now|Update sign-in details|Still checking/);
  const strong = await renderDemo("strong-state-pending");
  assert.doesNotMatch(strong.window.document.querySelector('[data-testid="source-state-sentence"]')?.textContent ?? "", /Still checking/);
});

test("pending settings summarize codes and hide machine changes", async () => {
  const machine = await renderDemo("settings-machine-change");
  assert.doesNotMatch(visibleOutsideDetails(machine), /Awaiting your confirmation|migration:|C000/);
  const explicit = await renderDemo("settings-migration-choice");
  assert.doesNotMatch(visibleOutsideDetails(explicit), /DataConnect asked to change this|Awaiting your confirmation/);
  assert.doesNotMatch(visibleOutsideDetails(explicit), /C000|migration:/);
  const app = await renderDemo("settings-long-list");
  assert.match(visibleOutsideDetails(app), /250 channels/);
  assert.doesNotMatch(visibleOutsideDetails(app), /C000|migration:/);
  assert.match(visibleOutsideDetails(app), /Sample app asked to change this/);
});


test("empty kinds collapse and missing measurement never claims permanent loss", async () => {
  const document = (await renderDemo("records-zero-one")).window.document;
  assert.match(document.body.textContent ?? "", /1 record/);
  assert.doesNotMatch(document.body.textContent ?? "", /1 records|0 records/);
  assert.match(document.querySelector('[data-testid="empty-kinds"]')?.textContent ?? "", /Nothing yet in .*Sessions/);
  assert.equal(document.querySelector('a[href$="stream=sessions"]'), null);
  assert.doesNotMatch(visibleOutsideDetails(await renderDemo("measurement-shortfall")), /Some could not be copied|Some of it didn’t come/);
  assert.doesNotMatch(visibleOutsideDetails(await renderDemo("partly-some-lost")), /Some are not copied/, "a row says what is held; the gap is on the main line once");
});

test("the title is the source’s name; the account is named under it only when two connections of the source exist", async () => {
  const one = (await renderDemo("long-account-name")).window.document;
  assert.equal(one.querySelector("h1")?.textContent, "Northwind", "the title is the source’s own name, not the connection’s label");
  assert.equal(one.querySelector(".rr-g-page__source-account"), null, "one connection: nothing under the title");
  assert.doesNotMatch(one.querySelector("header")?.textContent ?? "", /deliberately long account/);
  const two = (await renderDemo("two-accounts")).window.document;
  assert.equal(two.querySelector("h1")?.textContent, "Northwind");
  assert.equal(two.querySelector(".rr-g-page__source-account")?.textContent, "Work", "two connections: the account is the line under the title");
  const count = two.querySelector(".rr-g-page__count");
  assert.ok(count, "the count has a line of its own");
  assert.equal(two.querySelector("h1")?.contains(count), false, "the count is not squeezed beside the title");
  assert.match(count?.textContent ?? "", /records?$/);
});

test("short service names stay in sentences and other accounts exclude this source", async () => {
  const document = (await renderDemo("long-account-name")).window.document;
  const schedule = [...document.querySelectorAll("section")].find((node) => node.querySelector("h2")?.textContent === "Schedule");
  assert.doesNotMatch(schedule?.textContent ?? "", /deliberately/);
  const others = (await renderDemo("own-account")).window.document;
  assert.equal(others.querySelectorAll('a[href="/data-sources/cin_demo_claude_code_workstation"]').length, 0);
});


test("timing and controls follow disconnected, paused and running states", async () => {
  const signedIn = (await renderDemo("status-8")).window.document;
  assert.doesNotMatch(signedIn.body.textContent ?? "", /Last updated/);
  const disconnected = (await renderDemo("status-3")).window.document;
  const schedule = [...disconnected.querySelectorAll("section")].find((node) => node.querySelector("h2")?.textContent === "Schedule");
  assert.doesNotMatch(schedule?.textContent ?? "", /Change/);
  // One way back, the header's "Sync again". The Manage list does not offer a second one.
  assert.equal([...disconnected.querySelectorAll("button, a")].filter((node) => node.textContent === "Sync again").length, 1);
  assert.doesNotMatch(disconnected.body.textContent ?? "", /Set up again|Reactivate/);
  assert.match(visibleOutsideDetails(await renderDemo("status-10")), /Not checked while paused/);
  const running = visibleOutsideDetails(await renderDemo("status-11"));
  assert.equal(running.match(/Syncing now/gu)?.length, 1);
  assert.doesNotMatch(running, /Syncing…/);
});


test("a disconnected source whose older run is still active keeps one Sync again control", async () => {
  const base = buildRecoveryDemoModel(3, true);
  const model = { ...base, overview: { ...base.overview, isRunning: true } } as typeof base;
  const page = await renderModelPage(model);
  const controls = [...page.document.querySelectorAll("button, a")].filter((node) => node.textContent === "Sync again");
  assert.equal(controls.length, 1, "a run that lingers on a removed source does not take away its way back");
});

test("raw gap evidence stays intact under Raw report on the technical page", async () => {
  const { default: TechnicalPage } = await import("../../data-sources/[connector]/technical/page.tsx");
  const page = await TechnicalPage({ params: Promise.resolve({ connector: "cin_demo_claude_code_workstation" }), searchParams: Promise.resolve({ demo: "raw-error" }) });
  const document = new JSDOM(renderToStaticMarkup(page)).window.document;
  const evidence = document.querySelector('[data-testid="raw-source-errors"]');
  assert.equal(evidence?.querySelector("summary")?.textContent, "Raw report");
  assert.match(evidence?.textContent ?? "", /offset=480/);
  assert.match(evidence?.textContent ?? "", /machine_failure_/);
});

test("a computer’s report remains collapsed and preserves the bounded original message", async () => {
  const { SourceTechnicalDetails } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(16, true);
  const [device] = model.sourceInstances;
  assert.ok(device);
  const message = `Machine report: ${"x".repeat(180)}`;
  const sourceInstances = [{ ...device, last_error: { code: "fixture_error", message } }];
  const html = renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US", model: { ...model, sourceInstances }, now: NOW.toISOString() }));
  const document = new JSDOM(html).window.document;
  const reading = document.querySelector('[data-testid="diagnostics-source-error"]');
  assert.match(reading?.textContent ?? "", /Code: fixture_error/);
  assert.doesNotMatch(reading?.textContent ?? "", /Machine report:/);
  const report = reading?.nextElementSibling;
  assert.equal(report?.tagName, "DETAILS");
  assert.equal(report?.hasAttribute("open"), false);
  assert.equal(report?.querySelector("summary")?.textContent, "Raw report");
  assert.equal(report?.querySelector("p")?.textContent, `${message.slice(0, 159)}…`);
});

test("a dead-letter heartbeat report renders its bounded production error classes", async () => {
  const { SourceTechnicalDetails } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(16, true);
  const [device] = model.sourceInstances;
  assert.ok(device);
  const sourceInstances = [{
    ...device,
    last_error: {
      kind: "dead_letter_backlog",
      top_dead_letter_classes: [{ count: 3, error_class: "local device request failed: 400 invalid_request" }],
    },
  }];
  const html = renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US",
    model: { ...model, sourceInstances },
    now: NOW.toISOString(),
  }));
  const document = new JSDOM(html).window.document;
  const reading = document.querySelector('[data-testid="diagnostics-source-error"]');
  assert.match(reading?.textContent ?? "", /Code: dead_letter_backlog/);
  const report = reading?.nextElementSibling as HTMLDetailsElement | null;
  assert.equal(report?.querySelector("summary")?.textContent, "Raw report");
  assert.equal(report?.hasAttribute("open"), false);
  assert.match(report?.querySelector('[data-testid="diagnostics-source-error-kind"]')?.textContent ?? "", /dead_letter_backlog/);
  const classes = report?.querySelector('[data-testid="diagnostics-source-dead-letter-classes"]')?.textContent ?? "";
  assert.match(classes, /local device request failed: 400 invalid_request/);
  assert.match(classes, /3/);
});

test("a structured computer error without a recognized message says details are unavailable", async () => {
  const { SourceTechnicalDetails } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(16, true);
  const [device] = model.sourceInstances;
  assert.ok(device);
  const sourceInstances = [{ ...device, last_error: { diagnostic_payload: { private_text: "not for display" } } }];
  const html = renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US", model: { ...model, sourceInstances }, now: NOW.toISOString() }));
  const document = new JSDOM(html).window.document;
  assert.match(document.querySelector('[data-testid="diagnostics-source-error"]')?.textContent ?? "", /This computer reported an error/);
  assert.match(document.body.textContent ?? "", /The detailed report is not available on this page\./);
  assert.doesNotMatch(document.body.textContent ?? "", /not for display/);
});

test("a local gap reason inherited from Object.prototype uses the shared unknown wording", async () => {
  const { SourceTechnicalDetails } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(16, true);
  const [device] = model.sourceInstances;
  assert.ok(device);
  const sourceInstances = [{
    ...device,
    local_collector_gaps: { last_updated_at: NOW.toISOString(), pending_count: 1, reasons: ["toString"] },
  }];
  const html = renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US", model: { ...model, sourceInstances }, now: NOW.toISOString() }));
  const document = new JSDOM(html).window.document;
  const line = document.querySelector('[data-testid="diagnostics-local-gaps"]')?.textContent ?? "";
  assert.match(line, /Some records could not be copied, and DataConnect doesn’t know why\./);
  assert.match(line, /Code: toString/);
  assert.doesNotMatch(line, /function toString|native code/);
});

test("retained backoff and known gaps do not promise another sync for manual or paused schedules", async () => {
  const { SourceTechnicalDetails } = await import("./source-page.tsx");
  const original = buildRecoveryDemoModel(12, true);
  assert.ok(original.schedule?.scheduler_backoff);
  for (const mode of ["manual", "paused"] as const) {
    const schedule = { ...original.schedule, effective_mode: mode, enabled: false, next_due_at: null };
    const html = renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US",
      model: { ...original, schedule, latestKnownGaps: [{ reason: "rate_limited", stream: "messages" }] },
      now: NOW.toISOString(),
    }));
    const document = new JSDOM(html).window.document;
    const savedGap = document.querySelector('[data-testid="raw-source-errors"] li')?.textContent ?? "";
    assert.match(savedGap, /asked DataConnect to slow down/u);
    assert.match(savedGap, /Code: rate_limited/u);
    assert.doesNotMatch(savedGap, /try again on its own/i);
    const streamGap = document.querySelector('[data-testid="stream-gap-reason"]')?.textContent ?? "";
    assert.match(streamGap, /asked DataConnect to slow down/u);
    assert.doesNotMatch(streamGap, /try again on its own/i);
    const line = document.querySelector('[data-testid="auto-pause-reason"]')?.textContent ?? "";
    assert.match(line, /The last sync did not finish\./);
    assert.match(line, /Open More detail under Diagnostics to see the schedule\./);
    assert.doesNotMatch(line, /try again on its own/i);
    assert.equal(document.querySelector('[data-testid="auto-paused-banner"]'), null);
    assert.match(document.body.textContent ?? "", mode === "manual" ? /Mode: manual/i : /Mode: paused/i);
  }
});

test("positive kinds never carry the whole-kind failure sentence", async () => {
  for (const state of ["atlas", "partly-some-lost"]) {
    const dom = await renderDemo(state);
    const row = dom.window.document.querySelector('a[href$="stream=messages"]');
    assert.doesNotMatch(row?.textContent ?? "", /Didn’t come at the last sync/);
    assert.doesNotMatch(row?.textContent ?? "", /Some are not copied/);
  }
});

 test("archives carry no sync timeline", async () => { assert.doesNotMatch(visibleOutsideDetails(await renderDemo("archive-leftover")), /Last updated|Sync history/); });

test("polished controls give disconnected setup one filled action and device navigation one home", async () => {
  const disconnected = (await renderDemo("status-3")).window.document;
  assert.match([...disconnected.querySelectorAll("[data-testid=source-actions] button")].find((node) => node.textContent === "Sync again")?.className ?? "", /^pdpp-btn$/);
  const device = (await renderDemo("status-10-local-device")).window.document;
  assert.equal([...device.querySelectorAll("a")].filter((node) => node.textContent === "View this device").length, 1);
  assert.equal((visibleOutsideDetails(await renderDemo("status-19")).match(/Rename/g) ?? []).length, 1);
});

test("real-shaped count and device practice states preserve positive holdings and suppress empty repairs", async () => {
  const { buildSourcePracticeModel } = await import("./source-page-practice.ts");
  const held = buildSourcePracticeModel("summary-zero-held");
  assert.ok(held);
  assert.equal(held.source.total_records, 0);
  assert.equal(held.source.stream_records?.[0]?.retained_record_count, 41);
  const text = visibleOutsideDetails(await renderDemo("summary-zero-held"));
  assert.match(text, /44 records/);
  assert.doesNotMatch(text, /Nothing in|\b0 records/);
  assert.doesNotMatch(text, /can’t yet tell whether it got everything/);
  const zero = (await renderDemo("device-zero-pending")).window.document;
  assert.doesNotMatch(zero.querySelector('[data-testid="source-state-sentence"]')?.textContent ?? "", NO_SEND_FAILURE);
  assert.ok(![...zero.querySelectorAll("button")].some((node) => node.textContent === "What to do"));
});

test("a source that syncs only when pressed never offers Pause syncing",async()=>{
  const document=(await renderDemo("manual-only")).window.document;
  assert.ok(![...document.querySelectorAll("button")].some(node=>node.textContent === "Pause syncing"));
});

for(const state of AGREEMENT_STATES) {
  test(`the actual source page keeps the agreement answer and main action: ${state}`,async(t)=>{
    t.mock.timers.enable({apis:["Date"],now:NOW});
    const model=agreementPractice(state);assert.ok(model);
    const status=sourceStatusWords(model.source,{now:NOW});
    const sentence=sourceStateSentence(model.source,{now:NOW,name:"Northwind"});
    const dom=await renderDemo(`agreement-${state}`);
    const element=dom.window.document.querySelector('[data-testid="source-state-sentence"]');assert.ok(element);
    assert.equal(element.getAttribute("data-source-words"),status.words);
    assert.equal(element.getAttribute("data-source-action"),status.action?.label ?? "");
    assert.ok(element.textContent?.startsWith(sentence.text));
    const primaryLabels=new Set(["Try again","Sync again","Sign in again","Repair","Resume schedule","What to do","View this device"]);
    if(status.action?.label === "Sync now") {primaryLabels.add("Sync now");}
    const actual=[...dom.window.document.querySelectorAll("[data-testid=source-actions] a, [data-testid=source-actions] button")].map(node=>node.textContent?.trim() ?? "").filter(label=>primaryLabels.has(label));
    assert.deepEqual(actual,status.action ? [status.action.label] : []);
    dom.window.close();
  });
}

test("a connector that must be installed again gives no schedule promise", async () => {
  const { ScheduleSummary } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(19);
  const html = renderToStaticMarkup(createElement(ScheduleSummary, { person: PERSON, displayName: "Steam", connectorImplementation: { connector_id: "steam", state: "not_installed" }, schedule: model.schedule, scheduleError: null, sourceInstances: [], now: new Date("2027-01-01") }));
  assert.match(html, /Not checked until Steam is repaired\./);
  assert.doesNotMatch(html, /checks Steam|Next check/);
});

test("the source page waits for automatic restore", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(19);
  const source = {
    ...model.source,
    connector_implementation: { connector_id: model.connectorId, state: "restoring" as const },
  };
  const html = renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US",
    model: { ...model, source, connectorNotInstalled: true },
    now: NOW.toISOString(),
    updateDemo: null,
  }));
  const document = new JSDOM(html).window.document;
  assert.match(document.querySelector('[data-testid="source-state-sentence"]')?.textContent ?? "", /Restoring the .+ connection…/);
  assert.match(document.querySelector('[data-testid="source-schedule-summary"]')?.textContent ?? "", /while DataConnect restores this connection/);
  assert.doesNotMatch(document.body.textContent ?? "", /needs a repair|Repair|Sync now|Next check/);
});

test("Schedule copy explains why the connector cannot be installed", async () => {
  const { ScheduleSummary } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(19);
  const props = { displayName: "Steam", schedule: model.schedule, scheduleError: null, sourceInstances: [], now: new Date("2027-01-01") };
  const unpublished = renderToStaticMarkup(createElement(ScheduleSummary, { person: PERSON, ...props, connectorImplementation: { connector_id: "steam", state: "not_published" } }));
  assert.match(unpublished, /Steam can’t sync in this version of DataConnect yet/);
  const unavailable = renderToStaticMarkup(createElement(ScheduleSummary, { person: PERSON, ...props, connectorImplementation: { connector_id: "steam", state: "catalog_unavailable" } }));
  assert.match(unavailable, /DataConnect can’t check the connector catalog/);
  assert.doesNotMatch(unpublished + unavailable, /needs a repair|Next check/);
});

test("Pause syncing is the button only, not also a heading above it", async () => {
  let seen = 0;
  for (const state of ["row-11-syncing", "atlas", "unknown-count", "status-8-owner-device", "status-10-local-device", "device-no-steps"]) {
    const document = (await renderDemo(state)).window.document;
    if (!document.querySelector('[data-testid="detail-action-pause-connection"]')) continue;
    seen += 1;
    assert.ok(![...document.querySelectorAll("p, h2, h3")].some((node) => node.textContent === "Pause syncing"), state);
  }
  assert.ok(seen > 0, "no sampled state shows the pause control");
});

// Round 7 (F25): a section with nothing under it must not draw its heading.
test("a Schedule section with nothing to say draws no heading and no Change link", async () => {
  const { ScheduleSummary } = await import("./source-page.tsx");
  const unread = renderToStaticMarkup(createElement(ScheduleSummary, { person: PERSON, displayName: "Venmo", schedule: null, scheduleError: "The schedule could not be read.", sourceInstances: [], now: new Date("2027-01-01") }));
  assert.doesNotMatch(unread, /Schedule/);
  assert.doesNotMatch(unread, /Change/);
  const none = renderToStaticMarkup(createElement(ScheduleSummary, { person: PERSON, displayName: "Venmo", schedule: null, scheduleError: null, sourceInstances: [], now: new Date("2027-01-01") }));
  assert.match(none, /DataConnect checks Venmo only when you ask\./);
});

test("a schedule that has not produced a sync for days does not read as if all is well", async () => {
  const { ScheduleSummary } = await import("./source-page.tsx");
  const schedule = { effective_mode: "automatic", enabled: true, interval_seconds: 3600, last_successful_at: "2026-11-14T12:00:00.000Z", next_due_at: "2026-11-14T13:00:00.000Z" } as never;
  const html = renderToStaticMarkup(createElement(ScheduleSummary, { person: PERSON, displayName: "Steam", schedule, scheduleError: null, sourceInstances: [], now: NOW }));
  assert.match(html, /It should check about every hour, but the last successful sync was Nov\u00a014\./);
  assert.doesNotMatch(html, /DataConnect checks Steam about every hour/);
});

// Sweep 1210 row 17: the page said "Last synced … It should sync about every hour." under the title and "It should check about
// every hour, but the last successful sync was …" in the Schedule row. Said once, as the second.
test("a source far behind its schedule says so once on its page", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const model = buildRecoveryDemoModel(17, true);
  const last = new Date(NOW.getTime() - 2 * 86_400_000).toISOString();
  const schedule = { ...(model.source.schedule ?? {}), object: "schedule", enabled: true, effective_mode: "automatic", interval_seconds: 3600, active_run_id: null, next_due_at: null, ineligibility_reason: null, last_successful_at: last } as never;
  const behind = { ...model, schedule, source: { ...model.source, schedule, last_device_sync_at: last } } as typeof model;
  const page = await renderModelPage(behind);
  const sentence = page.document.querySelector('[data-testid="source-state-sentence"]')?.textContent ?? "";
  assert.match(sentence, /^It should check about every hour, but the last successful sync was /);
  assert.equal(page.text.split("the last successful sync was").length - 1, 1, "the overdue sentence is on the page once");
  assert.doesNotMatch(page.text, /It should sync about every hour|Last synced/);
  assert.ok(page.document.querySelector('a[href="/schedules"]'), "the Schedule row is still there");
});

test("every required recovery action on the source page is filled; optional ones are not", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const wrong: string[] = [];
  for (let row = 1; row <= 25; row++) {
    const model = buildRecoveryDemoModel(row as SourceStatusRow);
    const status = sourceStatusWords(model.source, { now: NOW });
    // A disconnected source has one way forward; its Set up again is filled by the round-7 rule.
    if (!status.action || row === 3) continue;
    const document = (await renderDemo(`status-${row}`)).window.document;
    const control = [...document.querySelectorAll("[data-testid=source-actions] a, [data-testid=source-actions] button")].find((node) => node.textContent?.trim() === status.action?.label);
    if (!control) { wrong.push(`row ${row} ${status.action.label} not in header`); continue; }
    // The grammar's Button: filled is the plain .pdpp-btn (a link drawn by buttonClass) or data-tone="filled".
    const filled = control.getAttribute("data-tone") === "filled" || /^pdpp-btn$/.test(control.className);
    if (filled !== status.action.filled) wrong.push(`row ${row} ${status.action.label} filled=${filled} expected=${status.action.filled}`);
  }
  assert.deepEqual(wrong, []);
});

test("the header action takes its style from the shared required-action fact, not a fixed one", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./source-page.tsx", import.meta.url), "utf8");
  for (const kind of ["repair_sign_in", "repair_credential", "resume"]) {
    const branch = source.slice(source.indexOf(`statusAction?.kind === "${kind}"`)).split("\n").slice(0, 3).join("\n");
    assert.match(branch, /statusAction\.filled/, kind);
    assert.doesNotMatch(branch, /variant: "ghost"|variant="ghost"/, kind);
  }
});

test("the reason comes before its action on the source page", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  let checked = 0;
  for (const row of [4, 8, 16]) {
    const document = (await renderDemo(`status-${row}`)).window.document;
    const status = sourceStatusWords(buildRecoveryDemoModel(row as SourceStatusRow).source, { now: NOW });
    const sentence = document.querySelector('[data-testid="source-state-sentence"]');
    const control = [...document.querySelectorAll("a, button")].find((node) => node.textContent?.trim() === status.action?.label);
    if (!sentence || !control) continue;
    checked++;
    assert.ok(sentence.compareDocumentPosition(control) & 4, `row ${row}: the button follows the sentence`);
  }
  assert.ok(checked > 0);
});

test("while a sync runs, Sync history lists it first and the page offers Stop", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const document = (await renderDemo("status-11")).window.document;
  const section = [...document.querySelectorAll("section")].find((node) => node.querySelector("h2")?.textContent === "Sync history");
  assert.ok(section, "Sync history is listed");
  assert.match(section.querySelector(".rr-g-row")?.textContent ?? "", /In progress/);
  assert.ok([...document.querySelectorAll("button")].some((node) => node.textContent?.trim() === "Stop"), "Stop is offered");
});

test("a sync that waits for the person reads Needs you, never In progress", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const running = buildRecoveryDemoModel(11);
  const waiting = { ...running, recentRuns: running.recentRuns.map((run) => ({ ...run, needs_input: true })) };
  const page = await renderModelPage(waiting);
  const section = [...page.document.querySelectorAll("section")].find((node) => node.querySelector("h2")?.textContent === "Sync history");
  assert.ok(section, "Sync history is listed");
  assert.match(section.querySelector(".rr-g-row")?.textContent ?? "", /Needs you/);
  assert.doesNotMatch(section.textContent ?? "", /In progress/);
  const moving = await renderModelPage({ ...running, recentRuns: running.recentRuns.map((run) => ({ ...run, needs_input: false })) });
  assert.match(moving.text, /In progress/, "a sync that is moving is still In progress");
});

// Round 8 B4: the Schedule section takes the fact "the connector is not installed", not the install button's display flag.
test("the Schedule section is given the real not-installed fact", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./source-page.tsx", import.meta.url), "utf8");
  assert.match(source, /<ScheduleSummary [^>]*connectorImplementation=\{source\.connector_implementation\}/);
  assert.doesNotMatch(source, /<ScheduleSummary [^>]*connectorImplementation=\{installPromptShown\}/);
});

// Round 10 (R2): the sentence and the status words take one options object, so scheduleConfirmed reaches both.
test("the source page gives the status words and the state sentence the same options", async () => {
  const source = (await import("node:fs")).readFileSync(new URL("./source-page.tsx", import.meta.url), "utf8");
  assert.match(source, /sourceStatusWords\(answerSource, statusOptions\)/);
  assert.match(source, /sourceStateSentence\(answerSource, \{ \.\.\.statusOptions, name: serviceName \}\)/);
});

test("newest records distinguish an unavailable feed from a confirmed empty feed", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  for (const failed of [true, false]) {
    const base = buildRecoveryDemoModel(19);
    const model = { ...base, source: { ...base.source, total_records: 0, total_records_state: "known_zero" as const, stream_records: base.streams.map((stream) => ({ stream: stream.name, record_count: 0, count_state: "known_zero" as const, last_updated: null })) }, newestRecords: [], newestRecordsFailed: failed };
    const doc = new JSDOM(renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), updateDemo: null }))).window.document;
    assert.match(doc.body.textContent ?? "", /Newest records/);
    if (failed) {
      assert.match(doc.querySelector('[role="alert"]')?.textContent ?? "", /newest records[\s\S]*Try again/);
    } else {
      assert.match(doc.body.textContent ?? "", /No records yet/);
      assert.doesNotMatch(doc.body.textContent ?? "", /Could not load the newest records/);
    }
  }
});

// A source whose records are only profile-style facts: the manifest still declares event-time
// kinds, so the event-time filter matches nothing — but the source HAS records, so Newest
// records shows them (newest first, in the order the read returned) instead of saying
// "No records yet." Only a source with zero records is empty.
// Sweep 12-14 row 40: on a data source's own page, "Newest records" rows do not repeat the source.
test("newest records rows do not repeat the source on its own page", async () => {
  const source = (await import("node:fs")).readFileSync(new URL("./source-page.tsx", import.meta.url), "utf8");
  assert.match(source, /groupDateFallbackRuns\(records, undefined, language, \(\) => null\)/);
  assert.equal(source.match(/<RecordRow /g)?.length, 1, "single rows and run members are the same row");
  assert.match(source, /<RecordRow [^>]*hideMark hideSource sourceList/);
});

test("newest records keeps a source’s undated records when the timed kinds hold none", async () => {
  const { selectNewestRecords } = await import("./newest-records.ts");
  const declarations = [
    { name: "messages", schema: { properties: { sent: { format: "date-time", x_pdpp_role: "event-time" } } } },
    { name: "contacts", schema: { properties: { name: { format: "string" } } } },
  ];
  const records = [
    { stream: "contacts", recordId: "newest" },
    { stream: "contacts", recordId: "older" },
  ];
  assert.deepEqual(selectNewestRecords(records, declarations, 12), records);
  // A truly empty source still settles to empty, so it is the one that says "No records yet.".
  assert.deepEqual(selectNewestRecords([], declarations, 12), []);
});

test("the link to browse records is offered only when the source has records", async () => {
  const browse = async (demo: string) => (await renderDemo(demo)).window.document.querySelectorAll('a[href^="/explore?connection="]:not([href*="stream="])').length;
  assert.equal(await browse("status-22"), 0);
  assert.equal(await browse("status-20"), 1);
});

// Both target pages take the source from the address and show it as a filter the person can remove.
test("the links from a source to its records and its syncs keep the source, idle and while it syncs", async () => {
  for (const { model, syncs } of [
    { model: { ...buildRecoveryDemoModel(16), connectionId: "route/id", connectorInstanceId: "instance id" }, syncs: "/sync-history?connection_id=instance%20id" },
    { model: { ...buildRecoveryDemoModel(11), connectionId: "route/id", connectorInstanceId: null }, syncs: "/sync-history?connection_id=route%2Fid" },
  ]) {
    const { document } = await renderModelPage(model);
    const links = [...document.querySelectorAll("a")];
    assert.deepEqual(links.filter((link) => /^All syncs of /.test(link.textContent ?? "")).map((link) => link.getAttribute("href")), [syncs]);
    assert.deepEqual(links.filter((link) => /^Browse .+ records$/.test(link.textContent ?? "")).map((link) => link.getAttribute("href")), ["/explore?connection=route%2Fid"]);
    assert.equal(links.some((link) => ["/sync-history", "/explore"].includes(link.getAttribute("href") ?? "")), false);
  }
});

test("kept older kinds are disclosed only in the source’s technical details", async () => {
  const { ConnectorPageView, SourceTechnicalDetails } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(16, true);
  model.source.older_record_kinds = [{ stream: "previous_messages", record_count: 2 }];
  const technical = renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US", model, now: NOW.toISOString() }));
  assert.match(technical, /2 older records of types this source no longer provides are kept and are not shown\./);
  assert.match(technical, /previous_messages/);
  assert.doesNotMatch(technical, /<[^>]*class="[^"]*rr-g-row__name[^"]*"[^>]*>previous_messages<\//);
  const main = renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), updateDemo: null }));
  assert.doesNotMatch(main, /previous_messages|older records of kinds/);
});

test("the source’s page says which deleted records an update may bring back", async () => {
  const model = buildRecoveryDemoModel(16, true);
  assert.doesNotMatch((await sourcePage(model)).window.document.body.textContent ?? "", /names its records/);
  const said = "An update changed how this source names its records. The records imported before it keep their old names, so importing the same data again adds a second copy.";
  for (const [count, words] of [[0, said], [1, `${said} 1 record you deleted may come back.`], [3, `${said} 3 records you deleted may come back.`]] as const) {
    model.source.records_renamed = { deleted_record_count: count };
    const page = await sourcePage(model);
    const paragraph = [...page.window.document.querySelectorAll("p")].find((node) => node.textContent?.includes("names its records"));
    assert.equal(paragraph?.textContent, words);
  }
});

test("the source’s page asks before many records are removed, and only mentions a few that wait", async () => {
  const model = buildRecoveryDemoModel(16, true);
  const shown = async () => {
    const { document } = (await sourcePage(model)).window;
    return { held: document.querySelector('[data-testid="held-deletions"]'), waiting: document.querySelector('[data-testid="waiting-deletions"]') };
  };
  assert.deepEqual(await shown(), { held: null, waiting: null });

  model.source.requested_deletions = { decided_at: null, held: [], waiting: 2 };
  const few = await shown();
  assert.equal(few.held, null);
  assert.match(few.waiting?.textContent ?? "", /^2 records are no longer on .+\. The next complete sync decides whether they are removed here\.$/u);

  model.source.requested_deletions = {
    decided_at: "2026-07-16T12:00:00.000Z",
    decision_id: "question-1",
    held: [{ count: 1, peak: 100, stored: 50, stream: "messages" }, { count: 9, peak: 9, stored: 9, stream: "unknown_stream" }],
    waiting: 0,
  };
  const { held } = await shown();
  const lines = [...held?.querySelectorAll("p") ?? []].map((line) => line.textContent ?? "");
  assert.match(lines[0] ?? "", /totals.*today.*29.*UTC.*more than five.*fewer than half.*temporary increase/iu);
  assert.match(lines[1] ?? "", /100 .*Removing 1 now would leave 49\./u);
  assert.match(lines[2] ?? "", /9 records.*Removing 9 now would leave 0\./u);
  assert.match(lines[3] ?? "", /Keep them.*copies here/u);
  assert.match(lines[4] ?? "", /Remove them.*starts a new count/u);
  assert.deepEqual([...held?.querySelectorAll("button") ?? []].map((button) => [button.textContent, button.value]), [["Keep them", "keep"], ["Remove them", "remove"]]);
  assert.equal(held?.querySelector<HTMLInputElement>('input[name="decision_id"]')?.value, "question-1");
  assert.equal(held?.querySelector('input[name="shown_until"]'), null);
  model.source.requested_deletions = { ...model.source.requested_deletions, held: [{ count: 1, peak: null, stored: 5, stream: "messages" }] };
  assert.match((await shown()).held?.textContent ?? "", /earlier total is unavailable.*You have 5 records.*Removing 1 now would leave 4/u);
  model.source.requested_deletions = { ...model.source.requested_deletions, decision_id: null };
  const older = await shown();
  assert.equal(older.held?.querySelector("form"), null);
  assert.match(older.held?.textContent ?? "", /Update the server/u);
});

test("the source's page says when changed records were not saved, with a link only when an update is ready", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(16, true);
  model.source.last_run = {
    event_count: 1, failure_reason: null, finished_at: NOW.toISOString(), first_at: NOW.toISOString(),
    last_at: NOW.toISOString(), run_id: "run_demo_not_updated", started_at: NOW.toISOString(), status: "succeeded",
  };
  const render = (updateReady?: boolean) =>
    new JSDOM(renderToStaticMarkup(createElement(ConnectorPageView, {
      language: "en-US", model, now: NOW.toISOString(), updateDemo: null,
      updateReady, viewerCanUpdateConnectors: true,
    }))).window.document;
  const notice = (doc: Document) => [...doc.querySelectorAll("p")].find((node) => node.textContent?.includes("not saved"));

  delete model.source.last_run.records_not_updated;
  assert.equal(notice(render()), undefined, "missing value shows nothing");

  model.source.last_run.records_not_updated = 3;
  assert.equal(
    notice(render())?.textContent,
    "3 records changed, but the changes were not saved. The version of the connector that ran the last sync said that these records never change."
  );
  assert.equal(render().querySelector('a[href="#source-update"]'), null, "no link without a ready update");

  model.source.last_run.records_not_updated = 1;
  const ready = render(true);
  assert.equal(
    notice(ready)?.textContent,
    "1 record changed, but the changes were not saved. The version of the connector that ran the last sync said that these records never change. An update of the connector may change that."
  );
  assert.equal(ready.querySelector('a[href="#source-update"]')?.textContent, "An update of the connector");
  delete model.source.last_run.records_not_updated;

  model.source.last_run.records_before_start_date = 2;
  assert.equal(
    notice(render())?.textContent,
    "2 records from before this source’s start date were not saved in the last sync."
  );
});

function reportEntry(stream: string, extra: Record<string, unknown> = {}) {
  return { collected: 5, considered: 5, coverage_condition: "terminal_gap", forward_disposition: "none", pending_detail_gaps: 0, skipped: null, stream, ...extra };
}

async function sourcePage(model: ReturnType<typeof buildRecoveryDemoModel>) {
  const { ConnectorPageView } = await import("./source-page.tsx");
  return new JSDOM(renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), updateDemo: null })));
}

const GONE_WORDS = /could not be copied after several tries|set (it|them) aside|keeps syncing/;
/** The one-sentence-per-cause lines in the page's Details fold. */
const detailSentences = (dom: JSDOM) => [...dom.window.document.querySelectorAll('[data-testid="gap-details"] li')].map((item) => item.textContent);

test("a set-aside item is worded once, in the Details fold, and ordinary gaps have their own Raw report", async () => {
  const { SourceTechnicalDetails } = await import("./source-page.tsx");
  const setAside = { kind: "detail_gap", message: "Repeated no-progress on this item.", reason: "quarantined", recovery_hint: { action: "not_retriable", retryable: false }, stream: "messages" };
  const other = { kind: "skip_result", reason: "rate_limited", stream: "photos" };
  const model = buildRecoveryDemoModel(16, true);
  model.source.collection_report = [reportEntry("messages", { set_aside_items: 1 })] as never;
  model.latestKnownGaps = [setAside];
  const page = await sourcePage(model);
  const main = page.window.document;
  const footerControls = [...main.querySelectorAll(".rr-g-page__foot a, .rr-g-page__foot summary")];
  const technical = footerControls.filter((node) => node.textContent?.trim() === "Technical details");
  assert.equal(technical.length, 1, "one Technical details control even when failure notes are present");
  assert.equal(technical[0]?.tagName, "A");
  assert.equal(main.querySelector("[data-testid=gap-details]")?.closest("details")?.querySelector("summary")?.textContent, "What went wrong");
  assert.doesNotMatch(visibleOutsideDetails(page), /could not be copied\./, "not in the main area");
  assert.doesNotMatch(main.body.textContent ?? "", new RegExp(`${GONE_WORDS.source}|quarantined|not_retriable`));
  assert.deepEqual(detailSentences(page), ["1 message could not be copied."]);
  const alone = new JSDOM(renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US", model, now: NOW.toISOString() }))).window.document;
  const aloneFold = alone.querySelector('[data-testid="raw-source-errors"]');
  assert.equal(aloneFold?.querySelector("summary")?.textContent, "Items set aside", "not 'What went wrong' for a set-aside item alone");
  assert.match(aloneFold?.textContent ?? "", /quarantined/);
  model.latestKnownGaps = [setAside, other];
  const both = new JSDOM(renderToStaticMarkup(createElement(SourceTechnicalDetails, { language: "en-US", model, now: NOW.toISOString() }))).window.document;
  const report = both.querySelector('[data-testid="raw-source-errors"]');
  assert.equal(report?.querySelector("summary")?.textContent, "Raw report");
  assert.match(report?.querySelector("li")?.textContent ?? "", /Code: rate_limited/);
  assert.deepEqual(JSON.parse(report?.querySelector("pre")?.textContent ?? "null"), [other]);
  assert.doesNotMatch(report?.textContent ?? "", /quarantined/);
});

test("a source with set-aside items and older items a retry can copy says both", async () => {
  const model = agreementPractice("retry-partial");
  assert.ok(model);
  model.source.last_run = { ...model.source.last_run!, status: "succeeded", failure_reason: null, terminal_reason: null };
  model.source.collection_report = [
    reportEntry("messages", { detail_gap_retry: "exhausted" }),
    reportEntry("photos", { set_aside_items: 2 }),
  ] as never;
  const page = await sourcePage(model as never);
  assert.match(visibleOutsideDetails(page), /Some older .* could not be copied\./);
  assert.doesNotMatch(visibleOutsideDetails(page), GONE_WORDS);
  assert.equal(detailSentences(page).length, 1);
  assert.match(detailSentences(page)[0] ?? "", /^2 .* could not be copied\.$/);
});

test("the set-aside sentence in Details follows the open rows, not the latest run", async () => {
  const model = buildRecoveryDemoModel(16, true);
  const setAside = { kind: "detail_gap", reason: "quarantined", stream: "messages" };
  // Run 1 set the item aside.
  model.source.collection_report = [reportEntry("messages", { set_aside_items: 1 })] as never;
  model.latestKnownGaps = [setAside];
  assert.deepEqual(detailSentences(await sourcePage(model)), ["1 message could not be copied."]);
  // Run 2 is clean and reports no gap, but the row is still open.
  model.latestKnownGaps = [];
  assert.deepEqual(detailSentences(await sourcePage(model)), ["1 message could not be copied."]);
  // Run 3 recovers it: the row is no longer open.
  model.source.collection_report = [reportEntry("messages", { coverage_condition: "complete" })] as never;
  assert.deepEqual(detailSentences(await sourcePage(model)), []);
});

test("an older last-successful run reads its own gaps, not the newer run’s report", async () => {
  const model = buildRecoveryDemoModel(16, true);
  const run = (run_id: string, known_gaps: unknown[]) => ({ run_id, status: "succeeded", failure_reason: null, terminal_reason: null, event_count: 1, started_at: "2026-11-24T10:00:00Z", finished_at: "2026-11-24T10:01:00Z", first_at: "2026-11-24T10:00:00Z", last_at: "2026-11-24T10:01:00Z", known_gaps });
  model.source.last_run = { ...run("run_new", []), status: "failed", failure_reason: "x" } as never;
  model.source.last_successful_run = run("run_old", [{ kind: "detail_gap", reason: "quarantined", stream: "messages" }]) as never;
  model.source.collection_report = [] as never;
  const { connectionRecentRunsForTest } = await import("./source-page.tsx");
  const runs = connectionRecentRunsForTest(model.source);
  assert.equal(runs.find((item) => item.run_id === "run_old")?.status, "succeeded_with_gaps");
});

test("the Details sentence names a kind as its heading does, keeping the service’s own name", async () => {
  const model = buildRecoveryDemoModel(16, true);
  model.connectorId = "usaa";
  model.source.connector_id = "usaa";
  model.source.display_name = "USAA";
  model.source.connector_display_name = "USAA";
  // The vendored shipped USAA manifest, as installed.
  const usaa = JSON.parse(readFileSync(new URL("../../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/usaa/manifest.json", import.meta.url), "utf8"));
  model.manifest = usaa;
  for (const [count, noun] of [[1, "transaction"], [2, "transactions"]] as const) {
    model.source.collection_report = [reportEntry("transactions", { set_aside_items: count })] as never;
    model.source.stream_records = [{ stream: "transactions", record_count: 4_800, count_state: "known", last_updated: null }];
    const page = await sourcePage(model);
    assert.match(page.window.document.querySelector("h1")?.textContent ?? "", /^USAA/);
    assert.deepEqual(detailSentences(page), [`${count} USAA ${noun} could not be copied.`]);
  }
});

// Risk: the source page worded the last successful sync, the next check and the device's last contact in UTC and en-US
// whatever zone and language the page was asked in.
test("the schedule section words its times in the page’s zone and language", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const { ScheduleSummary } = await import("./source-page.tsx");
  const text = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(ScheduleSummary, { displayName: "Steam", scheduleError: null, now: NOW, ...props } as never));
  const overdue = { effective_mode: "automatic", enabled: true, interval_seconds: 3600, last_successful_at: "2026-11-14T03:00:00.000Z", next_due_at: "2026-11-14T04:00:00.000Z" } as never;
  assert.match(text({ person: { language: "en-US", zone: "America/Los_Angeles" }, schedule: overdue, sourceInstances: [] }), /the last successful sync was Nov\u00a013\./);
  assert.match(text({ person: PERSON, schedule: overdue, sourceInstances: [] }), /the last successful sync was Nov\u00a014\./);
  assert.match(text({ person: { language: "en-GB", zone: "Asia/Tokyo" }, schedule: { ...(overdue as object), last_successful_at: "2026-11-14T20:00:00.000Z" }, sourceInstances: [] }), /the last successful sync was 15\u00a0Nov\./);
  const soon = { effective_mode: "automatic", enabled: true, interval_seconds: 3600, last_successful_at: new Date(NOW.getTime() - 3_600_000).toISOString(), next_due_at: new Date(NOW.getTime() + 4 * 3_600_000).toISOString() } as never;
  assert.match(text({ person: PERSON, schedule: soon, sourceInstances: [] }), /Next check in 4 hours\./);
  assert.match(text({ person: { language: "de-DE", zone: "Europe/Berlin" }, schedule: soon, sourceInstances: [] }), /Next check in 4 Stunden\./);
  const device = [{ device_display_name: "Home laptop", device_id: "d1", last_heartbeat_at: "2026-11-14T03:00:00.000Z" }] as never;
  assert.match(text({ person: { language: "en-US", zone: "America/Los_Angeles" }, schedule: null, sourceInstances: device }), /It runs on Home laptop, last heard from Nov\u00a013\./);
  assert.match(text({ person: PERSON, schedule: null, sourceInstances: device }), /It runs on Home laptop, last heard from Nov\u00a014\./);
  const defaultDevice = [{ device_display_name: "This computer Steam", device_id: "d2", last_heartbeat_at: "2026-11-14T03:00:00.000Z" }] as never;
  assert.match(text({ person: PERSON, schedule: null, sourceInstances: defaultDevice }), /It runs on This computer, last heard from Nov\u00a014\./);
});

test("recovery times are worded in the page’s zone and language", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const { ConnectionRecoverySummary } = await import("./connection-diagnostics.tsx");
  const model = buildRecoveryDemoModel(16, true);
  const health = model.connectionHealth;
  const progress = model.overview.localDeviceProgress;
  if (!health || !progress) throw new Error("recovery demo is missing local-device evidence");
  const read = (person: { language: string; zone: string | number }) => new JSDOM(renderToStaticMarkup(createElement(ConnectionRecoverySummary, {
    connectionHealth: { ...health, axes: { ...health.axes, outbox: "active" }, detail_gap_backlog: null },
    localDeviceProgress: {
      ...progress,
      last_heartbeat_at: "2026-11-14T03:00:00.000Z",
      last_heartbeat_status: "retrying",
      last_ingest_at: "2026-11-14T04:00:00.000Z",
      outbox_counts: { dead_letter: 0, pending: 5, stale_leases: 0, total: 8 },
      records_pending: 5,
    },
    now: NOW.toISOString(),
    person,
    renderedVerdict: null,
    sourceInstances: model.sourceInstances,
  }))).window.document.body.textContent ?? "";
  assert.match(read({ language: "en-US", zone: "America/Los_Angeles" }), /Last upload Nov\u00a013 · DataConnect there last checked in Nov\u00a013/);
  assert.match(read(PERSON), /Last upload Nov\u00a014 · DataConnect there last checked in Nov\u00a014/);
});

test("a source’s page keeps its last count and words it as being recounted while the recount is pending", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const base = buildRecoveryDemoModel(16, false);
  const count = (input: Pick<typeof base.source, "total_records" | "total_records_state">) => {
    const model = { ...base, source: { ...base.source, stream_records: [], ...input } };
    const doc = new JSDOM(renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), updateDemo: null }))).window.document;
    return doc.querySelector(".rr-g-page__count")?.textContent ?? null;
  };
  assert.equal(count({ total_records: 3, total_records_state: "stale" }), "3 records (being recounted)");
  assert.equal(count({ total_records: 1, total_records_state: "stale" }), "1 record (being recounted)");
  assert.equal(count({ total_records: 3, total_records_state: "known" }), "3 records");
  assert.equal(count(recountRenderCounts.measuredZero), "0 records (being recounted)", "a kept zero is still a kept number");
  assert.equal(count(recountRenderCounts.unobserved), null, "a count never observed shows no count");
});


// Row 33: "No records yet." is a claim about every kind, so it is made only when every kind has a measured zero.
test("the source page says No records yet only when every count on the page is a measured zero", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const base = buildRecoveryDemoModel(19);
  const [first, second] = base.streams;
  assert.ok(first && second);
  const record = (stream: string, record_count: number | null, count_state: "known" | "known_zero" | "unknown") => ({ stream, record_count, count_state, last_updated: null });
  const states = [
    { name: "one kind holds a record, the other is zero", records: [record(first.name, 1, "known"), record(second.name, 0, "known_zero")], says: false },
    { name: "one kind is zero, the other has no count yet", records: [record(first.name, 0, "known_zero")], says: false },
    { name: "no kind has a count yet", records: [], says: false },
    { name: "a kind’s count is not known", records: [record(first.name, null, "unknown"), record(second.name, 0, "known_zero")], says: false },
    { name: "every kind is a measured zero", records: [record(first.name, 0, "known_zero"), record(second.name, 0, "known_zero")], says: true },
    { name: "a known positive source total still contradicts a zero for each kind", records: [record(first.name, 0, "known_zero"), record(second.name, 0, "known_zero")], says: false, total: 1 },
  ];
  for (const state of states) {
    const total = state.total ?? 0;
    const model = { ...base, source: { ...base.source, total_records: total, total_records_state: total ? "known" as const : "known_zero" as const, stream_records: state.records as never }, newestRecords: [], newestRecordsFailed: false };
    const text = (new JSDOM(renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), updateDemo: null }))).window.document.body.textContent ?? "").replace(/\s+/gu, " ");
    assert.equal(/No records yet/.test(text), state.says, state.name);
    // A heading never stands over nothing: with no sentence to say, "Newest records" is not drawn.
    assert.equal(/Newest records/.test(text), state.says, `${state.name}: the Newest records heading`);
  }
});

// Row 36: one place to open the history of syncs, whether or not a sync is running.
test("the link to all syncs appears once on the source page, running or not", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  for (const demo of ["status-11", "status-17", "status-16"]) {
    const text = (await renderDemo(demo)).window.document.body.textContent ?? "";
    assert.ok((text.match(/All syncs of/g) ?? []).length <= 1, `${demo}: the link is there at most once`);
  }
  assert.equal(((await renderDemo("status-11")).window.document.body.textContent?.match(/All syncs of/g) ?? []).length, 1, "a running sync still lists the history");
  assert.equal(((await renderDemo("status-16")).window.document.body.textContent?.match(/All syncs of/g) ?? []).length, 1, "a source with past syncs offers the history once");
});

test("the remove panel carries the source name and replaces its action row", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const base = buildRecoveryDemoModel(19);
  const model = { ...base, initialDialog: "disconnect" as const };
  const doc = new JSDOM(renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), updateDemo: null }))).window.document;
  const panel = doc.querySelector('[role="alertdialog"]:has(input[name="remove_choice"])');
  assert.ok(panel, "the remove panel is open");
  const heading = doc.getElementById(panel.getAttribute("aria-labelledby") ?? "");
  assert.match(heading?.textContent ?? "", /^Remove \S/);
  const description = panel.getAttribute("aria-describedby")?.split(" ").map((id) => doc.getElementById(id)?.textContent) ?? [];
  assert.ok(description.includes("What should happen to its saved records?"));
  assert.equal(panel.closest('[data-testid="danger-zone"]')?.querySelector('[data-row="action"]'), null);
});

// Risk: the source page took an omitted permission as "allowed" (Dot, #1458).
test("the source page of a stop that needs an update shows its Update control only when the page says the person may update", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const model = buildRecoveryDemoModel(16, true);
  const failed = { ...model.source.last_run!, status: "failed", failure_reason: null, terminal_reason: "connector_reported_failed", connector_error: { code: "selector_broke", retryable: false, recovery_hint: { action: "update_selector" } } };
  const withStop = { ...model, source: { ...model.source, last_run: failed } };
  const updateDemo = { confirmed: true, connectorKey: "claude-code", currentVersion: "1.4.0", otherSources: [], targetDigest: "sha256:" + "b".repeat(64), targetVersion: "1.5.0" };
  const updateButtons = (html: string) => [...html.matchAll(/<button[^>]*aria-label="Update [^"]*"[^>]*>Update<\/button>/g)].length;
  assert.equal(updateButtons(renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model: withStop, now: NOW.toISOString(), updateDemo, updateReady: true, viewerCanUpdateConnectors: true }))), 1);
  for (const permission of [{ viewerCanUpdateConnectors: false }, {}]) {
    const html = renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model: withStop, now: NOW.toISOString(), updateDemo: null, updateReady: true, ...permission }));
    assert.equal(updateButtons(html), 0, JSON.stringify(permission));
    assert.doesNotMatch(html, />Update<\/(button|a)>/, JSON.stringify(permission));
    assert.match(html, /Ask an admin to update it\./, JSON.stringify(permission));
  }
});

// Sweep row 23: what DataConnect has not checked is said on the data source’s own page, once, and not on a list row.
test("a data source DataConnect has not checked says so on its own page, once, and a checked one says nothing", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const { definitionOriginNote } = await import("../../lib/connector-definition.ts");
  const model = buildRecoveryDemoModel(8, false);
  const render = (originNote: string | null) => new JSDOM(renderToStaticMarkup(
    createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), originNote, updateDemo: null }),
  )).window.document;
  const yours = definitionOriginNote({ origin: "added_on_server", removal: "available" });
  assert.equal(yours, "You added this data source yourself. DataConnect has not checked it.");
  const notes = render(yours).querySelectorAll('[data-testid="definition-origin"]');
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.textContent, yours);
  const admin = render(definitionOriginNote({ origin: "added_on_server" }));
  const adminNote = admin.querySelector('[data-testid="definition-origin"]');
  assert.equal(adminNote?.textContent, "An admin added this kind of data source to this server. It is not from DataConnect’s own list.");
  assert.equal(adminNote?.closest("section")?.querySelector("h2")?.textContent, "About");
  assert.ok(!adminNote?.closest("header"));
  assert.equal(render(definitionOriginNote({ origin: "shipped" })).querySelector('[data-testid="definition-origin"]'), null);
});

test("a source whose first sync never finished can only be deleted", async () => {
  const removal = (await renderDemo("status-9")).window.document.querySelector("#danger-zone")?.textContent ?? "";
  assert.match(removal, /Delete it.*off your list\. There is nothing to erase\./);
  assert.doesNotMatch(removal, /You choose whether to keep/);
});

test("a problem with no step of its own leads to the last sync, or starts one where there is none to show", async () => {
  const base = buildRecoveryDemoModel(16, false);
  const page = (last_run: RefConnectorSummary["last_run"]) => renderModelPage({
    ...base,
    connectionPrimaryAction: null,
    overview: { ...base.overview, localDeviceProgress: null },
    source: {
      ...base.source, source_kind: "account", last_run, local_device_progress: null, manual_start: { admitted: true },
      owner_state: undefined, rendered_verdict: { ...base.source.rendered_verdict!, required_actions: [], pill: { label: "Missing data", tone: "amber", code: "missing_data" } },
    } as RefConnectorSummary,
  });
  const link = (document: Document) => [...document.querySelectorAll("a")].find((node) => node.textContent === "See the last sync");

  const withRun = await page({ ...base.source.last_run!, run_id: "run one", status: "succeeded", known_gaps: [] });
  assert.match(withRun.text, /Some records weren’t copied/);
  assert.equal(link(withRun.document)?.getAttribute("href"), "/sync-history/run%20one");

  const without = await page(null);
  assert.equal(link(without.document), undefined);
  assert.deepEqual(without.manualStarts, ["Sync now"]);
});

test("every page says its state before it says it is an early data source", async () => {
  const base = buildRecoveryDemoModel(16, false);
  const early = { ...base, manifest: { ...base.manifest, capabilities: { ...base.manifest.capabilities, public_listing: { tier: "development" as const } } } } as typeof base;
  const healthy = { ...early, connectionPrimaryAction: null, source: { ...early.source, owner_state: { evidence_as_of: null, owner_of_state: "owner", posture: "observed", resolver: "healthy" }, last_run: null, manual_start: { admitted: true }, rendered_verdict: { ...early.source.rendered_verdict!, required_actions: [], pill: { label: "Healthy", tone: "green", code: "healthy" } } } } as typeof base;
  // A source that reads "Synced" and says its last sync stopped is not fine.
  const stopped = { ...healthy, source: { ...healthy.source, owner_state: { ...healthy.source.owner_state!, resolver: "blocked_maintainer" }, last_run: { ...base.source.last_run!, status: "failed", failure_reason: null, terminal_reason: "connector_reported_failed", connector_error: null } } } as typeof base;
  for (const model of [healthy, early, stopped]) {
    const { document } = await renderModelPage(model);
    const status = document.querySelector('[data-testid="source-state-sentence"]')!;
    const notice = [...document.querySelectorAll("p")].find((node) => /is an early data source/.test(node.textContent ?? ""));
    assert.ok(notice, "the notice is shown");
    assert.ok(status.compareDocumentPosition(notice) & 4, "the status comes first");
    const actions = document.querySelector('[data-testid="source-actions"]');
    if (actions) assert.ok(actions.compareDocumentPosition(notice) & 4, "and the button");
  }
});

test("a removed source offers Sync again as its one way back", async () => {
  const base = buildRecoveryDemoModel(16, false);
  const removed = { ...base, connectionPrimaryAction: null, overview: { ...base.overview, connectionStatus: "revoked", revokedAt: NOW.toISOString(), localDeviceProgress: null }, source: { ...base.source, status: "revoked", revoked_at: NOW.toISOString(), source_kind: "account", local_device_progress: null } } as typeof base;
  const { document, text } = await renderModelPage(removed);
  const offers = [...document.querySelectorAll("button, a")].map((node) => node.textContent?.trim()).filter((label) => /^(Sync again|Set up again|Reactivate)/.test(label ?? ""));
  assert.deepEqual(offers, ["Sync again"]);
  assert.doesNotMatch(text, /Set up again|Reactivate/);
});

test("a removed source's page offers the return only where signing in again reaches it", async () => {
  const base = buildRecoveryDemoModel(16, false);
  const offered = async (kind: string, returns: boolean | undefined) => {
    const removed = { ...base, connectionPrimaryAction: null, overview: { ...base.overview, connectionStatus: "revoked", revokedAt: NOW.toISOString(), localDeviceProgress: null }, source: { ...base.source, status: "revoked", revoked_at: NOW.toISOString(), source_kind: "account", source_binding_kind: kind, sign_in_returns_to_this_connection: returns, local_device_progress: null } } as typeof base;
    const { document, text } = await renderModelPage(removed);
    const buttons = [...document.querySelectorAll("button, a")].map((node) => node.textContent?.trim()).filter((label) => /^(Sync again|Set up again)$/.test(label ?? ""));
    return { buttons, needsNewSetup: /needs a new setup\. Your old records stay where they are\./.test(text) };
  };
  for (const [kind, returns] of [["static_secret", true], ["browser_collector", true], ["account", true], ["provider_auth_account", true]] as const) {
    assert.deepEqual(await offered(kind, returns), { buttons: ["Sync again"], needsNewSetup: false }, kind);
  }
  for (const returns of [false, undefined]) {
    assert.deepEqual(await offered("provider_auth_account", returns), { buttons: ["Set up again"], needsNewSetup: true }, String(returns));
  }
});

test("a switched-off schedule the server asks to resume still offers Sync now on the source page", async () => {
  const base = buildRecoveryDemoModel(12, true);
  const action = { affects: [], audience: "owner", cta: "Resume schedule", kind: "reattach_schedule", satisfied_when: { kind: "schedule_attached_and_enabled" }, surface: { kind: "schedule" }, terminal: false, urgency: "soon" };
  const schedule = { ...base.source.schedule, enabled: false, effective_mode: "paused", scheduler_backoff: null, next_due_at: null };
  const rendered_verdict = { ...base.source.rendered_verdict!, required_actions: [action] };
  const last_run = { ...base.source.last_run!, status: "succeeded", failure_reason: null, terminal_reason: null, connector_error: null };
  const source = { ...base.source, source_kind: "account", status: "active", last_run, schedule, manual_start: { admitted: true }, owner_state: { ...base.source.owner_state, owner_of_state: "owner", resolver: "owner_paused" }, rendered_verdict } as never;
  // The page's primary action comes from the shared classifier, which drops this one.
  const dom = await sourcePage({ ...base, schedule, source, connectionRenderedVerdict: rendered_verdict, connectionPrimaryAction: primaryRequiredAction(rendered_verdict as never) } as typeof base);
  const labels = [...dom.window.document.querySelectorAll("button, a")].map((node) => node.textContent?.trim());
  assert.ok(labels.includes("Sync now"), labels.join(" | "));
  assert.ok(!labels.includes("Resume schedule"));
});

test("a problem page says when the source last synced, once", async () => {
  const base = buildRecoveryDemoModel(16, false);
  const at = "2026-11-24T11:50:00.000Z";
  const model = { ...base, source: { ...base.source, connection_health: { ...base.source.connection_health, last_success_at: at } } };
  const { document } = await renderModelPage(model);
  const state = document.querySelector("header .rr-g-page__state")?.textContent ?? "";
  assert.equal(state.match(/last synced/giu)?.length, 1, state);
});

test("the source page offers one start exactly when the server admits one", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const base = buildRecoveryDemoModel(16, false);
  const wrong: string[] = [];
  for (const state of startCases(base.source)) {
    const action = state.source.rendered_verdict?.required_actions[0] ?? null;
    const model: ReturnType<typeof buildRecoveryDemoModel> = {
      ...base,
      connectionPrimaryAction: action,
      connectionRenderedVerdict: state.source.rendered_verdict ?? null,
      overview: { ...base.overview, connectionStatus: "active", isRunning: false, localDeviceProgress: null },
      source: state.source,
      sourceInstances: [],
    };
    const html = renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), updateDemo: null }));
    const starts = [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/gu)].map((match) => match[1] ?? "").filter((text) => START_LABELS.has(text));
    if (starts.length !== (state.admitted ? 1 : 0) || (state.addsNoRetry && starts.includes("Try again"))) {
      wrong.push(`${state.name}: ${starts.join(", ") || "none"}`);
    }
  }
  // Not a deep comparison: its diff of hundreds of lines takes minutes.
  assert.equal(wrong.length, 0, `${wrong.length} states are wrong:\n${wrong.join("\n")}`);
});

test("the source page offers no Sync now for a source that is half set up, paused, removed, archived or failed setup", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const base = buildRecoveryDemoModel(16, false);
  const wrong: string[] = [];
  for (const state of lifecycleCases(base.source)) {
    const action = state.source.rendered_verdict?.required_actions[0] ?? null;
    const model: ReturnType<typeof buildRecoveryDemoModel> = {
      ...base,
      connectionPrimaryAction: action,
      connectionRenderedVerdict: state.source.rendered_verdict ?? null,
      overview: { ...base.overview, connectionStatus: state.source.status as "active", isRunning: false, localDeviceProgress: null },
      source: state.source,
      sourceInstances: [],
    };
    const html = renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), updateDemo: null }));
    const starts = [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/gu)].map((match) => match[1] ?? "").filter((text) => START_LABELS.has(text));
    if (starts.length > 1 || starts.some((start) => !state.allowed.has(start))) {
      wrong.push(`${state.name}: ${starts.join(", ")}`);
    }
  }
  // Not a deep comparison: its diff of hundreds of lines takes minutes.
  assert.equal(wrong.length, 0, `${wrong.length} states are wrong:\n${wrong.join("\n")}`);
});

test("an optional extra is added or changed on the source's page, never called a sign-in or a saved key", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const base = buildRecoveryDemoModel(16, false);
  const capture = { fields: [{ name: "key", label: "Key", type: "password", secret: true, required: true, env: ["INVENTED_KEY"] }], kind: "secret_bundle", label: "Optional invented backup", required: false };
  const manifest = { ...base.manifest, setup: { credential_capture: capture } } as typeof base.manifest;
  // Signed in through a browser or not: the extra has its own page and never the one for signing in again.
  for (const [saved, words, sourceBindingKind] of [[false, "Add invented backup", null], [false, "Add invented backup", "browser_collector"], [true, "Change invented backup", "browser_collector"], [true, "Change invented backup", null]] as const) {
    const model = { ...base, manifest, sourceBindingKind, optionalExtra: { label: capture.label, reason: "It brings the older invented records.", saved } };
    const dom = new JSDOM(renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), updateDemo: null })));
    const rows = [...dom.window.document.querySelectorAll('a[href*="/connect/static-secret/"]')].filter((link) => link.textContent?.includes(words));
    // Always a setting under Manage; not added yet, it stands beside the records too. Each gives the reason until it is saved.
    assert.equal(rows.length, saved ? 1 : 2, `${words} is offered where people look for it`);
    for (const row of rows) assert.match(row.textContent ?? "", saved ? /Stored encrypted on your server\. Used only for this data source\./ : /It brings the older invented records\./);
    const manage = [...dom.window.document.querySelectorAll("h2, h3")].find((heading) => heading.textContent === "Manage");
    assert.ok(manage);
    const underManage = rows.map((row) => Boolean(manage.compareDocumentPosition(row) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING));
    assert.deepEqual(underManage, saved ? [true] : [false, true]);
    assert.doesNotMatch(dom.window.document.body.textContent ?? "", /Enter the key again|Replace the saved/);
    assert.match(dom.window.document.body.textContent ?? "", /Your records and sign-in are kept while it runs\./);
  }
});

test("an unfinished import folder has a link beside the records", async () => {
  const { ConnectorPageView } = await import("./source-page.tsx");
  const base = buildRecoveryDemoModel(16, false);
  const capture = { fields: [{ name: "key", label: "Key", type: "password", secret: true, required: true, env: ["INVENTED_KEY"] }],
    kind: "secret_bundle", label: "Archive", required: false };
  const manifest = { ...base.manifest, setup: { credential_capture: capture } } as typeof base.manifest;
  for (const [folder, says] of [
    [undefined, null],
    [{ label: "Add attachments", unfinished: { received: 3, total: 8 } }, /Add attachments.*Unfinished upload: 3 B of 8 B saved/],
    [{ label: "Add attachments", unfinished: null, next: true }, /Add attachments.*Next, when this part is done\./],
  ] as const) {
    const model = { ...base, manifest, optionalExtra: { label: capture.label, saved: true, ...(folder && { folder }) } };
    const dom = new JSDOM(renderToStaticMarkup(createElement(ConnectorPageView, { language: "en-US", model, now: NOW.toISOString(), updateDemo: null })));
    const row = dom.window.document.querySelector('a[href*="import_step=folder"]');
    assert.equal(Boolean(row), Boolean(folder));
    if (row) {
      assert.match(row.textContent ?? "", says as RegExp);
      const manage = [...dom.window.document.querySelectorAll("h2, h3")].find((heading) => heading.textContent === "Manage");
      assert.ok(manage && (row.compareDocumentPosition(manage) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING));
    }
  }
});
