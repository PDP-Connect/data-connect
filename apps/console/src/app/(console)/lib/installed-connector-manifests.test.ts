// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire, Module } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, mock, test, type TestContext } from "node:test";
import React, { act, Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";
import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { projectAppAccess } from "pdpp-reference-implementation/app-access";
import { exploreRecordTitle, isMixedFeedRow } from "../explore/explore-presentation.ts";

// Bare Node does not supply the RSC bundler's empty server-only marker.
const require = createRequire(import.meta.url);
const markerPath = require.resolve("server-only");
const marker = new Module(markerPath);
marker.loaded = true;
require.cache[markerPath] = marker;
Object.assign(globalThis, { AsyncLocalStorage, React });
// No browser zone has been reported for these renders, so the page reads the person's zone from an empty cookie store.
mock.module("next/headers", { namedExports: { headers: async () => new Headers({ "accept-language": "en-US" }), cookies: async () => ({ get: () => undefined }) } });

const MANIFEST_READ_ERROR = /Connector manifest storage unavailable/;

const cwd = process.cwd();
let emptyDir: string;
let listConnectorManifests: typeof import("./rs-client.ts").listConnectorManifests;
before(async () => {
  emptyDir = await mkdtemp(join(tmpdir(), "console-without-manifests-"));
  process.chdir(emptyDir);
  ({ listConnectorManifests } = await import("./rs-client.ts"));
});
after(async () => {
  process.chdir(cwd);
  await rm(emptyDir, { recursive: true });
});

function serveManifests(t: TestContext, respond: () => Response) {
  t.mock.method(globalThis, "fetch", (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/owner/session") {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    assert.equal(pathname, "/_ref/connector-manifests");
    return Promise.resolve(respond());
  });
}

test("Home presents a message subject and excludes its body from the mixed feed without local manifests", async (t) => {
  const fixture = new URL(
    "../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/gmail/manifest.json",
    import.meta.url
  );
  const manifest = { ...JSON.parse(await readFile(fixture, "utf8")), connector_id: "gmail" };
  serveManifests(t, () => Response.json({ object: "list", data: [manifest] }));

  const base = {
    connector_id: manifest.connector_id,
    connector_instance_id: "mail-fixture",
    emitted_at: "2026-11-30T12:00:00Z",
    object: "timeline_record" as const,
  };
  const entries = await presentTimelineRecords(
    [
      { ...base, data: { subject: "November statement" }, record_key: "message", stream: "messages" },
      { ...base, data: { body_text: "Your statement is ready." }, record_key: "body", stream: "message_bodies" },
    ],
    [],
    { listConnectorManifests } as Parameters<typeof presentTimelineRecords>[2]
  );

  const [message] = entries;
  assert.ok(message);
  assert.equal(exploreRecordTitle({ ...message, language: "en-US", now: Date.UTC(2026, 11, 7) }), "November statement");
  assert.deepEqual(entries.filter((entry) => isMixedFeedRow(entry)).map((entry) => entry.stream), ["messages"]);
});

test("the console surfaces a failed manifest read", async (t) => {
  serveManifests(t, () => Response.json(
    { error: { message: "Connector manifest storage unavailable" } },
    { status: 503 }
  ));
  await assert.rejects(listConnectorManifests(), MANIFEST_READ_ERROR);
});

const approvalId = "apr_manifest_outage";
const CONNECTOR_DETAILS_NOTICE = /Connector details could not be loaded\./g;

test("Apps shows one manifest outage notice and keeps the grant and pending request", async (t) => {
  const source = { kind: "connector", id: "heb" } as const;
  const apps = projectAppAccess([{
    grant_id: "g",
    client_id: "app",
    status: "active",
    issued_at: "2026-01-01T00:00:00Z",
    expires_at: null,
    grant_json: { source },
    storage_binding_json: null,
    trust_signal_json: null,
    metadata_json: null,
  }], [], [], [], "2026-01-02T00:00:00Z");
  assert.ok(apps[0]);
  apps[0].client_name = "Receipt organizer";
  apps[0].client_name_source = "stored";
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input));
    switch (pathname) {
      case "/owner/session":
        return new Response(null, { status: 204 });
      case "/owner/sessions":
        return Response.json({ isAdmin: true, bearers: [] });
      case "/_ref/app-access":
        return Response.json({ data: apps });
      case "/_ref/approvals":
        return Response.json({ data: [{
          approval_id: approvalId,
          kind: "consent",
          client_id: "practice-notebook",
          client: { display_name: "Practice Notebook", return_host: "127.0.0.1" },
          grant_preview: { source },
        }] });
      case "/_ref/connectors":
        return Response.json({ data: [], has_more: false });
      case "/_ref/clients":
        return Response.json({ object: "list", data: [], has_more: false });
      case "/_ref/app-history":
        return Response.json({ mode: "days", data: [] });
      case "/_ref/app-history/last-read":
        return Response.json([{client_id:"app",last_at:"2026-11-24T11:30:00.000Z",sources:[]}]);
      case "/_ref/connector-manifests":
        return new Response(null, { status: 503 });
      default:
        assert.fail(`Unexpected request: ${pathname}`);
    }
  });

  const { workAsyncStorage } = require("next/dist/server/app-render/work-async-storage.external");
  const { AppRouterContext } = require("next/dist/shared/lib/app-router-context.shared-runtime");
  const { default: AppsPage } = await import("../apps/page.tsx");
  const shell = await workAsyncStorage.run({ forceStatic: true }, () => AppsPage({ searchParams: Promise.resolve({}) }));
  const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} }, shell.props.children));
  assert.ok(html.includes("Receipt organizer"));
  assert.doesNotMatch(html, /Never read/);
  assert.match(html, /Practice Notebook/);
  // The waiting row names the app and what it wants; where it returns after approval is said on the review page.
  assert.match(html, /Wants to read Heb/);
  assert.doesNotMatch(html, /After you approve/);
  assert.doesNotMatch(html, /127\.0\.0\.1|It runs on this computer|After you approve, you go back/);
  assert.doesNotMatch(html, /An app that gave no name/);
  assert.ok(html.includes(`/apps/approvals/${approvalId}`));
  assert.equal(html.match(CONNECTOR_DETAILS_NOTICE)?.length, 1);
});

const longAppName = "W".repeat(500);
const clippedAppName = `${"W".repeat(59)}…`;
const refusedRequest = "appr_0123456789abcdef";
for (const [id, state, name = "Practice Notebook", refusedByOwner = true] of [
  [refusedRequest, "refused"],
  [refusedRequest, "refused", longAppName],
  [refusedRequest, "refused", "Practice Notebook", false],
  [refusedRequest, "approved"],
  [refusedRequest, null],
  ["malformed", null],
] as const) {
  test(`Apps checks the refused request before confirming it (${id}, ${state}, name length ${name.length}, owner refusal ${refusedByOwner})`, async (t) => {
    let reads = 0;
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
      switch (new URL(String(input)).pathname) {
        case "/owner/session":
          return new Response(null, { status: 204 });
        case "/owner/sessions":
          return Response.json({ isAdmin: true, bearers: [] });
        case "/_ref/app-history":
          return Response.json({ mode: "days", data: [] });
        case "/_ref/app-history/last-read":
          return Response.json([]);
        case "/_ref/app-access":
        case "/_ref/approvals":
        case "/_ref/connectors":
        case "/_ref/clients":
        case "/_ref/connector-manifests":
          return Response.json({ object: "list", data: [], has_more: false });
        case `/_ref/approvals/${refusedRequest}/outcome`:
          reads++;
          return state ? Response.json({ state, name, address: null, refusedByOwner: state === "refused" && refusedByOwner }) : new Response(null, { status: 404 });
        default:
          assert.fail(`Unexpected request: ${String(input)}`);
      }
    });
    const { default: AppsPage } = await import("../apps/page.tsx");
    const { workAsyncStorage } = require("next/dist/server/app-render/work-async-storage.external");
    const shell = await workAsyncStorage.run({ forceStatic: true }, () => AppsPage({ searchParams: Promise.resolve({ refused_request: id }) }));
    const html = renderToStaticMarkup(shell.props.children);
    assert.equal(reads, id === refusedRequest ? 1 : 0);
    if (state === "refused") {
      const displayedName = name === longAppName ? clippedAppName : name;
      assert.ok(html.includes(refusedByOwner ? `You didn’t allow ${displayedName}.` : `${displayedName} was not given access.`));
      assert.ok(!html.includes(longAppName));
      if (name !== longAppName && refusedByOwner) {
        const dom = new JSDOM('<div id="root"></div>', {
          url: `https://console.test/apps?other=1&refused_request=${id}#pending-approvals`,
        });
        const previous = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: false };
        Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
        const root = createRoot(dom.window.document.getElementById("root")!);
        try {
          const length = dom.window.history.length;
          await act(async () => root.render(shell.props.children.props.state));
          assert.equal(dom.window.document.querySelector('[role="status"]')?.textContent, "You didn’t allow Practice Notebook.");
          assert.equal(dom.window.location.href, "https://console.test/apps?other=1#pending-approvals");
          assert.equal(dom.window.history.length, length);
        } finally {
          await act(async () => root.unmount());
          Object.assign(globalThis, previous);
          dom.window.close();
        }
      }
    } else {
      assert.doesNotMatch(html, /allow Practice Notebook/);
    }
    assert.match(html, /No app can read your data yet/);
  });
}

test("Technical shows one manifest outage notice and keeps the grant links", async (t) => {
  const { buildGrantsDemoData } = await import("../apps/grants-demo-data.ts");
  const { grants } = buildGrantsDemoData();
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    switch (new URL(String(input)).pathname) {
      case "/owner/session":
        return new Response(null, { status: 204 });
      case "/_ref/grants":
        return Response.json(grants);
      case "/_ref/connector-manifests":
        return new Response(null, { status: 503 });
      default:
        assert.fail(`Unexpected request: ${String(input)}`);
    }
  });

  const { default: TechnicalPage } = await import("../apps/technical/page.tsx");
  const shell = await TechnicalPage({ searchParams: Promise.resolve({}) });
  const html = renderToStaticMarkup(shell.props.children);
  assert.ok(html.includes("grt_demo_claude_chatgpt"));
  assert.equal(html.match(CONNECTOR_DETAILS_NOTICE)?.length, 1);
});

test("the approval page shows one manifest outage notice and keeps its review action", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input));
    switch (pathname) {
      case "/owner/session":
        return new Response(null, { status: 204 });
      case "/_ref/approvals":
        return Response.json({ data: [{ approval_id: approvalId, kind: "consent" }] });
      case `/_ref/approvals/${approvalId}`:
        return Response.json({ approval_id: approvalId, kind: "consent" });
      case "/consent/review":
        return Response.json({
          approval_review: {
            version: "reference.approval-review.v1",
            source: { kind: "connector", id: "heb" },
            source_declaration: { version: "reference.source-declaration.v1", digest: "sha256:fixture" },
            client: { client_id: "app", client_display: { name: "Receipt organizer" } },
            subject: { id: "owner" },
            resolved_streams: [],
          },
          approval_review_revision: "review-revision",
          request_uri: "urn:pdpp:pending-consent:manifest-outage",
        });
      case "/_ref/connector-manifests":
        return new Response(null, { status: 503 });
      default:
        assert.fail(`Unexpected request: ${pathname}`);
    }
  });

  const { default: ApprovalPage } = await import("../apps/approvals/[approvalId]/page.tsx");
  const shell = await ApprovalPage({
    params: Promise.resolve({ approvalId }),
    searchParams: Promise.resolve({ confirm: "1" }),
  });
  const html = renderToStaticMarkup(shell.props.children);
  assert.match(html, /name="approval_review_revision" value="review-revision"/);
  assert.match(html, /An app wants to read Heb/);
  assert.doesNotMatch(html, /aria-label="Allow /, "Allow names no app");
  assert.equal(html.match(CONNECTOR_DETAILS_NOTICE)?.length, 1);
});


// The name is stated only when DataConnect verified the app's address (the outcome's `address`); otherwise these sentences
// say "this app", as the headline does. An expired request is the exception: it names the app it still knows, verified
// or not, and the generic words stay only when the name is gone.
for (const [state, name, heading, guidance, refusedByOwner, address = "notebook.example"] of [
  ["expired", "Practice Notebook", "Practice Notebook’s request has run out.", "Ask Practice Notebook to try again."],
  ["expired", "Practice Notebook", "Practice Notebook’s request has run out.", "Ask Practice Notebook to try again.", false, null],
  ["expired", null, "This request has run out.", "Ask the app to try again."],
  ["approved", "Practice Notebook", "You allowed Practice Notebook to read your data.", null],
  ["approved", "Practice Notebook", "You allowed this app to read your data.", null, false, null],
  ["refused", "Practice Notebook", "Practice Notebook was not given access.", null],
  ["refused", "Practice Notebook", "This app was not given access.", null, false, null],
  ["refused", "Practice Notebook", "You didn’t allow Practice Notebook.", null, true],
  ["refused", "Practice Notebook", "You didn’t allow this app.", null, true, null],
  ["refused", longAppName, `You didn’t allow ${clippedAppName}.`, null, true],
  ["approved", longAppName, `You allowed ${clippedAppName} to read your data.`, null],
  ["expired", longAppName, `${clippedAppName}’s request has run out.`, `Ask ${clippedAppName} to try again.`],
  [null, null, null, null],
] as const) {
  test(`a missing live review shows the ${state ?? "unknown request"} outcome (name length ${name?.length ?? 0}, owner refusal ${Boolean(refusedByOwner)}, address ${address ? "verified" : "not verified"})`, async (t) => {
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
      switch (new URL(String(input)).pathname) {
        case "/owner/session":
          return new Response(null, { status: 204 });
        case "/_ref/approvals":
          return Response.json({ data: [] });
        case "/_ref/connector-manifests":
          return Response.json({ object: "list", data: [] });
        case `/_ref/approvals/${approvalId}`:
          return new Response(null, { status: 404 });
        case `/_ref/approvals/${approvalId}/outcome`:
          return state ? Response.json({ state, name, address: address ?? null, clientId: null, refusedByOwner }) : new Response(null, { status: 404 });
        default:
          assert.fail(`Unexpected request: ${String(input)}`);
      }
    });
    const { default: ApprovalPage } = await import("../apps/approvals/[approvalId]/page.tsx");
    const render = () => ApprovalPage({
      params: Promise.resolve({ approvalId }),
      searchParams: Promise.resolve({}),
    });
    if (!heading) {
      await assert.rejects(render, { digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
      return;
    }
    const html = renderToStaticMarkup(await render());
    assert.ok(html.includes(heading), html);
    if (guidance) assert.ok(html.includes(guidance), html);
    assert.match(html, /<a[^>]+href="\/apps"[^>]*>Apps<\/a>/);
  });
}

test("the console orders readable manifests by connector ID", async (t) => {
  serveManifests(t, () => Response.json({
    data: [{ connector_id: "z-source", streams: [] }, { connector_id: "a-source", streams: [] }],
    unreadable_connector_ids: ["unreadable"],
  }));
  assert.deepEqual((await listConnectorManifests()).map((manifest) => manifest.connector_id), ["a-source", "z-source"]);
});

const manifestCases = [
  { label: "the manifest catalog fails to load", unreadableConnectorId: null, showNotice: true },
  { label: "this source’s manifest is unreadable", unreadableConnectorId: "mail", showNotice: true },
  { label: "another source’s manifest is unreadable", unreadableConnectorId: "other", showNotice: false },
] as const;

for (const scenario of manifestCases) {
  test(`the stream page keeps records readable when ${scenario.label}`, async (t) => {
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input));
      switch (pathname) {
        case "/owner/session":
          return new Response(null, { status: 204 });
        case "/oauth/owner_bearer":
          return Response.json({ access_token: "test-token" });
        case "/_ref/connectors":
          return Response.json({ data: [{ connection_id: "mail-fixture", connector_id: "mail", display_name: "Mail" }] });
        case "/_ref/connector-manifests":
          if (!scenario.unreadableConnectorId) {
            return new Response(null, { status: 503 });
          }
          return Response.json({
            data: scenario.showNotice ? [] : [{ connector_id: "mail", streams: [{ name: "messages" }] }],
            unreadable_connector_ids: [scenario.unreadableConnectorId],
          });
        case "/v1/streams/messages":
          return Response.json({ record_count: 1 });
        case "/v1/streams/messages/records":
          return Response.json({ data: [{ data: {}, emitted_at: "2026-11-30T12:00:00Z", id: "message" }], has_more: false });
        default:
          assert.fail(`Unexpected request: ${pathname}`);
      }
    });

    const { default: StreamPage } = await import("../data-sources/[connector]/[stream]/page.tsx");
    const shell = await StreamPage({
      params: Promise.resolve({ connector: "mail-fixture", stream: "messages" }),
      searchParams: Promise.resolve({ order: "asc" }),
    });
    // Render the route's record list and notice without the client navigation shell.
    const page = shell.props.children as ReactElement<{ children: ReactNode }>;
    const content = Children.toArray(page.props.children).filter(
      (child) => isValidElement(child) && (child.type === "p" || child.type === "ul")
    );
    // Bare Node's transform expects React in scope for the vendor icon JSX.
    Object.assign(globalThis, { React });
    const html = renderToStaticMarkup(content);
    assert.ok(html.includes('href="/data-sources/mail-fixture/messages/message"'));
    assert.equal(html.includes("Record display details are unavailable"), scenario.showNotice);
    if (scenario.showNotice) {
      assert.ok(html.includes('href="/data-sources/mail-fixture/messages?order=asc">Try again'));
    }
  });
}
