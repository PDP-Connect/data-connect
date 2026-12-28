// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PAGE_FILE = `${HERE}[connector]/source-page.tsx`;
const ACTIONS_FILE = `${HERE}[connector]/actions.ts`;
const DANGER_ZONE_FILE = `${HERE}[connector]/connection-danger-zone.tsx`;
const REF_CLIENT_FILE = `${HERE}../lib/ref-client.ts`;

async function read(path: string): Promise<string> {
  return await readFile(path, "utf8");
}

test("the detail route keeps setup-failed identity and renders same-connection recovery", async () => {
  const page = await read(PAGE_FILE);
  assert.match(page, /setupFailed:\s*isSetupFailedSource\(summary\)/);
  assert.match(page, /<ConnectionDangerZone\s+section="manage"[^>]*connectionId=\{connectorInstanceId \?\? connectionId\}/);
  assert.match(page, /<ConnectionDangerZone\s+section="remove"[^>]*connectionId=\{connectionId\}/);
  // DIRECTION.md status table row 2: the resume-setup action is named "Continue setup". detail-page-2 decision 2:
  // it appears once, in the header, and posts the route's connection ID to the same server action.
  assert.match(page, /statusAction\?\.kind === "continue_setup"[\s\S]*?<form action=\{resumeSetupConnectionAction\}><input name="connection_id" type="hidden" value=\{routeConnectionId\} \/>[\s\S]*?>\{statusAction\.label\}<\/PendingButton>/);
  assert.doesNotMatch(page, /function ResumeSetupSection/);
});

test("the reference client carries source visibility on scoped connection reads", async () => {
  const client = await read(REF_CLIENT_FILE);
  const start = client.indexOf("if (options.connectionRouteId)");
  const end = client.indexOf("// Unscoped callers always page", start);
  assert.ok(start >= 0 && end > start);
  assert.match(client.slice(start, end), /sources_visibility:\s*options\.sourcesVisibility \? 1 : undefined/);
});

test("resuming setup reactivates only the setup-failed connection then opens its setup status", async () => {
  const actions = await read(ACTIONS_FILE);
  const start = actions.indexOf("export async function resumeSetupConnectionAction");
  assert.ok(start >= 0, "resumeSetupConnectionAction must exist");
  const body = actions.slice(start, actions.indexOf("\nexport async function ", start + 1));
  assert.match(body, /listConnectorSummaries\(\{\s*connectionRouteId:\s*connectionId,\s*sourcesVisibility:\s*true\s*\}\)/);
  assert.match(body, /summary\.connection_id === connectionId && isSetupFailedSource\(summary\)/);
  assert.match(body, /await reactivateConnection\(connectionId\)/);
  assert.match(body, /\/connect\/status\/\$\{encodeURIComponent\(connectionId\)\}/);
});

test("setup-failed details reuse the single-connection danger-zone delete", async () => {
  const [page, dangerZone, actions] = await Promise.all([
    read(PAGE_FILE),
    read(DANGER_ZONE_FILE),
    read(ACTIONS_FILE),
  ]);
  assert.match(page, /<ConnectionDangerZone\s+section="remove"[^>]*connectionId=\{connectionId\}/);
  assert.match(dangerZone, /<RemoveForm[\s\S]*neverConnected=\{neverConnected\}\s+uploaded=\{uploaded\}\s+activeRunId=\{activeRunId\}\s+connectionId=\{connectionId\}/);
  assert.match(actions, /await deleteConnectionWithRunCancel\(connectionId, cancelRunId, \{\s+cancelRun: async \(runId\) => \{\s+const answer = await cancelRun\(runId\);\s+stopped = true;\s+return answer;\s+\},\s+deleteConnection: \(id\) => deleteConnection\(id, \{ onlyIfEmpty: nothingToErase \}\),\s+\}\)/);
});
