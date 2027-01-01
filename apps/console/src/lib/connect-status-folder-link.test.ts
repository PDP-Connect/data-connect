// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";

test("the setup status page of a first import links to the folder that comes next", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "React");
  Object.assign(globalThis, { React });
  t.mock.module("server-only", { namedExports: {} });
  const refUrl = new URL("../app/(console)/lib/ref-client.ts", import.meta.url).href;
  const rsUrl = new URL("../app/(console)/lib/rs-client.ts", import.meta.url).href;
  const ref = await import("../app/(console)/lib/ref-client.ts");
  const rs = await import("../app/(console)/lib/rs-client.ts");
  let listed: Record<string, unknown> = { connection_id: "connection" };
  t.mock.module(refUrl, { namedExports: {
    ...ref,
    getConnectionSetupStatus: async () => ({
      connection_id: "connection", connector_id: "fixture", display_name: "Fixture", status: "draft",
      setup_state: "first_sync_running", setup_kind: "static_secret", pending: false, running: true,
      credential: { present: true }, run: { run_id: "reading", status: "running" },
    }),
    getRunStatus: async () => ({ status: "running", started_at: "2026-12-07T06:00:00Z", completed_at: null }),
    getRunTimeline: async () => ({ events: [], truncated: false }),
    listConnectorSummaries: async () => ({ data: [listed] }),
    getStaticSecretSetupIfAny: async () => ({
      credential_capture: { label: "Archive", sign_in: false },
      file_upload: { folder_selection: true, acquisition_methods: [{ label: "2. Add attachments", posture: "secondary" }] },
    }),
    getConnectionUploadSummary: async () => ({ saved: true, canAddFolder: false, folderNext: true, unfinishedFolder: null }),
  } });
  t.mock.module(rsUrl, { namedExports: {
    ...rs, listConnectorManifests: async () => [{ connector_id: "fixture", display_name: "Fixture", setup: { credential_capture: { required: false } } }],
  } });
  const dayUrl = new URL("../app/(console)/history/server-day.ts", import.meta.url).href;
  const day = await import("../app/(console)/history/server-day.ts");
  t.mock.module(dayUrl, { namedExports: { ...day, readPersonLanguage: async () => "en-US", readPersonZone: async () => 0 } });
  t.mock.module(new URL("../app/(console)/components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
    namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => children },
  });

  try {
    const { default: Page } = await import("../app/(console)/connect/status/[connectionId]/page.tsx");
    const { FirstSyncBody } = await import("../app/(console)/connect/status/[connectionId]/first-sync-body.tsx");
    const page = await Page({ params: Promise.resolve({ connectionId: "connection" }), searchParams: Promise.resolve({}) });
    const body = React.Children.toArray(page.props.children).find(
      (child): child is React.ReactElement<{ below: React.ReactElement<{ children: React.ReactNode }> }> =>
        React.isValidElement(child) && child.type === FirstSyncBody,
    );
    assert.ok(body);
    const row = React.Children.toArray(body.props.below.props.children)[0] as React.ReactElement<Record<string, string>>;
    assert.equal(row.props.href, "/connect/static-secret/fixture?connection_id=connection&import_step=folder");
    assert.equal(row.props.name, "Add attachments");
    assert.equal(row.props.second, "Next, when this part is done.");

    // A removed source has no folder step to go to.
    listed = { connection_id: "connection", revoked_at: "2026-12-01T00:00:00Z" };
    const removed = await Page({ params: Promise.resolve({ connectionId: "connection" }), searchParams: Promise.resolve({}) });
    const removedBody = React.Children.toArray(removed.props.children).find(
      (child): child is typeof body => React.isValidElement(child) && child.type === FirstSyncBody,
    );
    assert.equal(React.Children.toArray(removedBody?.props.below.props.children).length, 1);
  } finally {
    if (previous) Object.defineProperty(globalThis, "React", previous);
    else Reflect.deleteProperty(globalThis, "React");
  }
});
