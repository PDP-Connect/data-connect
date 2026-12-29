// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { mock, test } from "node:test";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { bannedCopyProblems } from "../../sources/add/banned-copy.ts";
import { ALL_ENTRIES, installed } from "../../sources/add/add-flow-fixtures.ts";
import {
  autoUpdateKey,
  type ConnectorAutoUpdateView,
  parseConnectorAutoUpdate,
  type SourceAutoUpdateView,
  updateWaitsForPerson,
} from "../../lib/connector-auto-update-contract.ts";
import {
  AUTO_UPDATE_SWITCH_LABEL,
  HELD_UPDATE_BUTTON,
  heldUpdateSentence,
  couldntInstallUpdate,
  mayBeCauseDetails,
  rolledBackDetails,
  skippedUpdateRow,
  updatedOn,
} from "../../lib/connector-auto-update-words.ts";
import { connectorLookupKey } from "../../lib/connector-install-presentation.ts";
import { buildPackageRows, countPackageUpdates } from "../packages/package-rows-model.ts";

const switchCalls: boolean[] = [];
let switchResult: { ok: true; enabled: boolean } | { ok: false } = { enabled: false, ok: true };

mock.module("server-only", { namedExports: {} });

const components = (async () => {
  Object.assign(globalThis, { React });
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
  Object.assign(globalThis, {
    document: dom.window.document,
    Event: dom.window.Event,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    MouseEvent: dom.window.MouseEvent,
    Node: dom.window.Node,
    self: dom.window,
    window: dom.window,
  });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  mock.module("next/navigation", {
    namedExports: { redirect: () => {}, useRouter: () => ({ refresh() {} }), usePathname: () => "/settings/data-source-updates" },
  });
  mock.module(new URL("../../sources/add/connector-install-actions.ts", import.meta.url).href, {
    namedExports: {
      setAutoUpdateAction: async (enabled: boolean) => {
        switchCalls.push(enabled);
        return switchResult;
      },
      uninstallConnectorAction: async () => ({ ok: true }),
      updateConnectorAction: async () => ({ ok: true, version: "2.0.0" }),
    },
  });
  const { AutoUpdateSwitch } = await import("./auto-update-switch.tsx");
  const { PackageTable } = await import("../packages/package-table.tsx");
  const { SourceUpdateSlot } = await import("../../sources/[connector]/source-update-section.tsx");
  const { buildSourceUpdateModel } = await import("../../sources/[connector]/source-update-view-model.ts");
  const { buildPackageDetails, PackageDetailsRows } = await import("../../sources/[connector]/source-package-details.tsx");
  return { AutoUpdateSwitch, buildPackageDetails, buildSourceUpdateModel, dom, PackageDetailsRows, PackageTable, SourceUpdateSlot };
})();

const NEW_DIGEST = "sha256:bbbb";
const date = (iso: string) => `${Number(iso.slice(8, 10))} Dec`;

function view(enabled: boolean, connectors: Record<string, Partial<SourceAutoUpdateView>> = {}): ConnectorAutoUpdateView {
  return {
    connectors: new Map(
      Object.entries(connectors).map(([key, row]) => [
        autoUpdateKey(key),
        { held: null, installFailed: null, mayBeCause: null, skipped: null, skippedDigests: row.skipped ? [row.skipped.digest] : [], updatedAt: null, updatedVersion: null, ...row },
      ])
    ),
    enabled,
  };
}

/** Amazon is installed at 1.2.3 and the catalog offers a newer release. */
function rowsFor(autoUpdate: ConnectorAutoUpdateView | null) {
  const lifecycleFor = (entry: (typeof ALL_ENTRIES)[number]) =>
    connectorLookupKey(entry.connectorKey) === "amazon"
      ? { ...installed("amazon"), catalog: { ...installed("amazon").catalog!, digest: NEW_DIGEST, version: "1.3.0" } }
      : { catalog: null, installed: null };
  const input = { autoUpdate, catalog: ALL_ENTRIES, existingConnectionCounts: {}, formatDate: date, lifecycleFor };
  return { count: countPackageUpdates(input), rows: buildPackageRows(input) };
}

async function mounted<T>(element: ReturnType<typeof createElement>, run: (container: HTMLElement) => Promise<T>) {
  const { dom } = await components;
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(element));
    return await run(container);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

test("the switch reads 'Install updates on their own', shows on, and turning it off asks the server and shows off", async () => {
  const { AutoUpdateSwitch } = await components;
  switchCalls.length = 0;
  switchResult = { enabled: false, ok: true };
  const { AutoUpdateSwitch: Shown } = await import("./auto-update-switch.tsx");
  assert.ok(
    renderToStaticMarkup(createElement(Shown, { enabled: true })).includes(
      "Updates that need you to sign in, ask for new access, stop copying something, or are a new major version wait for you."
    )
  );
  await mounted(createElement(AutoUpdateSwitch, { enabled: true }), async (container) => {
    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]');
    assert.ok(toggle);
    assert.equal(toggle.getAttribute("aria-label"), "Install updates on their own");
    assert.equal(AUTO_UPDATE_SWITCH_LABEL, "Install updates on their own");
    assert.equal(toggle.getAttribute("aria-checked"), "true");
    await act(async () => toggle.click());
    assert.deepEqual(switchCalls, [false]);
    assert.equal(toggle.getAttribute("aria-checked"), "false");
  });
});

test("a switch the server could not change stays where it was and says so", async () => {
  const { AutoUpdateSwitch } = await components;
  switchResult = { ok: false };
  await mounted(createElement(AutoUpdateSwitch, { enabled: true }), async (container) => {
    await act(async () => container.querySelector<HTMLButtonElement>('[role="switch"]')?.click());
    assert.equal(container.querySelector('[role="switch"]')?.getAttribute("aria-checked"), "true");
    assert.match(container.textContent ?? "", /Couldn’t change this setting\. Try again\./);
  });
});

test("a time the server sends that is not a time reads as no date line, never an error", () => {
  const read = (row: Record<string, unknown>) => parseConnectorAutoUpdate({ data: { connectors: { amazon: row }, enabled: true }, object: "connector_auto_update" })?.connectors.get("amazon");
  const good = "2026-12-05T09:00:00Z";
  for (const bad of [null, "", "not a time", "2026-13-45", "2026-02-30T09:00:00Z", "2026-12-05T24:00:00Z"]) {
    const row = read({
      install_failed: { at: bad, digest: NEW_DIGEST, version: "1.3.0" },
      may_be_cause: { affects_you: true, at: bad },
      skipped: { affects_you: true, at: bad, digest: NEW_DIGEST, version: "1.3.0" },
      skipped_digests: [{ digest: NEW_DIGEST }],
      updated_at: bad,
    });
    assert.deepEqual(row?.installFailed, { at: null, digest: NEW_DIGEST, version: "1.3.0" }, `install_failed at "${bad}"`);
    assert.deepEqual(row?.mayBeCause, { affectsYou: true, at: null });
    assert.deepEqual(row?.skipped, { affectsYou: true, at: null, cause: "stopped_sync", digest: NEW_DIGEST, version: "1.3.0" });
    assert.equal(row?.updatedAt, null);
    assert.deepEqual(row?.skippedDigests, [NEW_DIGEST], "the skipped release is still never offered");
  }
  const row = read({ install_failed: { at: good, digest: NEW_DIGEST, version: null }, updated_at: good });
  assert.equal(row?.installFailed?.at, good);
  assert.equal(row?.updatedAt, good);
});

test("undated update warnings survive the decoder and both package models", async () => {
  const { buildPackageDetails } = await components;
  const read = (row: Record<string, unknown>) => parseConnectorAutoUpdate({
    data: { connectors: { amazon: row }, enabled: true },
    object: "connector_auto_update",
  });
  const failed = read({ install_failed: { at: null, digest: NEW_DIGEST, version: "1.3.0" } });
  assert.equal(rowsFor(failed).rows[0]?.failedLine, "Couldn’t install the update.");
  const details = { connectorId: "amazon", formatDate: date, installed: [], sourceName: "Amazon" };
  const cause = read({ may_be_cause: { affects_you: true, at: null } });
  assert.equal(buildPackageDetails({ ...details, autoUpdate: cause }).sentence, "An update to Amazon may be the cause.");
  const outside = read({ may_be_cause: { affects_you: false, at: null } });
  assert.equal(buildPackageDetails({ ...details, autoUpdate: outside }).sentence, null);
  const skipped = read({ skipped: { affects_you: true, at: null, cause: "two_tries", digest: NEW_DIGEST, version: "1.3.0" } });
  assert.equal(rowsFor(skipped).rows[0]?.canUpdate, false);
  assert.equal(rowsFor(skipped).count, 0);
  const twoTries = "Skipped an update: the sync did not work after two tries.";
  assert.equal(rowsFor(skipped).rows[0]?.skippedLine, twoTries);
  assert.equal(buildPackageDetails({ ...details, autoUpdate: skipped }).sentence, twoTries);
});

test("unreadable held and blocked times do not erase the reason an update waits", () => {
  const good = "2026-12-05T09:00:00Z";
  const read = (at: string) => parseConnectorAutoUpdate({
    data: {
      connectors: {
        blocked: { blocked: { at } },
        held: { held: { at, digest: NEW_DIGEST, kinds: [], reason: "sign_in", version: "1.3.0" } },
      },
      enabled: true,
    },
    object: "connector_auto_update",
  });
  for (const [at, expected] of [[good, good], ["2026-02-30T09:00:00Z", null], ["2026-12-05T24:00:00Z", null]] as const) {
    const view = read(at);
    assert.ok(view);
    const held = view.connectors.get("held") ?? null;
    const blocked = view.connectors.get("blocked") ?? null;
    assert.equal(held?.held?.at, expected);
    assert.equal(blocked?.blocked?.at, expected);
    assert.equal(updateWaitsForPerson(view, held, NEW_DIGEST).waits, true);
    assert.equal(updateWaitsForPerson(view, held, "other-release").waits, false);
    assert.equal(updateWaitsForPerson(view, blocked, NEW_DIGEST).waits, true);
  }
});

test("the server’s switch answer: unset reads on, and anything unreadable reads as not known", () => {
  const read = parseConnectorAutoUpdate({ data: { connectors: {}, enabled: true }, object: "connector_auto_update" });
  assert.equal(read?.enabled, true);
  assert.equal(parseConnectorAutoUpdate({ data: {}, object: "connector_auto_update" }), null);
  assert.equal(parseConnectorAutoUpdate({ object: "other" }), null);
  assert.equal(parseConnectorAutoUpdate(null), null);
});

test("held sentence, exact words, three variants (sign-in, new kind, removed kind)", () => {
  assert.equal(
    heldUpdateSentence("Amazon", { kinds: [], reason: "sign_in" }),
    "An update for Amazon needs you: it asks you to sign in again."
  );
  assert.equal(
    heldUpdateSentence("Amazon", { kinds: ["Your order line items"], reason: "new_streams" }),
    "An update for Amazon needs you: it will copy order line items too."
  );
  assert.equal(
    heldUpdateSentence("Amazon", { kinds: ["Your order line items"], reason: "removed_streams" }),
    "An update for Amazon needs you: it stops copying order line items."
  );
  assert.equal(
    heldUpdateSentence("Amazon", { kinds: ["Your Amazon account", "Your order line items"], reason: "removed_streams" }),
    "An update for Amazon needs you: it stops copying Amazon account and order line items."
  );
  assert.equal(HELD_UPDATE_BUTTON, "Update");
});

test("a held update shows its sentence and the Update button on the source page; nothing else about it", async () => {
  const { buildSourceUpdateModel, SourceUpdateSlot } = await components;
  for (const [reason, kinds, sentence] of [
    ["sign_in", [], "An update for Claude Code needs you: it asks you to sign in again."],
    ["new_streams", ["Your coverage notes"], "An update for Claude Code needs you: it will copy coverage notes too."],
    ["removed_streams", ["Your coverage notes"], "An update for Claude Code needs you: it stops copying coverage notes."],
  ] as const) {
    const model = await buildSourceUpdateModel("claude-code", "Claude Code", async () => updateRead(view(true, {
      "claude-code": { held: { at: "2026-12-07T10:00:00Z", digest: SNAP_NEW, kinds, reason, version: "1.5.0" } },
    })));
    assert.ok(model && model !== "unavailable");
    const html = renderToStaticMarkup(createElement(SourceUpdateSlot, { demoModel: model, displayName: "Claude Code", version: null }));
    assert.ok(html.includes(sentence), `${reason}: ${html}`);
    assert.match(html, /aria-label="Update Claude Code"[^>]*>Update<\/button>/);
    assert.doesNotMatch(html, /is ready/);
  }
});

const SNAP_NEW = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
function updateRead(autoUpdate: ConnectorAutoUpdateView | null) {
  return {
    autoUpdate,
    existingSources: { byConnector: {}, truncated: false },
    snapshot: {
      catalog: [{ bindings: {}, connector_id: "claude-code", connector_key: "claude-code", digest: SNAP_NEW, latest: true, version: "1.5.0" }],
      status: [{
        activated_at: null, bindings: {}, config_digest: "sha256:c", connector_id: "claude-code", digest: "sha256:aaaa",
        entrypoint_sha256: "sha256:d", manifest_sha256: "sha256:e", provenance_sha256: "sha256:f", registry: "r", repository: "x", version: "1.4.0",
      }],
    } as never,
  };
}

test("automatic updates can be installed now and manual updates never claim to install themselves", async () => {
  const { buildSourceUpdateModel, SourceUpdateSlot } = await components;
  const on = await buildSourceUpdateModel("claude-code", "Claude Code", async () => updateRead(view(true)));
  assert.ok(on && on !== "unavailable" && on.automatic);
  const html = renderToStaticMarkup(createElement(SourceUpdateSlot, { demoModel: on, displayName: "Claude Code", version: null }));
  assert.match(html, /It installs by itself/);
  assert.match(html, /aria-label="Update Claude Code"/);
  const off = await buildSourceUpdateModel("claude-code", "Claude Code", async () => updateRead(view(false)));
  assert.ok(off && off !== "unavailable" && !off.automatic);
  assert.match(renderToStaticMarkup(createElement(SourceUpdateSlot, { demoModel: off, displayName: "Claude Code", version: null })), /An update for Claude Code is ready\./);
  const unknown = await buildSourceUpdateModel("claude-code", "Claude Code", async () => updateRead(null));
  assert.ok(unknown && unknown !== "unavailable", "when the server cannot say, the update waits for the person");
});

test("the skipped row says which case it was: it stopped the sync, or the sync did not work after two tries", async () => {
  assert.equal(skippedUpdateRow("5 Dec"), "Skipped an update from 5 Dec: it stopped the sync.");
  assert.equal(skippedUpdateRow("5 Dec", "stopped_sync"), "Skipped an update from 5 Dec: it stopped the sync.");
  assert.equal(skippedUpdateRow("5 Dec", "two_tries"), "Skipped an update from 5 Dec: the sync did not work after two tries.");
  const { PackageTable } = await components;
  const two = rowsFor(view(true, { amazon: { skipped: { affectsYou: true, at: "2026-12-05T09:00:00Z", cause: "two_tries", digest: NEW_DIGEST, version: "1.3.0" } } }));
  assert.match(renderToStaticMarkup(createElement(PackageTable, { rows: two.rows })), /the sync did not work after two tries/);
  const one = rowsFor(view(true, { amazon: { skipped: { affectsYou: true, at: "2026-12-05T09:00:00Z", cause: "stopped_sync", digest: NEW_DIGEST, version: "1.3.0" } } }));
  assert.match(renderToStaticMarkup(createElement(PackageTable, { rows: one.rows })), /it stopped the sync/);
});

test("a set of skipped releases: every one is hidden, an older skipped one does not hide a newer release", async () => {
  const { buildSourceUpdateModel } = await components;
  const auto = view(true, { "claude-code": { skipped: { affectsYou: true, at: "2026-12-05T10:00:00Z", digest: "sha256:older", version: "1.4.5" }, skippedDigests: ["sha256:older", SNAP_NEW] } });
  assert.equal(await buildSourceUpdateModel("claude-code", "Claude Code", async () => updateRead(auto)), null, "a digest in the set is not offered even when the newest skipped one is another");
  const rows = rowsFor(view(true, { amazon: { skipped: { affectsYou: true, at: "2026-12-05T09:00:00Z", digest: "sha256:older", version: "1.2.0" }, skippedDigests: ["sha256:older", NEW_DIGEST] } }));
  assert.equal(rows.count, 0);
  assert.equal(rows.rows.every((row) => !row.canUpdate), true);
});

test("a skipped release is never offered, whatever the switch says", async () => {
  const { buildSourceUpdateModel } = await components;
  for (const enabled of [true, false]) {
    const auto = view(enabled, { "claude-code": { skipped: { affectsYou: true, at: "2026-12-05T10:00:00Z", digest: SNAP_NEW, version: "1.5.0" } } });
    assert.equal(await buildSourceUpdateModel("claude-code", "Claude Code", async () => updateRead(auto)), null);
  }
  const newer = view(true, { "claude-code": { skipped: { affectsYou: true, at: "2026-12-05T10:00:00Z", digest: "sha256:older", version: "1.4.5" } } });
  const stillHeld = view(false, { "claude-code": { skipped: { affectsYou: true, at: "2026-12-05T10:00:00Z", digest: "sha256:older", version: "1.4.5" } } });
  const automatic = await buildSourceUpdateModel("claude-code", "Claude Code", async () => updateRead(newer));
  assert.ok(automatic && automatic !== "unavailable" && automatic.automatic, "a newer, unheld release installs on its own");
  assert.ok(await buildSourceUpdateModel("claude-code", "Claude Code", async () => updateRead(stillHeld)), "a different release than the skipped one is offered as usual");
});

// Two pages decide whether an update waits for the person: the Settings row and the data source's own page. Both read
// the same stored state; this reads it through each reader, in every state, and they must agree.
test("the Settings row and the data source page agree on whether an update waits for the person, in every state", async () => {
  const { buildSourceUpdateModel } = await components;
  const sourceRead = (autoUpdate: ConnectorAutoUpdateView | null) => ({
    autoUpdate,
    existingSources: { byConnector: {}, truncated: false },
    snapshot: {
      catalog: [{ bindings: {}, connector_id: "amazon", connector_key: "amazon", digest: NEW_DIGEST, latest: true, version: "1.3.0" }],
      status: [{
        activated_at: null, bindings: {}, config_digest: "sha256:c", connector_id: "amazon", digest: "sha256:aaaa",
        entrypoint_sha256: "sha256:d", manifest_sha256: "sha256:e", provenance_sha256: "sha256:f", registry: "r", repository: "x", version: "1.2.3",
      }],
    } as never,
  });
  const held = (digest: string) => ({ at: "2026-12-07T10:00:00Z", digest, kinds: [], reason: "sign_in" as const, version: "1.3.0" });
  const skipped = (digest: string) => ({ affectsYou: true, at: "2026-12-05T09:00:00Z", digest, version: "1.3.0" });
  const states: readonly (readonly [string, ConnectorAutoUpdateView | null, boolean])[] = [
    ["on, nothing held", view(true), false],
    ["off", view(false), true],
    ["not known", null, true],
    ["on, this release held", view(true, { amazon: { held: held(NEW_DIGEST) } }), true],
    ["on, an older release held", view(true, { amazon: { held: held("sha256:older") } }), false],
    ["on, blocked", view(true, { amazon: { blocked: { at: "2026-12-07T10:00:00Z" } } }), true],
    ["off, blocked", view(false, { amazon: { blocked: { at: "2026-12-07T10:00:00Z" } } }), true],
    ["on, this release skipped", view(true, { amazon: { skipped: skipped(NEW_DIGEST) } }), false],
    ["off, this release skipped", view(false, { amazon: { skipped: skipped(NEW_DIGEST) } }), false],
    ["on, an older release skipped", view(true, { amazon: { skipped: skipped("sha256:older") } }), false],
    ["off, an older release skipped", view(false, { amazon: { skipped: skipped("sha256:older") } }), true],
  ];
  for (const [name, autoUpdate, waits] of states) {
    const row = rowsFor(autoUpdate).rows.find((candidate) => candidate.connectorKey === "amazon");
    const page = await buildSourceUpdateModel("amazon", "Amazon", async () => sourceRead(autoUpdate));
    assert.equal(row?.needsYou, waits, `Settings row, ${name}`);
    assert.notEqual(page, "unavailable");
    assert.equal(page !== null, row?.canUpdate, `same Update button, ${name}`);
    assert.equal(page !== null && page !== "unavailable" && !page.automatic, waits, `data source page, ${name}`);
  }
});

test("Settings > Data source updates: held row has the sentence and Update; a self-installed one has only 'Last updated <date>'", async () => {
  const { PackageTable } = await components;
  const held = rowsFor(view(true, {
    amazon: { held: { at: "2026-12-07T10:00:00Z", digest: NEW_DIGEST, kinds: [], reason: "sign_in", version: "1.3.0" }, updatedAt: "2026-12-01T09:00:00Z" },
  }));
  assert.equal(held.count, 1);
  const heldHtml = renderToStaticMarkup(createElement(PackageTable, { rows: held.rows }));
  assert.match(heldHtml, /An update for Amazon needs you: it asks you to sign in again\./);
  assert.match(heldHtml, /aria-label="Update Amazon"[^>]*>Update<\/button>/);
  assert.match(heldHtml, /Last updated 1 Dec/);

  const selfInstalled = rowsFor(view(true, { amazon: { updatedAt: "2026-12-07T09:00:00Z", updatedVersion: "1.2.3" } }));
  assert.equal(selfInstalled.count, 0, "an update that installs on its own is not counted as waiting for the person");
  const html = renderToStaticMarkup(createElement(PackageTable, { rows: selfInstalled.rows }));
  assert.match(html, /Last updated 7 Dec/);
  assert.doesNotMatch(html, /needs you|Skipped an update|is ready/);
  assert.deepEqual(bannedCopyProblems(html, { allowWords: ["package", "version number"] }), []);
});

test("Settings: a rolled-back release reads 'Skipped an update from <date>: it stopped the sync.' and is not offered", async () => {
  const { PackageTable } = await components;
  const { count, rows } = rowsFor(view(true, { amazon: { skipped: { affectsYou: true, at: "2026-12-05T09:00:00Z", digest: NEW_DIGEST, version: "1.3.0" } } }));
  assert.equal(count, 0);
  assert.equal(rows.find((row) => row.connectorKey === "amazon")?.canUpdate, false);
  const html = renderToStaticMarkup(createElement(PackageTable, { rows }));
  assert.ok(html.includes("Skipped an update from 5 Dec: it stopped the sync."));
  assert.equal(skippedUpdateRow("5 Dec"), "Skipped an update from 5 Dec: it stopped the sync.");
  assert.doesNotMatch(html, />Update</);
});

test("held sentence for different access, a new major version, and the rarer reasons", () => {
  assert.equal(
    heldUpdateSentence("Amazon", { kinds: [], reason: "permissions" }),
    "An update for Amazon needs you: it asks for different access to your Amazon account."
  );
  assert.equal(
    heldUpdateSentence("Amazon", { kinds: [], reason: "unknown" }),
    "An update for Amazon needs you: it has a change DataConnect can’t check on its own."
  );
  for (const [reason, ending] of [
    ["new_major_version", "is a new major version"],
    ["different_publisher", "comes from a different publisher or names a different source"],
    ["renames_records", "would store records you already have a second time"],
  ] as const) {
    assert.equal(heldUpdateSentence("Amazon", { kinds: [], reason }), `An update for Amazon needs you: it ${ending}.`);
  }
});

test("Settings: a failed automatic install says so beside Update, and the line is gone once the server clears it", async () => {
  const { PackageTable } = await components;
  const failed = rowsFor(view(true, { amazon: { installFailed: { at: "2026-12-06T09:00:00Z", digest: NEW_DIGEST, version: "1.3.0" } } }));
  assert.equal(failed.rows.find((row) => row.connectorKey === "amazon")?.failedLine, "Couldn’t install the update from 6 Dec.");
  assert.equal(couldntInstallUpdate("6 Dec"), "Couldn’t install the update from 6 Dec.");
  const shown = renderToStaticMarkup(createElement(PackageTable, { rows: failed.rows }));
  assert.ok(shown.includes("Couldn’t install the update from 6 Dec."), shown);
  assert.match(shown, /aria-label="Update Amazon"[^>]*>Update<\/button>/);
  // The server drops install_failed once that version or a newer one installs; the row then has no line.
  const cleared = rowsFor(view(true, { amazon: { updatedAt: "2026-12-07T09:00:00Z" } }));
  assert.equal(cleared.rows.find((row) => row.connectorKey === "amazon")?.failedLine, null);
  assert.doesNotMatch(renderToStaticMarkup(createElement(PackageTable, { rows: cleared.rows })), /Couldn’t install/);
  const parsed = parseConnectorAutoUpdate({
    data: { connectors: { amazon: { install_failed: { at: "2026-12-06T09:00:00Z", digest: NEW_DIGEST, version: "1.3.0" } } }, enabled: true },
    object: "connector_auto_update",
  });
  assert.equal(parsed?.connectors.get("amazon")?.installFailed?.version, "1.3.0");
});

test("with the switch off, every update waits for the person, as before", () => {
  const off = rowsFor(view(false));
  assert.equal(off.count, 1);
  assert.equal(rowsFor(null).count, 1);
});

const STATUS = [{ connector_id: "amazon", version: "1.2.3" }] as never;
const detailsInput = (auto: Partial<SourceAutoUpdateView> | null) => ({
  autoUpdate: view(true, auto ? { amazon: auto } : {}),
  connectorId: "amazon",
  formatDate: date,
  installed: STATUS,
  sourceName: "Amazon",
});

test("technical details: version and date after a self-installed update, and no sentence about the update", async () => {
  const { buildPackageDetails, PackageDetailsRows } = await components;
  const result = buildPackageDetails(detailsInput({ updatedAt: "2026-12-07T09:00:00Z", updatedVersion: "1.2.3" }));
  assert.deepEqual(result, { sentence: null, updatedLine: "Last updated 7 Dec", version: "1.2.3" });
  const html = renderToStaticMarkup(createElement(PackageDetailsRows, { details: result }));
  assert.match(html, /1\.2\.3/);
  assert.match(html, /Last updated 7 Dec/);
  assert.doesNotMatch(html, /update to|stopped its sync|may be the cause/i);
});

test("rolled back and the next sync works: Details gets the one sentence, from the constant", async () => {
  const { buildPackageDetails, PackageDetailsRows } = await components;
  const result = buildPackageDetails(detailsInput({ skipped: { affectsYou: true, at: "2026-12-05T09:00:00Z", digest: NEW_DIGEST, version: "1.3.0" }, updatedAt: "2026-12-06T09:00:00Z" }));
  const expected = "An update to Amazon on 5 Dec stopped its sync, so DataConnect went back to the version that worked. Your records are kept.";
  assert.equal(rolledBackDetails("Amazon", "5 Dec"), expected);
  assert.equal(result.sentence, rolledBackDetails("Amazon", "5 Dec"));
  const html = renderToStaticMarkup(createElement(PackageDetailsRows, { details: result }));
  assert.ok(html.includes(expected));
  assert.equal((html.match(/stopped its sync/g) ?? []).length, 1);
});

test("rolled back and the sync still fails: not the update, so Details says nothing about it", async () => {
  const { buildPackageDetails, PackageDetailsRows } = await components;
  // The server clears the skip marker and records nothing else in this case.
  const result = buildPackageDetails(detailsInput({ updatedAt: "2026-12-06T09:00:00Z" }));
  assert.equal(result.sentence, null);
  const html = renderToStaticMarkup(createElement(PackageDetailsRows, { details: result }));
  assert.doesNotMatch(html, /stopped its sync|may be the cause|went back/);
});

test("could not go back: Details says the update may be the cause", async () => {
  const { buildPackageDetails, PackageDetailsRows } = await components;
  const result = buildPackageDetails(detailsInput({ mayBeCause: { affectsYou: true, at: "2026-12-05T09:00:00Z" } }));
  assert.equal(mayBeCauseDetails("Amazon", "5 Dec"), "An update to Amazon on 5 Dec may be the cause.");
  assert.equal(result.sentence, "An update to Amazon on 5 Dec may be the cause.");
  assert.ok(renderToStaticMarkup(createElement(PackageDetailsRows, { details: result })).includes("An update to Amazon on 5 Dec may be the cause."));
});

test("on a shared server a person whose sync did not stop is not told that a sync stopped", async () => {
  const { buildPackageDetails, PackageDetailsRows } = await components;
  for (const other of [
    detailsInput({ skipped: { affectsYou: false, at: "2026-12-05T09:00:00Z", digest: NEW_DIGEST, version: "1.3.0" }, updatedAt: "2026-12-06T09:00:00Z" }),
    detailsInput({ mayBeCause: { affectsYou: false, at: "2026-12-05T09:00:00Z" } }),
  ]) {
    const result = buildPackageDetails(other);
    assert.equal(result.sentence, null);
    assert.doesNotMatch(renderToStaticMarkup(createElement(PackageDetailsRows, { details: result })), /stopped its sync|may be the cause|went back/);
  }
});

test("the server’s answer carries only whether the stopped sync was the caller’s own", () => {
  const parse = (affects: unknown) => parseConnectorAutoUpdate({
    object: "connector_auto_update",
    data: { enabled: true, connectors: { amazon: {
      skipped: { at: "2026-12-05T09:00:00Z", digest: NEW_DIGEST, version: "1.3.0", ...(affects === undefined ? {} : { affects_you: affects }) },
      may_be_cause: { at: "2026-12-05T09:00:00Z", ...(affects === undefined ? {} : { affects_you: affects }) },
    } } },
  })?.connectors.get(autoUpdateKey("amazon"));
  assert.equal(parse(true)?.skipped?.affectsYou, true);
  assert.equal(parse(true)?.mayBeCause?.affectsYou, true);
  assert.equal(parse(false)?.skipped?.affectsYou, false);
  assert.equal(parse(undefined)?.skipped?.affectsYou, false, "a server that does not say is not read as yes");
  assert.equal(parse("yes")?.mayBeCause?.affectsYou, false);
});

test("the words module is the only place these sentences are written", async () => {
  const { readFile, readdir } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const root = new URL("../../", import.meta.url).pathname;
  const hits: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name) && !path.endsWith("connector-auto-update-words.ts")) {
        const text = (await readFile(path, "utf8")).split("\n").filter((line) => !/^\s*(\/\/|\/?\*)/.test(line)).join("\n");
        if (/["'`][^"'`\n]*(went back to the version that worked|may be the cause\.|needs you: it|Install updates on their own)/.test(text)) hits.push(path);
      }
    }
  };
  await walk(root);
  assert.deepEqual(hits, []);
  assert.equal(updatedOn("7 Dec"), "Last updated 7 Dec");
});
