// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";

test("the import page only sends a person to a folder link that the source's page shows", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "React");
  Object.assign(globalThis, { React });
  t.mock.module("server-only", { namedExports: {} });
  const refUrl = new URL("../app/(console)/lib/ref-client.ts", import.meta.url).href;
  const ref = await import("../app/(console)/lib/ref-client.ts");
  let capture: Record<string, unknown> = {};
  let listed: Record<string, unknown>[] = [];
  t.mock.module(refUrl, { namedExports: {
    ...ref,
    getStaticSecretSetup: async () => ({
      connector_id: "fixture", display_name: "Fixture", deployment_readiness: { state: "ready", blockers: [] },
      credential_capture: { label: "Archive", kind: "secret_bundle", fields: [], ...capture },
      file_upload: { folder_selection: true, acquisition_methods: [] },
    }),
    listConnectorSummaries: async () => ({ data: listed }),
  } });
  t.mock.module(new URL("../app/(console)/sources/add/service-context.ts", import.meta.url).href, {
    namedExports: { loadServiceContext: async () => ({ accounts: [], displayName: "Fixture" }) },
  });
  t.mock.module(new URL("../app/(console)/components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
    namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => children },
  });

  try {
    const { default: Page } = await import("../app/(console)/connect/static-secret/[connectorId]/page.tsx");
    const linked = async (connectionId?: string) => {
      const page = await Page({ params: Promise.resolve({ connectorId: "fixture" }), searchParams: Promise.resolve(connectionId ? { connection_id: connectionId } : {}) });
      const form = page.props.children.props.fileUploadForm(null, null) as React.ReactElement<{ linkedFromSource: boolean }>;
      return form.props.linkedFromSource;
    };
    capture = { required: false, sign_in: false };
    assert.equal(await linked(), true, "a source not made yet");
    listed = [{ connection_id: "kept" }];
    assert.equal(await linked("kept"), true);
    assert.equal(await linked("unread"), false);
    for (const state of [{ source_binding_kind: "provider_auth_account" }, { revoked_at: "2026-12-01T00:00:00Z" }, { source_visibility: "setup_failed" }]) {
      listed = [{ connection_id: "kept", ...state }];
      assert.equal(await linked("kept"), false, JSON.stringify(state));
    }
    capture = { required: false, sign_in: true };
    assert.equal(await linked(), false, "a key that signs in is not an extra");
  } finally {
    if (previous) Object.defineProperty(globalThis, "React", previous);
    else Reflect.deleteProperty(globalThis, "React");
  }
});
