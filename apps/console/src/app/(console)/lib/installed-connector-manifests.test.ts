// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire, Module } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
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
