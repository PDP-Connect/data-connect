// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { createElement, Suspense } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ConnectorUpdatesRead } from "../connector-updates-read.ts";
import { parseConnectorAutoUpdate } from "../../lib/connector-auto-update-contract.ts";
import type { ConnectorInstallSnapshot } from "../../lib/connector-install-contract.ts";
import { buildSourceUpdateModel } from "./source-update-view-model.ts";

Object.assign(globalThis, { React });

mock.module("next/navigation", {
  namedExports: {
    usePathname: () => "/data-sources",
    useRouter: () => ({ refresh() {} }),
  },
});
mock.module(new URL("../add/connector-install-actions.ts", import.meta.url).href, {
  namedExports: { updateConnectorAction: async () => ({ ok: true }) },
});
const sourceUpdateSection = import("./source-update-section.tsx").then(({ SourceUpdateSlot }) => SourceUpdateSlot);

const SNAPSHOT: ConnectorInstallSnapshot = {
  catalog: [{
    bindings: {},
    connector_id: "claude_code",
    connector_key: "claude-code",
    digest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    latest: true,
    version: "1.5.0",
  }],
  status: [{
    activated_at: null,
    bindings: {},
    config_digest: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    connector_id: "claude-code",
    digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    entrypoint_sha256: "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    manifest_sha256: "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    provenance_sha256: "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
    registry: "https://registry.example.test",
    repository: "https://example.test/claude-code",
    version: "1.4.0",
  }],
};

function updateRead(overrides: Partial<ConnectorUpdatesRead> = {}): ConnectorUpdatesRead {
  return {
    existingSources: {
      byConnector: {
        "claude-code": [
          { displayName: "Claude Code workstation" },
          { displayName: "Claude Code personal" },
          { displayName: "Claude Code work" },
        ],
      },
      truncated: false,
    },
    snapshot: SNAPSHOT,
    ...overrides,
  };
}

test("the update read uses connector identity and names only other data sources", async () => {
  const model = await buildSourceUpdateModel("claude_code", "Claude Code workstation", async () => updateRead());
  assert.deepEqual(model, {
    confirmed: true,
    connectorKey: "claude-code",
    currentVersion: "1.4.0",
    held: null,
    otherSources: ["Claude Code personal", "Claude Code work"],
    targetDigest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    targetVersion: "1.5.0",
  });
});

test("unavailable registrations keep a single observed package's update", async () => {
  const [catalog] = SNAPSHOT.catalog;
  const [status] = SNAPSHOT.status;
  assert.ok(catalog && status);
  const snapshot = {
    ...SNAPSHOT,
    catalog: [{ ...catalog, connector_id: "sample-tool", connector_key: "sample-tool" }],
    status: [{ ...status, connector_id: "sample-tool" }],
  };
  const model = await buildSourceUpdateModel("sample-tool", "Sample", async () =>
    updateRead({ snapshot, registrationUnavailable: true }));
  assert.ok(model && model !== "unavailable");
  assert.equal(model.targetVersion, catalog.version);
});

test("unavailable registrations report ambiguous catalog families as unread", async () => {
  const [catalog] = SNAPSHOT.catalog;
  const [status] = SNAPSHOT.status;
  assert.ok(catalog && status);
  const snapshot = {
    ...SNAPSHOT,
    catalog: [{ ...catalog, connector_id: "sample-tool", connector_key: "sample-tool" },
      { ...catalog, connector_id: "sample_tool", connector_key: "sample_tool" }],
    status: [{ ...status, connector_id: "sample-tool" }],
  };
  assert.equal(await buildSourceUpdateModel("sample-tool", "Sample", async () =>
    updateRead({ snapshot, registrationUnavailable: true })), "unavailable");
});

test("with automatic updates on, only a hold on the current target is shown as needing you", async () => {
  const SourceUpdateSlot = await sourceUpdateSection;
  const target = SNAPSHOT.catalog[0];
  assert.ok(target);
  const held = { at: "2026-12-07T00:00:00Z", digest: target.digest, kinds: [], reason: "sign_in", version: target.version };
  const buildWithHold = (digest: string) => buildSourceUpdateModel("claude_code", "Claude Code workstation", async () => updateRead({
    autoUpdate: parseConnectorAutoUpdate({
      object: "connector_auto_update",
      data: { connectors: { "claude-code": { held: { ...held, digest } } }, enabled: true },
    }),
  }));
  const model = await buildWithHold(held.digest);
  assert.ok(model && model !== "unavailable");
  assert.deepEqual(model.held, held);
  const html = renderToStaticMarkup(createElement(SourceUpdateSlot, {
    demoModel: model,
    displayName: "Claude Code workstation",
    version: "1.4.0",
  }));
  assert.match(html, /An update for Claude Code workstation needs you: it asks you to sign in again\./);
  assert.match(html, /aria-label="Update Claude Code workstation"/);
  assert.doesNotMatch(html, /is ready\./);
  const current = SNAPSHOT.status[0];
  assert.ok(current);
  const automatic = await buildWithHold(current.digest);
  assert.ok(automatic && automatic !== "unavailable");
  const ready = renderToStaticMarkup(createElement(SourceUpdateSlot, { demoModel: automatic, displayName: "Northwind", version: null }));
  assert.match(ready, /An update for Northwind is ready. It installs by itself. You can also update now./);
  assert.match(ready, /aria-label="Update Northwind"/);
  assert.doesNotMatch(ready, /needs you|sign in/);
});

test("a blocked automatic update keeps the Update section visible", async () => {
  const SourceUpdateSlot = await sourceUpdateSection;
  const model = await buildSourceUpdateModel("claude_code", "Northwind", async () => updateRead({
    autoUpdate: parseConnectorAutoUpdate({
      object: "connector_auto_update",
      data: { enabled: true, connectors: { "claude-code": { blocked: { at: "2026-12-08T00:00:00Z" } } } },
    }),
  }));
  assert.ok(model && model !== "unavailable" && model.blocked);
  assert.equal(model.targetDigest, SNAPSHOT.catalog[0]?.digest);
  const html = renderToStaticMarkup(createElement(SourceUpdateSlot, { demoModel: model, displayName: "Northwind", version: "1.4.0" }));
  assert.match(html, /Review it before updating/);
  assert.match(html, /aria-label="Update Northwind"/);
});

test("a blocked source with no newer release says nothing: there is nothing to review or press", async () => {
  const blocked = parseConnectorAutoUpdate({
    object: "connector_auto_update",
    data: { enabled: true, connectors: { "claude-code": { blocked: { at: "2026-12-08T00:00:00Z" } } } },
  });
  // No catalog read at all, and a catalog whose newest release is the one already installed.
  assert.equal(await buildSourceUpdateModel("claude_code", "Northwind", async () => updateRead({ autoUpdate: blocked, snapshot: null })), null);
  const current = SNAPSHOT.status[0];
  assert.ok(current);
  const sameRelease = { ...SNAPSHOT, catalog: SNAPSHOT.catalog.map((entry) => ({ ...entry, digest: current.digest })) };
  assert.equal(await buildSourceUpdateModel("claude_code", "Northwind", async () => updateRead({ autoUpdate: blocked, snapshot: sameRelease })), null);
});

test("an incomplete account list cannot hide an offer, but ambiguous, blocked and current releases have none", async () => {
  const catalogEntry = SNAPSHOT.catalog[0];
  const installedEntry = SNAPSHOT.status[0];
  assert.ok(catalogEntry);
  assert.ok(installedEntry);

  assert.equal(await buildSourceUpdateModel("claude-code", "Current", async () => { throw Object.assign(new Error("offline"), { name: "ReferenceServerUnreachableError" }); }), "unavailable");
  const partial = await buildSourceUpdateModel("claude-code", "Current", async () => updateRead({
    existingSources: { byConnector: {}, truncated: true },
  }));
  assert.ok(partial && partial !== "unavailable");
  assert.equal(partial.targetDigest, catalogEntry.digest);
  assert.equal(await buildSourceUpdateModel("claude-code", "Current", async () => updateRead({
    snapshot: { ...SNAPSHOT, catalog: [{ ...catalogEntry, bindings: { browser: { available: false } } }] },
  })), null);
  assert.equal(await buildSourceUpdateModel("claude-code", "Current", async () => updateRead({
    snapshot: { ...SNAPSHOT, catalog: [], catalogUnavailableReason: "registry_unreachable" },
  })), "unavailable");
  assert.equal(await buildSourceUpdateModel("claude-code", "Current", async () => updateRead({ snapshot: null })), null);
  assert.equal(await buildSourceUpdateModel("other", "Current", async () => updateRead()), null);
  assert.equal(await buildSourceUpdateModel("claude-code", "Current", async () => updateRead({
    snapshot: {
      ...SNAPSHOT,
      catalog: [...SNAPSHOT.catalog, {
        ...catalogEntry,
        connector_id: "claude-code",
        digest: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      }],
    },
  })), null);
  assert.equal(await buildSourceUpdateModel("claude-code", "Current", async () => updateRead({
    snapshot: { ...SNAPSHOT, status: [{ ...installedEntry, digest: catalogEntry.digest }] },
  })), null);
});

test("Update is outlined and the shared-source copy names both other sources", async () => {
  const SourceUpdateSlot = await sourceUpdateSection;
  const html = renderToStaticMarkup(createElement(SourceUpdateSlot, {
    demoModel: {
      confirmed: true,
      connectorKey: "claude-code",
      currentVersion: "1.4.0",
      otherSources: ["Claude Code personal", "Claude Code work"],
      targetDigest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      targetVersion: "1.5.0",
    },
    displayName: "Claude Code workstation",
    version: "1.4.0",
  }));
  assert.match(html, /An update for Claude Code workstation is ready\./);
  assert.match(html, /It also updates Claude Code personal and Claude Code work\./);
  assert.match(html, /<button[^>]*aria-label="Update Claude Code workstation"[^>]*class="[^"]*pdpp-btn--ghost[^"]*"[^>]*>Update<\/button>/);
});

test("a failed update check points to Settings without promising an update", async () => {
  const SourceUpdateSlot = await sourceUpdateSection;
  const model = await buildSourceUpdateModel("claude-code", "Current", async () => { throw Object.assign(new Error("offline"), { name: "ReferenceServerUnreachableError" }); });
  const html = renderToStaticMarkup(createElement(SourceUpdateSlot, {
    demoModel: model,
    displayName: "Claude Code",
    version: "1.4.0",
  }));
  // DIRECTION.md, one data source Version: the version line must not claim newness without proof.
  assert.match(html, /Couldn’t check for updates/);
  assert.match(html, /href="\/settings\/data-source-updates"[^>]*>Data source updates<\/a>/);
  assert.doesNotMatch(html, /reload|refresh|Could not check/i);
  assert.doesNotMatch(html, /newest/);
  assert.doesNotMatch(html, /Version 1\.5\.0 is ready/);
});

test("an update read that never resolves leaves the version fallback visible", async () => {
  const SourceUpdateSlot = await sourceUpdateSection;
  const never = new Promise<null>(() => {});
  const html = renderToStaticMarkup(createElement(Suspense, {
    fallback: null,
  }, createElement(SourceUpdateSlot, {
    demoModel: null,
    displayName: "Claude Code",
    updates: never,
    version: "1.4.0",
  })));
  // DIRECTION.md, one data source Version: an unresolved update check cannot prove newness.
  assert.doesNotMatch(html, /Could not check for data source updates/);
  assert.doesNotMatch(html, /newest/);
  assert.doesNotMatch(html, /Update 1\.5\.0/);
});

test("the page names this data source by the shared rule, so it is never listed among the others", async () => {
  // Round 3 brief item 2: the shared reader names each existing source with `connectionDisplayName`.
  // The page must compare with the same name, or a connection saved as its key ("reddit")
  // fails to match "Reddit" and is listed as another data source.
  const { readFile } = await import("node:fs/promises");
  const page = await readFile(new URL("./source-page.tsx", import.meta.url), "utf8");
  assert.match(
    page,
    /buildSourceUpdateModel\(\s*model\.connectorId,\s*connectionDisplayName\(model\.source\.display_name, model\.source\.connector_display_name, model\.source\.connector_id\),/
  );
  const model = await buildSourceUpdateModel("claude_code", "Claude Code", async () =>
    updateRead({
      existingSources: { byConnector: { "claude-code": [{ displayName: "Claude Code" }, { displayName: "Work laptop" }] }, truncated: false },
    })
  );
  assert.ok(model && model !== "unavailable");
  assert.deepEqual(model.otherSources, ["Work laptop"]);
});

test("when the last sync could not run because of the connector, an available update is offered as the possible fix, from the same read", async () => {
  const SourceUpdateSlot = await sourceUpdateSection;
  const model = await buildSourceUpdateModel("claude-code", "Claude Code workstation", async () => updateRead());
  const html = renderToStaticMarkup(createElement(SourceUpdateSlot, { demoModel: model, displayName: "Northwind", mayFix: true, version: null }));
  assert.match(html, /An update for Northwind is available and may fix this\./);
  assert.doesNotMatch(html, /is ready\./);
  assert.match(html, /aria-label="Update Northwind"[^>]*>Update Northwind<\/button>/);
});

test("with no update available, or no way to check, the page promises no fix and offers no update", async () => {
  const SourceUpdateSlot = await sourceUpdateSection;
  const none = await buildSourceUpdateModel("claude-code", "Current", async () => updateRead({ snapshot: null }));
  assert.equal(none, null);
  const noneHtml = renderToStaticMarkup(createElement(SourceUpdateSlot, { demoModel: none, displayName: "Northwind", mayFix: true, version: null }));
  assert.doesNotMatch(noneHtml, /may fix|Update Northwind/);
  const unavailable = await buildSourceUpdateModel("claude-code", "Current", async () => { throw Object.assign(new Error("offline"), { name: "ReferenceServerUnreachableError" }); });
  const unavailableHtml = renderToStaticMarkup(createElement(SourceUpdateSlot, { demoModel: unavailable, displayName: "Northwind", mayFix: true, version: null }));
  assert.doesNotMatch(unavailableHtml, /may fix|Update Northwind/);
});

test("an offer read from a kept catalog says the newest version is not confirmed, and never says ready", async () => {
  const SourceUpdateSlot = await sourceUpdateSection;
  const kept = await buildSourceUpdateModel("claude-code", "Claude Code workstation", async () =>
    updateRead({ snapshot: { ...SNAPSHOT, catalogNotFresh: { fetchedAt: "2026-12-01T00:00:00Z" } } })
  );
  assert.ok(kept && kept !== "unavailable");
  assert.equal(kept.confirmed, false);
  for (const mayFix of [false, true]) {
    const html = renderToStaticMarkup(createElement(SourceUpdateSlot, { demoModel: kept, displayName: "Northwind", mayFix, version: null }));
    assert.match(html, /could not confirm the newest update for Northwind/);
    assert.doesNotMatch(html, /1\.5\.0|version/i, "this page says no version numbers");
    assert.match(html, /checks again before updating/);
    assert.doesNotMatch(html, /is ready|available and may fix this/);
  }
});

test("an offer read from a fresh catalog is ready and is confirmed", async () => {
  const SourceUpdateSlot = await sourceUpdateSection;
  const fresh = await buildSourceUpdateModel("claude-code", "Claude Code workstation", async () => updateRead());
  assert.ok(fresh && fresh !== "unavailable");
  assert.equal(fresh.confirmed, true);
  const html = renderToStaticMarkup(createElement(SourceUpdateSlot, { demoModel: fresh, displayName: "Northwind", version: null }));
  assert.match(html, /An update for Northwind is ready\./);
  assert.doesNotMatch(html, /could not confirm/);
});

test("a kept offer still explains why that release needs the person", async () => {
  const SourceUpdateSlot = await sourceUpdateSection;
  const target = SNAPSHOT.catalog[0]!;
  const model = await buildSourceUpdateModel("claude-code", "Northwind", async () => updateRead({
    snapshot: { ...SNAPSHOT, catalogNotFresh: { fetchedAt: null } },
    autoUpdate: parseConnectorAutoUpdate({ object: "connector_auto_update", data: { enabled: true, connectors: {
      "claude-code": { held: { digest: target.digest, reason: "renames_records" } },
    } } }),
  }));
  const html = renderToStaticMarkup(createElement(SourceUpdateSlot, { demoModel: model, displayName: "Northwind", version: null }));
  assert.match(html, /would store records you already have a second time/);
  assert.match(html, /checks again before updating/);
  assert.doesNotMatch(html, /is ready|installs by itself/);
  assert.match(html, /aria-label="Update Northwind"/);
});

test("a missing catalog says nothing for a source without an installed package", async () => {
  const offline = { ...SNAPSHOT, catalog: [], catalogUnavailableReason: "registry_unreachable" as const };
  assert.equal(await buildSourceUpdateModel("file-source", "Files", async () => updateRead({ snapshot: offline })), null);
  assert.equal(await buildSourceUpdateModel("local-device", "My device", async () => updateRead({
    snapshot: { ...offline, status: [] },
  })), null);
  assert.equal(await buildSourceUpdateModel("file-source", "Files", async () => updateRead({
    snapshot: { ...offline, statusUnavailable: true },
  })), "unavailable", "a missing status cannot prove that no package is installed");
});

test("a kept release blocked for review gives the Settings reason without promising it is current", async () => {
  const SourceUpdateSlot = await sourceUpdateSection;
  const model = await buildSourceUpdateModel("claude-code", "Northwind", async () => updateRead({
    snapshot: { ...SNAPSHOT, catalogNotFresh: { fetchedAt: null } },
    autoUpdate: parseConnectorAutoUpdate({ object: "connector_auto_update", data: { enabled: true, connectors: {
      "claude-code": { blocked: { at: "2026-12-08T00:00:00Z" } },
    } } }),
  }));
  const html = renderToStaticMarkup(createElement(SourceUpdateSlot, { demoModel: model, displayName: "Northwind", version: null }));
  assert.match(html, /This update couldn’t finish automatically. Review it before updating./);
  assert.match(html, /checks again before updating/);
  assert.doesNotMatch(html, /is ready|installs by itself/);
});
