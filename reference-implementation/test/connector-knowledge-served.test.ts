// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What DataConnect knows about a connector reaches the pages drawn for the
 * owner, and nothing else: a connected app's schema and record reads, the
 * stored declaration and its digest stay exactly as the connector registered
 * them.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { connectorDeclarationDigest } from "../server/auth.ts";
import { closeDb, getDb } from "../server/db.ts";
import { encodeHostedMcpSelection, encodeHostedMcpStreamSelection, hostedMcpSourceKey } from "../server/hosted-mcp-selection.ts";
import { startServer } from "../server/index.ts";
import { type ConsentPickerCapabilities, listHostedMcpPickerRows } from "../server/routes/as-consent-ui-helpers.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";

const PASSWORD = "placeholder-test-password";
const KNOWLEDGE_FIELDS = ["hide_from_owner_records", "supported_platforms", "local_setup_instructions", "file_format_labels"];

type Closeable = { close: (cb?: (err?: Error) => void) => unknown; closeAllConnections: () => void };

function shippedText(name: string): string {
  return readFileSync(new URL(`./fixtures/shipped-manifests/connectors/${name}/manifest.json`, import.meta.url), "utf8");
}

async function withServer(fn: (urls: { asUrl: string; rsUrl: string }) => Promise<void>): Promise<void> {
  const server = (await startServer({
    asPort: 0,
    dbPath: ":memory:",
    dynamicClientRegistrationInitialAccessTokens: ["pdpp-reference-test-initial-access-token"],
    ownerAuthPassword: PASSWORD,
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
  })) as Awaited<ReturnType<typeof startServer>> & { asServer: Closeable; rsServer: Closeable; schedulerManager?: { stop?: () => void } };
  try {
    await fn({ asUrl: `http://localhost:${server.asPort}`, rsUrl: `http://localhost:${server.rsPort}` });
  } finally {
    server.schedulerManager?.stop?.();
    server.asServer.closeAllConnections();
    server.rsServer.closeAllConnections();
    await Promise.allSettled([server.asServer, server.rsServer].map((s) => new Promise<void>((r) => { s.close(() => r()); setTimeout(r, 2000); })));
    closeDb();
  }
}

function cookiePair(resp: Response, name: string): string {
  const pair = resp.headers.getSetCookie().map((line) => line.split(";")[0] ?? "").find((item) => item.startsWith(`${name}=`));
  assert.ok(pair, `no ${name} cookie`);
  return pair;
}

async function ownerCookie(asUrl: string): Promise<string> {
  const page = await fetch(`${asUrl}/owner/login`, { headers: { Accept: "text/html" }, redirect: "manual" });
  const csrfCookie = cookiePair(page, "pdpp_owner_csrf");
  const csrf = /name="_csrf" value="([^"]+)"/.exec(await page.text())?.[1] ?? "";
  const login = await fetch(`${asUrl}/owner/login`, {
    body: new URLSearchParams({ _csrf: csrf, password: PASSWORD, return_to: "/consent" }).toString(),
    headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded", Cookie: csrfCookie },
    method: "POST",
    redirect: "manual",
  });
  return cookiePair(login, "pdpp_owner_session");
}

async function ownerToken(asUrl: string, cookie: string): Promise<string> {
  const form = { "Content-Type": "application/x-www-form-urlencoded" };
  const device = (await (await fetch(`${asUrl}/oauth/device_authorization`, {
    body: new URLSearchParams({ client_id: "pdpp_cli" }).toString(), headers: form, method: "POST",
  })).json()) as { device_code: string; user_code: string };
  const page = await fetch(`${asUrl}/device?user_code=${encodeURIComponent(device.user_code)}`, { headers: { Accept: "text/html", Cookie: cookie }, redirect: "manual" });
  const csrfCookie = cookiePair(page, "pdpp_owner_csrf");
  const csrf = /name="_csrf" value="([^"]+)"/.exec(await page.text())?.[1] ?? "";
  const approved = await fetch(`${asUrl}/device/approve`, {
    body: new URLSearchParams({ _csrf: csrf, user_code: device.user_code }).toString(),
    headers: { Accept: "text/html", ...form, Cookie: `${cookie}; ${csrfCookie}` },
    method: "POST",
    redirect: "manual",
  });
  assert.ok(approved.status < 400, `device approval ${approved.status}`);
  const tokenResp = await fetch(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: "pdpp_cli", device_code: device.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(), headers: form, method: "POST",
  });
  const token = (await tokenResp.json()) as { access_token: string };
  assert.ok(token.access_token, "owner token issued");
  return token.access_token;
}

async function register(asUrl: string, cookie: string, text: string): Promise<void> {
  const resp = await fetch(`${asUrl}/connectors`, { body: text, headers: { "Content-Type": "application/json", Cookie: cookie }, method: "POST" });
  assert.equal(resp.status, 201, await resp.text());
}

function storedManifest(connectorId: string): Record<string, unknown> {
  const rows = getDb().prepare("SELECT connector_id, manifest FROM connectors").all() as Array<{ connector_id: string; manifest: string }>;
  const row = rows.find((candidate) => candidate.connector_id === connectorId || canonicalConnectorKey(candidate.connector_id) === canonicalConnectorKey(connectorId));
  assert.ok(row, `no stored declaration for ${connectorId} among ${rows.map((r) => r.connector_id).join(", ")}`);
  return JSON.parse(row.manifest) as Record<string, unknown>;
}

test("a page the owner sees carries what DataConnect knows; the stored declaration and a connected app's reads do not", async () => {
  await withServer(async ({ asUrl, rsUrl }) => {
    const cookie = await ownerCookie(asUrl);
    const bearer = { Authorization: `Bearer ${await ownerToken(asUrl, cookie)}` };
    const registered: Array<{ id: string; key: string }> = [];
    for (const name of ["claude_code", "imessage", "strava"]) {
      const text = shippedText(name);
      const manifest = JSON.parse(text) as { connector_id: string; connector_key: string };
      await register(asUrl, cookie, text);
      registered.push({ id: manifest.connector_id, key: manifest.connector_key });
    }
    const storedBefore = registered.map(({ id }) => JSON.stringify(storedManifest(id)));
    const digestsBefore = registered.map(({ id }) => connectorDeclarationDigest(storedManifest(id)));

    const claudeKey = registered[0]?.key ?? "";
    const ingest = await fetch(`${rsUrl}/v1/ingest/attachments?connector_id=${encodeURIComponent(claudeKey)}`, {
      body: JSON.stringify({ data: { id: "a1", session_id: "s1", timestamp: "2026-01-01T00:00:00Z" }, emitted_at: "2026-01-01T00:00:00Z", key: "a1" }),
      headers: { ...bearer, "Content-Type": "application/x-ndjson" },
      method: "POST",
    });
    assert.equal(ingest.status, 200, await ingest.clone().text());

    const schemaUrl = `${rsUrl}/v1/schema`;
    const schemaRead = await fetch(schemaUrl, { headers: bearer });
    assert.equal(schemaRead.status, 200);
    const protocolBefore = await schemaRead.text();
    assert.ok(protocolBefore.includes("attachments"), "the schema lists the registered streams");

    // The page-drawing path carries the knowledge.
    const list = await fetch(`${asUrl}/_ref/connector-manifests`, { headers: { Cookie: cookie } });
    assert.equal(list.status, 200);
    const served = ((await list.json()) as { data: Array<Record<string, any>> }).data;
    const byKey = (key: string) => served.find((manifest) => manifest.connector_key === key) as Record<string, any>;
    assert.equal(byKey("claude-code").streams.find((s: { name: string }) => s.name === "attachments").display.hide_from_owner_records, true);
    assert.deepEqual(byKey("imessage").runtime_requirements.supported_platforms, ["darwin"]);
    assert.equal(byKey("strava").setup.manual_or_upload.file_format_labels.strava_account_export_csv, "Activity CSV");

    const setup = await fetch(`${asUrl}/_ref/connectors/strava/manual-upload-setup`, { headers: { Cookie: cookie } });
    assert.equal(setup.status, 200, await setup.clone().text());
    assert.equal(((await setup.json()) as { file_format_labels: Record<string, string> }).file_format_labels.strava_account_export_zip, "Activity archive");

    // The protocol output for the same connectors is unchanged, and carries none of it.
    const protocolAfter = await (await fetch(schemaUrl, { headers: bearer })).text();
    assert.equal(protocolAfter, protocolBefore);
    for (const field of KNOWLEDGE_FIELDS) assert.equal(protocolAfter.includes(field), false, `/v1/schema carries ${field}`);
    const read = await fetch(`${rsUrl}/v1/streams/attachments/records?connector_id=${encodeURIComponent(claudeKey)}`, { headers: bearer });
    assert.equal(read.status, 200, await read.clone().text());
    const readBody = await read.text();
    assert.ok(readBody.includes('"a1"'), "a record read returns the record");
    for (const field of KNOWLEDGE_FIELDS) assert.equal(readBody.includes(field), false, `record read carries ${field}`);

    // What the connector registered stays as it was, and so does its digest.
    assert.deepEqual(registered.map(({ id }) => JSON.stringify(storedManifest(id))), storedBefore);
    assert.deepEqual(registered.map(({ id }) => connectorDeclarationDigest(storedManifest(id))), digestsBefore);
    for (const { id } of registered) {
      assert.equal(JSON.stringify(storedManifest(id)).includes("hide_from_owner_records"), false);
    }
  });
});

test("the consent picker draws its stream list with the same knowledge", async () => {
  const connectorId = "https://registry.pdpp.dev/connectors/claude-code";
  const manifest = JSON.parse(shippedText("claude_code")) as { streams: Array<{ name: string; display?: Record<string, unknown> }> };
  const before = JSON.stringify(manifest);
  const caps = {
    canonicalConnectorKey,
    encodeHostedMcpSelection,
    encodeHostedMcpStreamSelection,
    getConnectorManifest: async (id: string) => (id === connectorId ? manifest : null),
    hostedMcpSourceKey,
    isInternalConnectorId: () => false,
    listActiveBindingsForGrant: async () => [{ connectorInstanceId: "cin_1" }],
    listRegisteredConnectorIds: async () => [connectorId],
    listStreamsWithRecords: async () => manifest.streams.map((stream) => stream.name),
    projectBindingForWire: () => ({ connection_id: "cin_1", display_name: "Personal" }),
  } as unknown as ConsentPickerCapabilities;
  const [row] = await listHostedMcpPickerRows(caps, "owner_local");
  const attachments = row?.streams.find((stream) => stream.name === "attachments");
  assert.equal((attachments?.display as { hide_from_owner_records?: boolean } | undefined)?.hide_from_owner_records, true);
  assert.equal(JSON.stringify(manifest), before, "the declaration the picker read is not changed");
});
