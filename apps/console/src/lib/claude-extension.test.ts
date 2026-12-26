// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, afterEach, mock } from "node:test";
import { crc32 } from "node:zlib";
import { CLIENT_NAME } from "../../claude-extension/dataconnect.mjs";
import { assistantInstructions } from "../app/(console)/connect/assistant-instructions.ts";

mock.module(new URL("../app/(console)/lib/owner-token.ts", import.meta.url).href, {
  namedExports: { getAsInternalUrl: () => "http://as.internal", referenceFetch: (input: string, init?: RequestInit) => globalThis.fetch(input, init) },
});
const home = mkdtempSync(path.join(tmpdir(), "claude-extension-"));
Object.assign(process.env, { HOME: home, PDPP_DESKTOP_PLATFORM: "darwin", PDPP_MANAGED_DESKTOP_HOST: "1", USERPROFILE: home });
after(() => rmSync(home, { force: true, recursive: true }));
const load = async () => ({ ...(await import("./claude-extension.ts")), ...(await import("../app/claude-extension/DataConnect.mcpb/route.ts")) });

/** Reads a stored zip the way an unpacker does: from the directory at its end, checking every checksum. */
function unzip(file: Buffer): Map<string, Buffer> {
  const end = file.length - 22;
  assert.equal(file.toString("latin1", end, end + 4), "PK\u0005\u0006");
  const files = new Map<string, Buffer>();
  let at = file.readUInt32LE(end + 16);
  for (let left = file.readUInt16LE(end + 10); left > 0; left -= 1) {
    assert.equal(file.toString("latin1", at, at + 4), "PK\u0001\u0002");
    const size = file.readUInt32LE(at + 24);
    const nameLength = file.readUInt16LE(at + 28);
    const name = file.toString("utf8", at + 46, at + 46 + nameLength);
    const local = file.readUInt32LE(at + 42);
    assert.equal(file.toString("latin1", local, local + 4), "PK\u0003\u0004");
    const start = local + 30 + file.readUInt16LE(local + 26) + file.readUInt16LE(local + 28);
    const content = file.subarray(start, start + size);
    assert.equal(crc32(content), file.readUInt32LE(at + 16));
    files.set(name, content);
    at += 46 + nameLength;
  }
  assert.equal(at, end);
  return files;
}

const get = async (headers: Record<string, string>) => (await load()).GET(new Request("http://internal/claude-extension/DataConnect.mcpb", { headers }));

const KEY = "A".repeat(43);
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
/** The server's answer to "what do you see of your own console?". Returns the addresses that were asked. */
function serverSays(status: number, body: object): string[] {
  const asked: string[] = [];
  globalThis.fetch = async (input, init) => {
    asked.push(`${init?.method} ${new URL(String(input)).pathname}`);
    return Response.json(body, { status });
  };
  return asked;
}
const OFFER = { console: "c", port: 7664, public_key: KEY, signature: "s" };

test("the file holds a manifest, the program and its icon, and names the port and the key that the server gave", async () => {
  const asked = serverSays(200, OFFER);
  const response = await get({ host: "localhost:9999" });
  assert.equal(response.status, 200);
  assert.deepEqual(asked, ["POST /owner/this-computer"]);
  assert.match(response.headers.get("content-disposition") ?? "", /filename="DataConnect\.mcpb"/);
  const files = unzip(Buffer.from(await response.arrayBuffer()));
  assert.deepEqual([...files.keys()], ["manifest.json", "dataconnect.mjs", "icon.png"]);
  const manifest = JSON.parse(String(files.get("manifest.json")));
  // What the format requires (manifest_version 0.3).
  for (const field of ["manifest_version", "name", "version", "description", "server"]) assert.ok(manifest[field], field);
  assert.ok(manifest.author.name);
  assert.deepEqual(manifest.compatibility.platforms, ["darwin"]);
  assert.match(manifest.version, /^\d+\.\d+\.\d+/);
  assert.ok(files.has(manifest.server.entry_point));
  assert.ok(files.has(manifest.icon));
  assert.deepEqual(manifest.server.mcp_config, {
    command: "node",
    args: ["${__dirname}/dataconnect.mjs", "http://127.0.0.1:7664/mcp", manifest.version, KEY],
  });
  assert.deepEqual(files.get("dataconnect.mjs"), readFileSync(new URL("../../claude-extension/dataconnect.mjs", import.meta.url)));
});

test("only a page opened on DataConnect’s own computer gets the file", async () => {
  const { openedOnThisComputer } = await load();
  const asked = serverSays(200, OFFER);
  assert.equal(openedOnThisComputer(new Headers({ host: "127.0.0.1:7662" })), true);
  for (const headers of [
    {},
    { host: "data.example" },
    { host: "192.168.1.5:7664" },
    { host: "localhost.evil.example" },
    { host: "localhost:7664/x" },
    { host: "user@localhost:7664" },
    // Behind a proxy that asks for localhost, the person is somewhere else.
    { host: "localhost:7662", "x-forwarded-host": "data.example" },
  ]) {
    assert.equal(openedOnThisComputer(new Headers(headers as Record<string, string>)), false, JSON.stringify(headers));
    assert.equal((await get(headers as Record<string, string>)).status, 404);
  }
  assert.deepEqual(asked, []);
});

test("there is no file where the server cannot prove its port, and none outside the desktop app on a Mac", async () => {
  serverSays(404, { error: { code: "console_not_observed" } });
  assert.equal((await get({ host: "localhost:7664" })).status, 404);
  assert.deepEqual(readdirSync(path.join(home, ".dataconnect", "claude")), [], "no question stays");
  // Elsewhere the server is not asked, and nothing is written there.
  const asked = serverSays(200, OFFER);
  for (const [name, elsewhere, here] of [
    ["PDPP_MANAGED_DESKTOP_HOST", "0", "1"], ["PDPP_DESKTOP_PLATFORM", "win32", "darwin"], ["PDPP_DESKTOP_PLATFORM", "linux", "darwin"],
  ] as const) {
    process.env[name] = elsewhere;
    assert.equal((await get({ host: "localhost:7664" })).status, 404, `${name}=${elsewhere}`);
    process.env[name] = here;
  }
  assert.deepEqual(asked, []);
  // Without the picture checks' word, the computer itself decides.
  delete process.env.PDPP_DESKTOP_PLATFORM;
  assert.equal((await load()).canAddToClaudeApp(), process.platform === "darwin");
  process.env.PDPP_DESKTOP_PLATFORM = "darwin";
});

test("the program calls itself what the row is called, so Apps and the connect page name the same thing", () => {
  assert.equal(assistantInstructions.find((assistant) => assistant.addsWithFile)?.name, CLIENT_NAME);
});
