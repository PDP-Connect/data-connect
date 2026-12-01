// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire, Module } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import React, { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { exploreRecordTitle, isMixedFeedRow } from "../explore/explore-presentation.ts";

// Bare Node does not supply the RSC bundler's empty server-only marker.
const require = createRequire(import.meta.url);
const markerPath = require.resolve("server-only");
const marker = new Module(markerPath);
marker.loaded = true;
require.cache[markerPath] = marker;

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
  assert.equal(exploreRecordTitle(message), "November statement");
  assert.deepEqual(entries.filter((entry) => isMixedFeedRow(entry)).map((entry) => entry.stream), ["messages"]);
});

test("the console surfaces a failed manifest read", async (t) => {
  serveManifests(t, () => Response.json(
    { error: { message: "Connector manifest storage unavailable" } },
    { status: 503 }
  ));
  await assert.rejects(listConnectorManifests(), MANIFEST_READ_ERROR);
});

test("the console orders readable manifests by connector ID", async (t) => {
  serveManifests(t, () => Response.json({
    data: [{ connector_id: "z-source", streams: [] }, { connector_id: "a-source", streams: [] }],
    unreadable_connector_ids: ["unreadable"],
  }));
  assert.deepEqual((await listConnectorManifests()).map((manifest) => manifest.connector_id), ["a-source", "z-source"]);
});

const manifestCases = [
  { label: "the manifest catalog fails to load", unreadableConnectorId: null, showNotice: true },
  { label: "this source's manifest is unreadable", unreadableConnectorId: "mail", showNotice: true },
  { label: "another source's manifest is unreadable", unreadableConnectorId: "other", showNotice: false },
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

    const { default: StreamPage } = await import("../sources/[connector]/[stream]/page.tsx");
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
    assert.ok(html.includes('href="/sources/mail-fixture/messages/message"'));
    assert.equal(html.includes("Record display details are unavailable"), scenario.showNotice);
    if (scenario.showNotice) {
      assert.ok(html.includes('href="/sources/mail-fixture/messages?order=asc">Try again'));
    }
  });
}
