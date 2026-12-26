// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The program inside DataConnect.mcpb (apps/console/claude-extension/dataconnect.mjs) against a real server: install,
// approval, reading, renewal and the end of access. Its own tests play the server; this one proves that the two agree.

import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { revokeGrantPackage } from "../server/auth.ts";
import { startServer } from "../server/index.ts";
import { askFromThisComputer } from "../server/this-computer-question.ts";
import { closeTestServer, type TestServer } from "./helpers/close-test-server.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { buildHostedMcpPickerForm, mustExist, registerAuthorizedSpotify } from "./hosted-mcp-oauth.fixture.ts";

interface Message {
  readonly error?: unknown;
  readonly id?: number;
  readonly method?: string;
  readonly result?: Record<string, unknown>;
}
type Receive = (message: object) => Promise<void>;
interface BridgeModule {
  ACCESS_ENDED: string;
  createBridge: (options: {
    address: string;
    folder: string;
    key: string;
    open: (url: string) => Promise<boolean>;
    send: (message: Message) => void;
    version: string;
  }) => { receive: Receive };
}
const BRIDGE_PATH = "../../apps/console/claude-extension/dataconnect.mjs";
const HOP_BY_HOP = new Set(["connection", "content-length", "host", "keep-alive", "transfer-encoding", "content-encoding"]);

/** One address in front of the two servers, as the console is: it passes on the address it was asked at. */
async function startFront(server: TestServer): Promise<{ close: () => Promise<unknown>; origin: string; port: number }> {
  const front = http.createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const target = incoming.url ?? "/";
    const toData = target.startsWith("/mcp") || target.startsWith("/.well-known/oauth-protected-resource");
    const headers: Record<string, string> = { "x-forwarded-host": incoming.headers.host ?? "", "x-forwarded-proto": "http" };
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (typeof value === "string" && !HOP_BY_HOP.has(name)) headers[name] = value;
    }
    const answer = await fetch(`http://127.0.0.1:${toData ? server.rsPort : server.asPort}${target}`, {
      headers,
      method: incoming.method ?? "GET",
      redirect: "manual",
      ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
    });
    const back = [...answer.headers].filter(([name]) => !HOP_BY_HOP.has(name));
    outgoing.writeHead(answer.status, Object.fromEntries(back));
    outgoing.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
  const { port } = front.address() as AddressInfo;
  return {
    close: () => new Promise((resolve) => front.close(resolve)),
    origin: `http://127.0.0.1:${port}`,
    port,
  };
}

/** What the person does in the browser: chooses one kind of data, presses Allow, and lands back at the program. */
async function allow(authorizeUrl: string, connectorId: string): Promise<{ location: string; page: string }> {
  const asked = new URL(authorizeUrl);
  const ask = (name: string) => mustExist(asked.searchParams.get(name), `the request names its ${name}`);
  const handoff = await fetch(asked, { redirect: "manual" });
  assert.equal(handoff.status, 302, await handoff.clone().text());
  const consent = new URL(mustExist(handoff.headers.get("location"), "a consent address"), asked);
  const form = buildHostedMcpPickerForm({
    challenge: ask("code_challenge"),
    client: { client_id: ask("client_id") },
    sourceSelections: [{ connectorId, streamNames: ["saved_tracks"] }],
    state: ask("state"),
  });
  form.set("redirect_uri", ask("redirect_uri"));
  const challenge = mustExist(consent.searchParams.get("challenge"), "a consent challenge");
  form.set("consent_challenge", challenge);
  const review = await fetch(new URL(`/oauth/authorize/consent-challenges/${challenge}`, asked));
  assert.equal(review.status, 200, "the challenge offers a review");
  form.set("review_digest", ((await review.json()) as { reviewDigest: string }).reviewDigest);
  form.set("confirm_reviewed_decision", "1");
  const allowed = await fetch(`${asked.origin}/oauth/authorize/mcp-package`, { body: form, method: "POST", redirect: "manual" });
  assert.equal(allowed.status, 302, await allowed.clone().text());
  const location = mustExist(allowed.headers.get("location"), "a way back to the program");
  const landed = await fetch(location);
  return { location, page: await landed.text() };
}

test("the Claude extension connects, reads, renews its access and stops when access is taken away", async () => {
  const { ACCESS_ENDED, createBridge } = (await import(BRIDGE_PATH)) as BridgeModule;
  // The program and the server run under one account, here one with a home of its own.
  const home = await mkdtemp(path.join(tmpdir(), "claude-extension-"));
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  const folder = path.join(home, ".dataconnect", "claude");
  let consolePort = 0;
  const observeConsole = async () => ({ id: "one-run", port: consolePort });
  const server = await startServer({ asPort: 0, dbPath: ":memory:", observeConsole, ownerAuthPassword: "", quiet: true, rsPort: 0, ...TEST_INTROSPECTION_SERVER_OPTS });
  const front = await startFront(server);
  consolePort = front.port;
  try {
    const spotify = await registerAuthorizedSpotify(`http://127.0.0.1:${server.asPort}`);
    const proof = await askFromThisComputer((ask) => fetch(`${front.origin}/owner/this-computer`, {
      body: JSON.stringify({ ask }), headers: { "content-type": "application/json" }, method: "POST",
    }));
    const { public_key: key } = (await proof.json()) as { public_key: string };
    const sent: Message[] = [];
    let nextId = 0;
    let browser: Promise<{ location: string; page: string }> | null = null;
    const start = (): Receive =>
      createBridge({
        address: `${front.origin}/mcp`,
        folder,
        key,
        open: (url) => {
          browser = allow(url, spotify.connector_id);
          return Promise.resolve(true);
        },
        send: (message) => sent.push(message),
        version: "0.0.0",
      }).receive;
    let receive = start();
    const ask = async (method: string, params: object = {}): Promise<Record<string, unknown>> => {
      nextId += 1;
      const id = nextId;
      await receive({ id, jsonrpc: "2.0", method, params });
      const reply = mustExist(sent.find((message) => message.id === id), `an answer to ${method}`);
      return mustExist(reply.result, `a result for ${method}: ${JSON.stringify(reply.error)}`);
    };
    const toolNames = async () => ((await ask("tools/list")).tools as { name: string }[]).map(({ name }) => name);
    const said = (result: Record<string, unknown>) => (result.content as { text: string }[]).map(({ text }) => text).join("\n");

    // Claude starts the program right after the install: the browser opens by itself.
    await ask("initialize", { capabilities: {}, clientInfo: { name: "claude", version: "1" }, protocolVersion: "2025-06-18" });
    assert.deepEqual(await toolNames(), ["connect"]);
    await receive({ jsonrpc: "2.0", method: "notifications/initialized" });
    const landed = await mustExist(browser as Promise<{ location: string; page: string }> | null, "the browser was opened");
    assert.match(landed.location, /^http:\/\/127\.0\.0\.1:\d+\/callback\?/u);
    assert.match(landed.page, /Claude can read what you allowed/u);
    assert.ok(sent.some((message) => message.method === "notifications/tools/list_changed"), "Claude is told to look again");

    // Reading what was allowed, and nothing else.
    assert.ok((await toolNames()).includes("search"));
    const schema = said(await ask("tools/call", { arguments: {}, name: "schema" }));
    assert.match(schema, /saved_tracks/u);
    assert.doesNotMatch(schema, /top_artists|playlists/u);
    const records = await ask("tools/call", { arguments: { stream: "saved_tracks" }, name: "query_records" });
    assert.notEqual(records.isError, true, said(records));

    // An access token that ran out is renewed. Two copies at once must not use the same refresh token twice.
    const [name] = (await readdir(folder)).filter((entry) => entry.endsWith(".json"));
    const file = path.join(folder, mustExist(name, "the saved state"));
    const before = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...before, access_token: "ran-out" }));
    const copy = start();
    const [, names] = await Promise.all([copy({ id: 9999, jsonrpc: "2.0", method: "tools/list" }), toolNames()]);
    assert.ok(names.includes("search"));
    const other = mustExist(sent.find((message) => message.id === 9999)?.result, "an answer to the second copy");
    assert.ok((other.tools as { name: string }[]).some((tool) => tool.name === "search"));
    const after = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    assert.notEqual(after.access_token, "ran-out");
    assert.notEqual(after.refresh_token, before.refresh_token, "the refresh token was changed for a new one");
    assert.equal(after.client_id, before.client_id);

    // A restart keeps the access and opens no browser.
    browser = null;
    receive = start();
    await receive({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(browser, null);
    assert.ok((await toolNames()).includes("search"));

    // The person takes the access away in DataConnect.
    const packages = (await (await fetch(`http://127.0.0.1:${server.asPort}/_ref/grant-packages`)).json()) as {
      data: { client_id: string; package_id: string }[];
    };
    const mine = packages.data.find((entry) => entry.client_id === before.client_id);
    await revokeGrantPackage(mustExist(mine, "the approval").package_id);
    const refused = await ask("tools/call", { arguments: { stream: "saved_tracks" }, name: "query_records" });
    assert.equal(refused.isError, true);
    assert.equal(said(refused), ACCESS_ENDED);
    assert.deepEqual(await toolNames(), ["connect"]);
  } finally {
    await front.close();
    await closeTestServer(server);
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(home, { force: true, recursive: true });
  }
});
