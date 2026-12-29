// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { mock } from "node:test";
import * as navigation from "next/navigation";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ALL_ENTRIES, installed, notInstalled } from "../../sources/add/add-flow-fixtures.ts";
import { bannedCopyProblems } from "../../sources/add/banned-copy.ts";
import { parseConnectorUpdateBatch } from "../../lib/connector-install-contract.ts";
import { connectorLookupKey } from "../../lib/connector-install-presentation.ts";
import { updatedOn } from "../../lib/connector-auto-update-words.ts";
import { buildPackageRows, canUpdateInBulk } from "./package-rows-model.ts";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => ({ refresh() {}, replace() {}, push() {} }) } });

const tableModule = import("./package-table.tsx");

const lifecycles: Record<string, ReturnType<typeof installed>> = {
  amazon: installed("amazon"),
  chase: { ...installed("chase"), catalog: { bindings: {}, connector_id: "chase", connector_key: "chase", digest: "sha256:bbbb", latest: true, version: "1.3.0" } as never },
  ynab: notInstalled("ynab"),
};
const packageInput = {
  catalog: ALL_ENTRIES,
  existingConnectionCounts: { amazon: 1 },
  lifecycleFor: (entry: (typeof ALL_ENTRIES)[number]) =>
    lifecycles[connectorLookupKey(entry.connectorKey)] ?? { catalog: null, installed: null },
};
const rows = buildPackageRows(packageInput);

// Design "Data source packages": a plain table; Update when there is one, Uninstall when nothing uses it.
test("rows are the services with a package on this computer, A to Z", () => {
  assert.deepEqual(rows.map((row) => row.displayName), ["Amazon", "Chase"]);
});

test("the updates line says when it was last updated, beside the Update button", () => {
  assert.equal(updatedOn("Dec 10"), "Last updated Dec 10");
});

test("Update shows only when a newer version exists; Uninstall only when no data source uses the package", () => {
  const amazon = rows.find((row) => row.connectorKey === "amazon");
  const chase = rows.find((row) => row.connectorKey === "chase");
  assert.equal(amazon?.updateTo, null);
  assert.equal(amazon?.canUninstall, false);
  assert.equal(chase?.updateTo, "1.3.0");
  assert.equal(chase?.updateDigest, "sha256:bbbb", "the row carries the release it shows");
  assert.equal(amazon?.updateDigest, null);
  assert.equal(chase?.canUninstall, true);
});

// Design banned list 2: package, version, update, uninstall (and version numbers) are allowed on this page only.
test("closed package rows show update and version while uninstall stays in the details", async () => {
  const { PackageTable } = await tableModule;
  const html = renderToStaticMarkup(createElement(PackageTable, { rows }));
  assert.deepEqual(bannedCopyProblems(html, { allowWords: ["package", "version number"] }), []);
  assert.match(html, />Update</);
  assert.doesNotMatch(html, />Uninstall</);
  assert.match(html, /1\.2\.3 → 1\.3\.0/);
  assert.doesNotMatch(html, /1 account uses it/);
  assert.equal((html.match(/aria-expanded="false"/g) ?? []).length, rows.length);
  const empty = renderToStaticMarkup(createElement(PackageTable, { rows: [] }));
  assert.deepEqual(bannedCopyProblems(empty, { allowWords: ["package"] }), []);
});

// Design "Data source packages": the same server actions as today move here.
test("Update all excludes held and blocked rows without removing their individual Update buttons", async () => {
  const { PackageTable } = await tableModule;
  const base = buildPackageRows({ ...packageInput, autoUpdate: { enabled: true, connectors: new Map() } })
    .find((row) => row.connectorKey === "chase");
  assert.ok(base);
  const held = { ...base, connectorKey: "held", displayName: "Held", held: {
    at: "2026-12-08T00:00:00Z", digest: "sha256:held", version: "1.3.0", kinds: [], reason: "sign_in" as const,
  } };
  const blocked = { ...base, connectorKey: "blocked", displayName: "Blocked", blocked: true };
  const html = renderToStaticMarkup(createElement(PackageTable, { rows: [base, held, blocked] }));
  assert.doesNotMatch(html, />Update all</);
  assert.match(html, /aria-label="Update Held"/);
  assert.match(html, /aria-label="Update Blocked"/);
});

test("an unreadable automatic update status excludes rows from Update all without hiding individual updates", async () => {
  const { PackageTable } = await tableModule;
  const chase = (autoUpdate: Parameters<typeof buildPackageRows>[0]["autoUpdate"]) => {
    const row = buildPackageRows({ ...packageInput, autoUpdate }).find((item) => item.connectorKey === "chase");
    assert.ok(row);
    return row;
  };
  const unknown = chase(null);
  const known = chase({ enabled: false, connectors: new Map() });
  assert.equal(unknown.canUpdate, true);
  assert.equal(canUpdateInBulk(unknown), false);
  assert.equal(canUpdateInBulk(known), true, "known-off is not an unreadable status");
  const rowsFor = (row: typeof known) => [row, { ...row, connectorKey: "another", displayName: "Another" }];
  assert.doesNotMatch(renderToStaticMarkup(createElement(PackageTable, { rows: rowsFor(unknown) })), />Update all</);
  assert.match(renderToStaticMarkup(createElement(PackageTable, { rows: rowsFor(known) })), />Update all</);
});

test("the automatic install failure line belongs only to the currently offered digest", () => {
  const failed = (digest: string) => buildPackageRows({
    ...packageInput,
    formatDate: () => "8 Dec",
    autoUpdate: { enabled: true, connectors: new Map([["chase", {
      held: null, installFailed: { at: "2026-12-08T00:00:00Z", digest, version: "1.3.0" },
      mayBeCause: null, skipped: null, skippedDigests: [], updatedAt: null, updatedVersion: null,
    }]]) },
  }).find((row) => row.connectorKey === "chase");
  assert.equal(failed("sha256:older")?.failedLine, null);
  assert.match(failed("sha256:bbbb")?.failedLine ?? "", /8 Dec/);
});

test("a blocked package with no newer release is not asked for review and is not counted as needing you", () => {
  const blockedAuto = { held: null, installFailed: null, mayBeCause: null, skipped: null, skippedDigests: [], updatedAt: null, updatedVersion: null, blocked: { at: "2026-12-08T00:00:00Z" } };
  const rowFor = (current: boolean) => buildPackageRows({
    ...packageInput,
    autoUpdate: { enabled: true, connectors: new Map([["chase", blockedAuto as never]]) },
    lifecycleFor: (entry) => {
      const lifecycle = lifecycles[entry.connectorKey] ?? null;
      return current && entry.connectorKey === "chase" && lifecycle?.catalog
        ? { ...lifecycle, catalog: { ...lifecycle.catalog, digest: lifecycle.installed?.digest ?? lifecycle.catalog.digest } }
        : lifecycle;
    },
  }).find((row) => row.connectorKey === "chase");
  assert.match(rowFor(false)?.updateBlock ?? "", /Review it before updating/);
  assert.equal(rowFor(false)?.needsYou, true);
  assert.doesNotMatch(rowFor(true)?.updateBlock ?? "", /Review it before updating/);
  assert.equal(rowFor(true)?.needsYou, false);
});

test("the table uses the same update and uninstall actions as before, and Settings links to the page", async () => {
  const table = await readFile(new URL("./package-table.tsx", import.meta.url), "utf8");
  assert.match(table, /updateConnectorAction/);
  assert.match(table, /uninstallConnectorAction/);
  assert.match(table, /startConnectorUpdateBatchAction/);
  assert.match(table, /readConnectorUpdateBatchAction/);
  assert.doesNotMatch(table, /runUpdatesSequentially/);
  const settings = await readFile(new URL("../page.tsx", import.meta.url), "utf8");
  assert.match(settings, /href="\/settings\/data-source-updates"/);
});

// The admin's Updates action is in This server, after Remote access.
test("Settings carries the only Updates link in This server after Remote access", async () => {
  const settings = await readFile(new URL("../page.tsx", import.meta.url), "utf8");
  const group = settings.split(/<RowGroup label="This server"[^>]*>/u)[1]?.split("</RowGroup>")[0];
  assert.ok(group);
  const link = group.indexOf('href="/settings/data-source-updates" name="Data source updates"');
  const remote = group.indexOf('name="Remote access"');
  assert.ok(remote >= 0 && link > remote, "Updates follows Remote access inside This server");
  assert.equal((settings.match(/href="\/settings\/data-source-updates"/g) ?? []).length, 1);
});

test("an unknown account inventory cannot prove that a package is unused", () => {
  const unknown = buildPackageRows({ catalog: ALL_ENTRIES, existingConnectionCounts: {}, existingAccountsUnavailable: true, lifecycleFor: (entry) => lifecycles[connectorLookupKey(entry.connectorKey)] ?? null });
  assert.ok(unknown.length);
  assert.ok(unknown.every(row => !row.canUninstall));
});

test("package rows explain uninstalling and identify a package confirmed to be current", async () => {
  const { PackageTable } = await tableModule;
  const html = renderToStaticMarkup(createElement(PackageTable, { rows }));
  assert.ok(!html.includes("Uninstalling keeps your records, and you’ll need to reinstall before you can sync again."));
  assert.equal(html.split("Up to date").length - 1, 1);
  const stale = buildPackageRows({ ...packageInput, catalogNotFresh: { fetchedAt: null } });
  const unknown = renderToStaticMarkup(createElement(PackageTable, { rows: stale }));
  assert.ok(!unknown.includes("Up to date"));

  const noLatest = buildPackageRows({
    ...packageInput,
    lifecycleFor: (entry) => {
      const lifecycle = packageInput.lifecycleFor(entry);
      return { ...lifecycle, catalog: lifecycle.catalog ? { ...lifecycle.catalog, latest: false } : null };
    },
  });
  assert.ok(noLatest.every((row) => !row.upToDate));
});

test("an update blocked by the server still shows its reported target and can explain uninstall independently", () => {
  const chase = lifecycles.chase!;
  const blocked = buildPackageRows({
    catalog: ALL_ENTRIES,
    existingConnectionCounts: { chase: 2 },
    lifecycleFor: (entry) => entry.connectorKey === "chase"
      ? { ...chase, catalog: { ...chase.catalog!, bindings: { browser: { available: false } } } }
      : null,
  })[0];
  assert.equal(blocked?.canUpdate, false);
  assert.equal(blocked?.updateTo, "1.3.0");
  assert.equal(blocked?.updateBlock, "This server can’t run the new version.");
  assert.equal(blocked?.uninstallBlock, "Can’t uninstall while 2 accounts use it.");
});

test("returning to Settings shows the running batch and all four row states without pressing Update all", async () => {
  const { PackageTable } = await tableModule;
  const base = rows.find((row) => row.connectorKey === "chase");
  assert.ok(base);
  const activeRows = ["Queued", "Installing", "Finished", "Stopped"].map((name) => ({
    ...base,
    connectorId: name.toLowerCase(),
    connectorKey: name.toLowerCase(),
    displayName: name,
    updateDigest: `sha256:${"a".repeat(64)}`,
    autoUpdateKnown: true,
  }));
  const initialBatch = parseConnectorUpdateBatch({
    object: "connector_update_batch",
    data: { id: "returning-owner-batch", rows: activeRows.map(({ connectorId, updateDigest }, i) => ({
      connector_id: connectorId,
      digest: updateDigest,
      status: ["waiting", "updating", "done", "failed"][i],
      ...(i === 3 ? { reason: "interrupted" } : {}),
    })) },
  });
  const html = renderToStaticMarkup(createElement(PackageTable, { rows: activeRows, initialBatch }));
  assert.match(html, /Updates are running on the server/);
  assert.match(html, />Waiting</);
  assert.match(html, /<button[^>]*disabled[^>]*>Updating…<\/button>/);
  assert.match(html, />Up to date</);
  assert.match(html, /Couldn’t update Stopped\./);
  assert.match(html, /DataConnect restarted while it was updating Stopped\./);
  assert.match(html, /aria-label="Try again Stopped"/);
  assert.doesNotMatch(html, /Nothing was changed\./);
  assert.match(html, /<button[^>]*disabled[^>]*aria-label="Update Queued"|<button[^>]*aria-label="Update Queued"[^>]*disabled/);
});

test("a completed older batch doesn’t hide the button for a newly offered digest", async () => {
  const { PackageTable } = await tableModule;
  const base = rows.find((row) => row.connectorKey === "chase");
  assert.ok(base?.updateDigest);
  const initialBatch = parseConnectorUpdateBatch({
    object: "connector_update_batch",
    data: { id: "previous-batch", rows: [{ connector_id: base.connectorId, digest: `sha256:${"0".repeat(64)}`, status: "done" }] },
  });
  const html = renderToStaticMarkup(createElement(PackageTable, { rows: [base], initialBatch }));
  assert.match(html, /aria-label="Update Chase"/);
  assert.doesNotMatch(html, /Updates are running|Updated Chase/);
});

test("a malformed progress reply is not mistaken for a completed or empty batch", () => {
  assert.equal(parseConnectorUpdateBatch({ object: "connector_update_batch", data: null }), null);
  assert.throws(() => parseConnectorUpdateBatch({
    object: "connector_update_batch",
    data: { id: "batch", rows: [{ connector_id: "chase", status: "future" }] },
  }), /status is unknown/);
});

test("finished Update all summarizes all-success or partial results without stale errors on current rows", async () => {
  const { PackageTable } = await tableModule;
  const base = rows.find((row) => row.connectorKey === "chase");
  assert.ok(base);
  const updateDigest = `sha256:${"a".repeat(64)}`;
  const a = { ...base, updateDigest, upToDate: true, failedLine: "Old error must not leak" };
  const b = { ...base, updateDigest, connectorId: "other", connectorKey: "other", displayName: "Other" };
  const one = { connector_id: a.connectorId, digest: a.updateDigest, status: "done" };
  const two = { connector_id: b.connectorId, digest: b.updateDigest, status: "done" };
  const render = (batchRows: unknown[]) => {
    const initialBatch = parseConnectorUpdateBatch({
      object: "connector_update_batch", data: { id: "done", rows: batchRows },
    });
    return renderToStaticMarkup(createElement(PackageTable, { rows: [a, b], initialBatch }));
  };
  assert.match(render([one, two]), /2 services updated\./);
  const html = render([{ ...one, status: "failed", reason: "unknown" }, { ...two, status: "failed", reason: "server" }]);
  assert.match(html, /0 services updated\. 2 couldn’t update\./);
  assert.doesNotMatch(html, /Old error must not leak|couldn’t determine/);
  assert.match(html, /The connection dropped while updating Other\./);
  assert.match(html, /aria-label="Try again Other"/);
  assert.match(render([one, { ...two, status: "failed", reason: "timeout" }]), /1 service updated\. 1 couldn’t update\./);
});

test("a finished batch does not say every data source is up to date while another update still waits", async () => {
  const { PackageTable } = await tableModule;
  const base = rows.find((row) => row.connectorKey === "chase");
  assert.ok(base?.updateDigest);
  const validDigest = `sha256:${"a".repeat(64)}`;
  const current = { ...base, updateDigest: validDigest };
  const held = { ...current, connectorId: "held", connectorKey: "held", displayName: "Held", held: {
    at: "2026-12-08T00:00:00Z", digest: validDigest, version: "1.3.0", kinds: [], reason: "sign_in" as const,
  } };
  const initialBatch = parseConnectorUpdateBatch({
    object: "connector_update_batch",
    data: { id: "done-batch", rows: [{ connector_id: current.connectorId, digest: validDigest, status: "done" }] },
  });
  const blocked = { ...current, connectorId: "other", connectorKey: "other", displayName: "Other", blocked: true };
  const html = renderToStaticMarkup(createElement(PackageTable, { rows: [current, held, blocked], initialBatch }));
  assert.match(html, /aria-label="Update Held"/, "the held update is still offered");
  assert.doesNotMatch(html, /up to date\./);
  const summary = html.split('data-testid="package-table"')[0]!;
  assert.match(summary, /1 service updated\./);
  assert.match(summary, /An update for Held needs you: it asks you to sign in again\./);
  assert.match(summary, /Other.*Review it before updating/);
});
