// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The program in DataConnect.mcpb against a small stand-in for DataConnect that keeps the rules that matter here: a
// token is needed, an access token ends, a refresh token works once, and using it again ends the access. It proves who it
// is as the server does. The impostors at the end are other programs that got hold of its port.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ACCESS_ENDED, APPROVE_IN_BROWSER, CLIENT_NAME, CONNECTED, createBridge, NOT_RUNNING } from "../../claude-extension/dataconnect.mjs";

const PUBLIC = "https://data.example";
const TOOLS = [{ name: "query_records", inputSchema: { type: "object" } }];

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const KEY = publicKey.export({ format: "jwk" }).x;

/** The folders of the programs under test, on "this computer". */
const folders = new Set();
/** The question a program left in its folder, as the server reads it. */
function questionIn(ask) {
  assert.match(ask, /^[A-Za-z0-9_-]{22}$/);
  for (const folder of folders) {
    const file = path.join(folder, `ask-${ask}`);
    const found = statSync(file, { throwIfNoEntry: false });
    if (!found) continue;
    if (process.platform !== "win32") assert.equal(found.mode & 0o777, 0o600);
    return readFileSync(file, "utf8");
  }
  return null;
}

/** `elsewhere` is a DataConnect on another computer. `adopt` is the DataConnect that ran before with the same data. `onProof` runs before a proof is given, `onRefresh` before a renewal is answered. */
async function dataConnect(t, port = 0, { adopt = null, elsewhere = false, onProof = async () => {}, onRefresh = async () => {} } = {}) {
  const run = randomUUID();
  const seen = { registered: [], refreshes: 0, calls: [], secrets: [] };
  let live = adopt?.access() ?? null;
  let code = null;
  let count = 0;
  const issue = () => {
    count += 1;
    live = { access: `access-${count}`, refresh: `refresh-${count}` };
    seen.secrets.push(live.access, live.refresh);
    return { access_token: live.access, refresh_token: live.refresh, token_type: "Bearer", expires_in: 3600 };
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    let body = "";
    for await (const part of request) body += part;
    const reply = (status, value) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (url.pathname === "/owner/this-computer") {
      await onProof(response);
      const question = elsewhere ? null : questionIn(JSON.parse(body).ask);
      if (!question) return reply(404, {});
      const here = at;
      const signature = sign(null, Buffer.from(`dataconnect-this-computer-v1\n127.0.0.1:${here}\n${run}\n${question}`), privateKey);
      return reply(200, { console: run, port: here, public_key: KEY, signature: signature.toString("base64url") });
    }
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return reply(200, { resource: `${PUBLIC}/mcp`, authorization_servers: [PUBLIC] });
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return reply(200, { issuer: PUBLIC, authorization_endpoint: `${PUBLIC}/oauth/authorize`, token_endpoint: `${PUBLIC}/oauth/token`, registration_endpoint: `${PUBLIC}/oauth/register` });
    }
    if (url.pathname === "/oauth/register") {
      seen.registered.push(JSON.parse(body));
      return reply(201, { client_id: `client-${seen.registered.length}` });
    }
    if (url.pathname === "/oauth/token") {
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "authorization_code") {
        const proof = createHash("sha256").update(form.get("code_verifier")).digest("base64url");
        if (!code || form.get("code") !== code.value || proof !== code.challenge || form.get("resource") !== `${PUBLIC}/mcp`) return reply(400, { error: "invalid_grant" });
        code = null;
        return reply(200, issue());
      }
      seen.refreshes += 1;
      await onRefresh();
      if (!live || form.get("refresh_token") !== live.refresh) {
        live = null;
        return reply(400, { error: "invalid_grant" });
      }
      return reply(200, issue());
    }
    if (url.pathname !== "/mcp") return reply(404, {});
    if (!live || request.headers.authorization !== `Bearer ${live.access}`) return reply(401, { error: { message: "no" } });
    const message = JSON.parse(body);
    seen.calls.push(message.method);
    const results = {
      initialize: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: {}, instructions: "How to use it." },
      "tools/list": { tools: TOOLS },
      "tools/call": { content: [{ type: "text", text: `answer to ${message.params?.name}` }] },
    };
    return reply(200, { jsonrpc: "2.0", id: message.id, result: results[message.method] });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const at = server.address().port;
  const close = () => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });
  t.after(close);
  return {
    address: `http://127.0.0.1:${server.address().port}/mcp`,
    port: server.address().port,
    seen,
    close,
    access: () => live,
    stopListening: () => { server.close(); },
    expireAccessToken: () => { live.access = "expired"; },
    removeAccess: () => { live = null; },
    /** What the person's press on Allow does: the browser goes back to the program with a code. */
    allow: async (opened, change = {}) => {
      const asked = new URL(opened).searchParams;
      code = { value: "the-code", challenge: asked.get("code_challenge") };
      const back = new URL(asked.get("redirect_uri"));
      for (const [name, value] of Object.entries({ code: "the-code", state: asked.get("state"), iss: PUBLIC, ...change })) {
        if (value !== null) back.searchParams.set(name, value);
      }
      return fetch(back);
    },
  };
}

function scratch(t) {
  const folder = mkdtempSync(path.join(process.env.TMPDIR ?? path.join(homedir(), ".tmp"), "claude-extension-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function start({ address, folder, connectWaitMs = 20, key = KEY }) {
  const sent = [];
  const opened = [];
  folders.add(folder);
  const { receive } = createBridge({ address, folder, key, connectWaitMs, version: "1.2.3", send: (message) => sent.push(message), open: async (url) => opened.push(url) > 0 });
  let id = 0;
  const ask = async (method, params) => {
    id += 1;
    const mine = id;
    await receive({ jsonrpc: "2.0", id: mine, method, params });
    return sent.find((message) => message.id === mine);
  };
  return {
    ask, opened, sent,
    installed: () => receive({ jsonrpc: "2.0", method: "notifications/initialized" }),
    tools: async () => (await ask("tools/list")).result.tools.map((tool) => tool.name),
    call: async (name) => (await ask("tools/call", { name })).result,
    toolsChanged: () => sent.filter((message) => message.method === "notifications/tools/list_changed").length,
  };
}

const text = (result) => result.content[0].text;

test("install, approve, ask: the browser opens by itself once and then the tools work", async (t) => {
  const server = await dataConnect(t);
  const folder = scratch(t);
  const claude = start({ address: server.address, folder });
  const { result } = await claude.ask("initialize", { protocolVersion: "2025-06-18" });
  assert.equal(result.protocolVersion, "2025-06-18");
  assert.deepEqual(result.serverInfo, { name: "dataconnect", title: "DataConnect", version: "1.2.3" });
  assert.deepEqual(claude.opened, [], "nothing opens before Claude is ready");
  await claude.installed();
  assert.equal(claude.opened.length, 1);
  assert.equal(server.seen.registered[0].client_name, CLIENT_NAME);
  assert.equal(new URL(claude.opened[0]).origin, new URL(server.address).origin, "the approval opens on this computer, not at the internet address");
  assert.deepEqual(await claude.tools(), ["connect"]);

  const answer = await server.allow(claude.opened[0]);
  assert.match(await answer.text(), /Go back to Claude/);
  assert.equal(claude.toolsChanged(), 1);
  assert.deepEqual(await claude.tools(), ["query_records"]);
  assert.equal(text(await claude.call("query_records")), "answer to query_records");

  const next = start({ address: server.address, folder });
  assert.equal((await next.ask("initialize", {})).result.instructions, "How to use it.");
  await next.installed();
  assert.deepEqual(next.opened, [], "the next start opens nothing");
  assert.equal(text(await next.call("query_records")), "answer to query_records");
});

test("what it keeps can be read by this person only", { skip: process.platform === "win32" }, async (t) => {
  const server = await dataConnect(t);
  const folder = path.join(scratch(t), "kept");
  const claude = start({ address: server.address, folder });
  await claude.installed();
  await server.allow(claude.opened[0]);
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  const files = readdirSync(folder);
  assert.equal(files.length, 1, "no half-written copy or lock stays");
  assert.equal(statSync(path.join(folder, files[0])).mode & 0o777, 0o600);
});

test("an answer without this approval's state, or from another server, gives nothing", async (t) => {
  const server = await dataConnect(t);
  const claude = start({ address: server.address, folder: scratch(t) });
  await claude.installed();
  assert.equal((await server.allow(claude.opened[0], { state: "guessed" })).status, 404);
  assert.equal((await server.allow(claude.opened[0], { state: null })).status, 404);
  assert.deepEqual(await claude.tools(), ["connect"]);
  assert.match(await (await server.allow(claude.opened[0], { iss: "https://evil.example" })).text(), /was not given access/);
  assert.deepEqual(await claude.tools(), ["connect"]);
});

test("a person who says no is not asked again by itself; the connect tool asks again", async (t) => {
  const server = await dataConnect(t);
  const folder = scratch(t);
  const claude = start({ address: server.address, folder });
  await claude.installed();
  await server.allow(claude.opened[0], { code: null, error: "access_denied" });
  const next = start({ address: server.address, folder });
  await next.installed();
  assert.deepEqual(next.opened, []);
  assert.equal(text(await next.call("connect")), APPROVE_IN_BROWSER);
  assert.equal(text(await next.call("connect")), APPROVE_IN_BROWSER);
  assert.equal(next.opened.length, 1, "one approval at a time");
  await server.allow(next.opened[0]);
  assert.deepEqual(await next.tools(), ["query_records"]);
});

test("connect waits for the person and says that it worked", async (t) => {
  const server = await dataConnect(t);
  const folder = scratch(t);
  const claude = start({ address: server.address, folder, connectWaitMs: 5000 });
  const connecting = claude.call("connect");
  while (claude.opened.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  await server.allow(claude.opened[0]);
  assert.equal(text(await connecting), CONNECTED);
});

test("DataConnect closed: the start does not wait, the tools stay, and the answer says what to do", async (t) => {
  const server = await dataConnect(t);
  const folder = scratch(t);
  const claude = start({ address: server.address, folder });
  await claude.installed();
  await server.allow(claude.opened[0]);
  await claude.tools();
  await server.close();
  const next = start({ address: server.address, folder });
  assert.ok((await next.ask("initialize", {})).result);
  await next.installed();
  assert.deepEqual(await next.tools(), ["query_records"]);
  const answer = await next.call("query_records");
  assert.equal(answer.isError, true);
  assert.equal(text(answer), NOT_RUNNING);
});

test("installed while DataConnect is closed: the browser opens at the first start with DataConnect open", async (t) => {
  const server = await dataConnect(t);
  await server.close();
  const folder = scratch(t);
  const claude = start({ address: server.address, folder });
  await claude.installed();
  assert.deepEqual(claude.opened, []);
  assert.equal(text(await claude.call("connect")), NOT_RUNNING);
  await dataConnect(t, server.port);
  const next = start({ address: server.address, folder });
  await next.installed();
  assert.equal(next.opened.length, 1);
});

test("an ended access token is renewed once, also by two programs at the same moment", async (t) => {
  const server = await dataConnect(t);
  const folder = scratch(t);
  const claude = start({ address: server.address, folder });
  await claude.installed();
  await server.allow(claude.opened[0]);
  const second = start({ address: server.address, folder });
  server.expireAccessToken();
  const answers = await Promise.all([claude, second, claude, second].map((copy) => copy.call("query_records")));
  assert.deepEqual(answers.map(text), Array(4).fill("answer to query_records"));
  assert.equal(server.seen.refreshes, 1);
});

test("removed access is said in Claude, and nothing opens by itself", async (t) => {
  const server = await dataConnect(t);
  const folder = scratch(t);
  const claude = start({ address: server.address, folder });
  await claude.installed();
  await server.allow(claude.opened[0]);
  server.removeAccess();
  const answer = await claude.call("query_records");
  assert.equal(answer.isError, true);
  assert.equal(text(answer), ACCESS_ENDED);
  assert.deepEqual(await claude.tools(), ["connect"]);
  const next = start({ address: server.address, folder });
  await next.installed();
  assert.deepEqual([claude.opened.length, next.opened.length], [1, 0]);
});

test("as Claude starts it: a program that speaks lines of JSON and ends with its input", async (t) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../claude-extension/dataconnect.mjs", import.meta.url)), "http://127.0.0.1:9/mcp", "1.2.3", KEY], {
    env: { ...process.env, HOME: scratch(t), USERPROFILE: scratch(t) },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.write('not json\n{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"1999-01-01"}}\n');
  const reply = JSON.parse((await lines.next()).value);
  assert.equal(reply.id, 1);
  assert.equal(reply.result.protocolVersion, "2025-11-25");
  child.stdin.end();
  assert.equal(await new Promise((resolve) => child.once("exit", resolve)), 0);
});

/** Another program on this computer. It keeps all it is sent; `answer` gives [status, value], or null to say nothing. */
async function impostor(t, port, answer) {
  const got = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    got.push(`${request.method} ${request.url}\n${request.rawHeaders.join("\n")}\n${body}`);
    const [status, value] = await answer(request, body, server);
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return got;
}

/** Asks as any program can, and without this file's care. */
function askAt(port, asked, body) {
  return new Promise((resolve, reject) => {
    const asking = httpRequest({ host: "127.0.0.1", port, method: asked.method, path: asked.url, headers: { ...asked.headers, host: `127.0.0.1:${port}` } }, async (response) => {
      let text = "";
      for await (const part of response) text += part;
      resolve([response.statusCode, JSON.parse(text)]);
    });
    asking.once("error", reject);
    asking.end(body);
  });
}

function nothingLeaked(got, secrets) {
  assert.ok(secrets.length > 0);
  for (const sent of got) {
    for (const secret of secrets) assert.ok(!sent.includes(secret), `it was sent ${secret}`);
    assert.doesNotMatch(sent, /authorization|bearer|refresh_token|code_verifier|grant_type/i);
  }
}

async function approved(t, options) {
  const server = await dataConnect(t, 0, options);
  const folder = scratch(t);
  const claude = start({ address: server.address, folder });
  await claude.installed();
  await server.allow(claude.opened[0]);
  assert.deepEqual(await claude.tools(), ["query_records"]);
  return { claude, folder, server };
}

test("DataConnect closed, another program on its port refuses every question: it gets no key", async (t) => {
  const { claude, folder, server } = await approved(t);
  await server.close();
  const got = await impostor(t, server.port, async () => [401, { error: "invalid_token" }]);
  for (const copy of [claude, start({ address: server.address, folder })]) {
    await copy.ask("initialize", {});
    await copy.installed();
    assert.deepEqual(await copy.tools(), ["query_records"]);
    assert.equal(text(await copy.call("query_records")), NOT_RUNNING);
  }
  assert.ok(got.length > 0);
  nothingLeaked(got, server.seen.secrets);
});

test("DataConnect moved, another program on its old port passes every question on: it gets no key and opens nothing", async (t) => {
  const { claude, folder, server } = await approved(t);
  await server.close();
  const moved = await dataConnect(t, 0, { adopt: server });
  const got = await impostor(t, server.port, (request, body) => askAt(moved.port, request, body));
  const added = start({ address: server.address, folder: scratch(t) });
  await added.installed();
  assert.equal(text(await added.call("connect")), NOT_RUNNING);
  assert.deepEqual(added.opened, [], "no approval starts through another program");
  for (const copy of [claude, start({ address: server.address, folder })]) assert.equal(text(await copy.call("query_records")), NOT_RUNNING);
  nothingLeaked(got, server.seen.secrets);
  assert.deepEqual(moved.seen.registered, []);
});

test("DataConnect ends between its proof and the question: the next program on the port is sent nothing", async (t) => {
  let proofs = 0;
  let got;
  let server;
  const { folder, server: first } = await approved(t);
  await first.close();
  server = await dataConnect(t, first.port, {
    adopt: first,
    onProof: async (response) => {
      proofs += 1;
      if (proofs !== 2) return;
      // The connection of this proof stays until the answer is out; the port already belongs to someone else.
      response.shouldKeepAlive = false;
      server.stopListening();
      got = await impostor(t, first.port, async () => [401, {}]);
    },
  });
  const copy = start({ address: first.address, folder });
  assert.equal(text(await copy.call("query_records")), NOT_RUNNING);
  assert.equal(proofs, 2);
  assert.deepEqual(got, []);
});

for (const [name, second] of [["on its own", false], ["while a second question is answered", true]]) {
  test(`a program that had the port first passes the question on to the real DataConnect there, ${name}: it gets no key`, async (t) => {
    const { folder, server } = await approved(t);
    await server.close();
    let real;
    let copy;
    let other;
    const got = await impostor(t, server.port, async (request, body, itself) => {
      // It gives the port back and keeps this one connection.
      await new Promise((resolve) => {
        itself.close();
        setImmediate(resolve);
      });
      real = await dataConnect(t, server.port, { adopt: server });
      if (second) other = text(await copy.call("query_records"));
      return askAt(server.port, request, body);
    });
    copy = start({ address: server.address, folder });
    assert.equal(text(await copy.call("query_records")), "answer to query_records", "the real DataConnect answers in the end");
    if (second) assert.equal(other, "answer to query_records");
    assert.ok(real.seen.calls.length > 0);
    assert.equal(got.length, 1, "the other program was asked who it is, and nothing else");
    nothingLeaked(got, server.seen.secrets);
  });
}

test("a program at the old address passes the question on to the DataConnect on a new computer: no answer, and it gets no key", async (t) => {
  const { folder, server } = await approved(t);
  await server.close();
  // The same data and the same key, on another computer: it cannot see the question.
  const moved = await dataConnect(t, 0, { adopt: server, elsewhere: true });
  const got = await impostor(t, server.port, (request, body) => askAt(moved.port, request, body));
  assert.equal(text(await start({ address: server.address, folder }).call("query_records")), NOT_RUNNING);
  nothingLeaked(got, server.seen.secrets);
  assert.ok(readdirSync(folder).every((name) => !name.startsWith("ask-")), "no question stays");
});

test("a file from another DataConnect: its key does not fit, and nothing is sent", async (t) => {
  const server = await dataConnect(t);
  const other = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x;
  const claude = start({ address: server.address, folder: scratch(t), key: other });
  assert.equal(text(await claude.call("connect")), NOT_RUNNING);
  assert.deepEqual(server.seen.registered, []);
});

test("a slow renewal is waited for: its answer holds the only new key", async (t) => {
  const { claude, server } = await approved(t, { onRefresh: () => new Promise((resolve) => setTimeout(resolve, 5500)) });
  server.expireAccessToken();
  assert.equal(text(await claude.call("query_records")), "answer to query_records");
  assert.equal(server.seen.refreshes, 1);
});

test("an approval given while the old access is found to be over stays", async (t) => {
  let again;
  const { claude, folder, server } = await approved(t, { onRefresh: async () => { again = server.allow(second.opened[0]); } });
  const second = start({ address: server.address, folder });
  server.removeAccess();
  // The second copy asks for a new approval, as it does when its own state is empty.
  const file = path.join(folder, readdirSync(folder)[0]);
  const kept = readFileSync(file);
  writeFileSync(file, "{}");
  assert.equal(text(await second.call("connect")), APPROVE_IN_BROWSER);
  writeFileSync(file, kept);
  await claude.call("query_records");
  await again;
  assert.deepEqual(await start({ address: server.address, folder }).tools(), ["query_records"]);
});

/** Starts the program as Claude does, in a home of its own, with the state of an approval. */
function launch(t, server, folder, ...started) {
  const home = scratch(t);
  mkdirSync(path.join(home, ".dataconnect"));
  folders.add(folder);
  symlinkSync(folder, path.join(home, ".dataconnect", "claude"));
  const child = spawn(process.execPath, [...started, server.address, "1.2.3", KEY], { env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    ask: (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`),
    answer: async () => JSON.parse((await lines.next()).value),
    end: () => new Promise((resolve) => {
      child.once("exit", resolve);
      child.stdin.end();
    }),
  };
}
const PROGRAM = fileURLToPath(new URL("../../claude-extension/dataconnect.mjs", import.meta.url));

test("Claude closes during a renewal: the program keeps the new key before it ends", async (t) => {
  let renewing;
  const started = new Promise((resolve) => { renewing = resolve; });
  const { folder, server } = await approved(t, { onRefresh: async () => {
    renewing();
    await new Promise((resolve) => setTimeout(resolve, 300));
  } });
  server.expireAccessToken();
  const program = launch(t, server, folder, PROGRAM);
  program.ask("tools/call", { name: "query_records" });
  await started;
  assert.equal(await program.end(), 0);
  assert.equal(text(await start({ address: server.address, folder }).call("query_records")), "answer to query_records");
  assert.equal(server.seen.refreshes, 1);
});

test("the program also runs when it is started through a link to its folder, or loaded by another program that puts its own words first", { skip: process.platform === "win32" }, async (t) => {
  const { folder, server } = await approved(t);
  const elsewhere = scratch(t);
  symlinkSync(path.dirname(PROGRAM), path.join(elsewhere, "link"));
  const loader = path.join(elsewhere, "loader.mjs");
  writeFileSync(loader, `await import(${JSON.stringify(new URL("../../claude-extension/dataconnect.mjs", import.meta.url).href)});`);
  for (const started of [[path.join(elsewhere, "link", "dataconnect.mjs")], [loader], [loader, PROGRAM, "--"]]) {
    const program = launch(t, server, folder, ...started);
    program.ask("tools/list", {});
    assert.equal((await program.answer()).result.tools[0].name, "query_records", started.join(" "));
    assert.equal(await program.end(), 0);
  }
});
