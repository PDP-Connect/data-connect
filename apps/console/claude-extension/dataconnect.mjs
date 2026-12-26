// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The program inside DataConnect.mcpb. Claude's desktop app starts it with its own Node.js and talks to it over stdin
// and stdout; it passes those messages to DataConnect on the same computer. It is one file with no dependencies, so the
// console can hand it out as it is (src/lib/claude-extension.ts) and a person can read what they install.
//
// Four rules:
// - It sends nothing that opens a door (a key, a code) before DataConnect has proven that it is the one at the other end
//   (see `exchange`). While DataConnect is closed, any program can answer at its address.
// - It answers Claude's start at once. Claude gives up on a program that waits, and an approval takes a person minutes.
// - It opens the browser by itself once, right after the install. Later only a call of its `connect` tool does.
// - Reading needs the same approval as for any other app: OAuth with PKCE, back to a loopback address (RFC 8252).

import { spawn } from "node:child_process";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { Agent, createServer, request as httpRequest } from "node:http";
import { connect as openConnection } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

/** The name the approval page and Apps show. The console's row for this assistant has the same name. */
export const CLIENT_NAME = "Claude desktop app";
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const APPROVAL_MS = 15 * 60_000;
/** How long the `connect` tool waits for the person before it answers. Claude stops waiting for a tool after some minutes. */
const CONNECT_WAIT_MS = 45_000;
const CALL_MS = 120_000;
const QUICK_MS = 5000;
/** A refresh token works once. An answer that comes after this is lost, and the access with it, so the wait is long. */
const RENEW_MS = 60_000;
/** Longer than a renewal can take: a lock older than this belongs to a program that was stopped. */
const LOCK_STALE_MS = 2 * RENEW_MS;
/** What stands before the 32 bytes of an Ed25519 public key in its usual file form (RFC 8410). */
const KEY_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
/** A proof is a few hundred bytes. The program that sends it is not known yet. */
const PROOF_BYTES = 4096;

export const NOT_RUNNING =
  "DataConnect does not answer at its usual address on this computer. Open it, then ask again. If it is open, add it to Claude again: in DataConnect, choose Connect an app.";
export const ACCESS_ENDED = "Claude’s access to your data has ended. Ask again to choose what it can read.";
export const APPROVE_IN_BROWSER = "DataConnect is open in the browser. Choose there what Claude may read, press Allow, then ask again.";
export const CONNECTED = "Connected. Claude can now read what was allowed. Look at the tools again and answer the question.";

const CONNECT_TOOL = {
  name: "connect",
  title: "Connect to DataConnect",
  description:
    "DataConnect holds the person's own records on this computer, and Claude cannot read them yet. Call this when the person asks about their own data. It opens DataConnect in their browser, where they choose what Claude may read.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

class NotRunning extends Error {}
class NoAccess extends Error {}

const base64url = (bytes) => Buffer.from(bytes).toString("base64url");
const said = (text, isError = false) => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });
const parsed = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What this program keeps between starts: one small file that only this person can read. */
function stateStore(folder, name) {
  const file = path.join(folder, `${createHash("sha256").update(name).digest("hex").slice(0, 16)}.json`);
  const working = new Set();
  return {
    /** Resolves when no locked work of this program is under way. */
    async idle() {
      while (working.size > 0) await Promise.allSettled(working);
    },
    async read() {
      try {
        return JSON.parse(await readFile(file, "utf8"));
      } catch {
        return null;
      }
    },
    async write(state) {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const next = `${file}.${process.pid}.${base64url(randomBytes(4))}`;
      await writeFile(next, JSON.stringify(state), { mode: 0o600 });
      await chmod(next, 0o600);
      await rename(next, file);
    },
    /** One at a time over all copies of this program: a refresh token works once, and Claude may start two copies. */
    locked(work) {
      const running = this.alone(work).finally(() => working.delete(running));
      working.add(running);
      return running;
    },
    async alone(work) {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const lock = `${file}.lock`;
      for (;;) {
        try {
          await mkdir(lock);
          break;
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          const age = await stat(lock).then((found) => Date.now() - found.mtimeMs, () => 0);
          // The clock may have been set back since.
          if (Math.abs(age) > LOCK_STALE_MS) await rmdir(lock).catch(() => {});
          else await sleep(100);
        }
      }
      try {
        return await work();
      } finally {
        await rmdir(lock).catch(() => {});
      }
    },
  };
}

/** Hands a web address to the system's browser. The address is one argument and never goes through a shell. */
function openInBrowser(url) {
  const [command, ...args] =
    process.platform === "darwin" ? ["open", url]
    : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url]
    : ["xdg-open", url];
  return new Promise((resolve) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}

const page = (title, text) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>:root{color-scheme:light dark;font:18px/1.5 system-ui,sans-serif}body{margin:20vh auto;max-width:32rem;padding:0 1.5rem}h1{font-size:1.5rem}</style><h1>${title}</h1><p>${text}</p></html>`;

/**
 * `key` is DataConnect's public key, as the file from DataConnect carries it (32 bytes, base64url).
 * @param {{ address: string, key: string, version: string, send: (message: object) => void, folder?: string, open?: (url: string) => Promise<boolean>, connectWaitMs?: number }} options
 */
export function createBridge({ address, key, version, send, folder = path.join(homedir(), ".dataconnect", "claude"), open = openInBrowser, connectWaitMs = CONNECT_WAIT_MS }) {
  const { origin, port } = new URL(address);
  const publicKey = createPublicKey({ key: Buffer.concat([KEY_PREFIX, Buffer.from(key, "base64url")]), format: "der", type: "spki" });
  const store = stateStore(folder, `${address} ${key}`);
  let protocol = PROTOCOL_VERSIONS[0];
  /** The approval that is under way, if any: its address, and a promise that says whether it was given. */
  let approval = null;

  /** The run of DataConnect that last proved it holds the port. */
  let proven = null;

  /** One connection to this computer. It is never replaced: a request that finds it closed fails, and nothing was sent. */
  function openLine() {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    let opened = false;
    agent.createConnection = (_options, done) => {
      if (opened) {
        process.nextTick(done, new Error("the connection was closed"));
        return undefined;
      }
      opened = true;
      // Not `localhost`: another program can hold the same port number at that name's other address (::1).
      return openConnection({ host: "127.0.0.1", port: Number(port) });
    };
    return agent;
  }

  function say(line, url, { method = "GET", headers = {}, body }, ms, most = Number.POSITIVE_INFINITY) {
    const { pathname, search } = new URL(url);
    return new Promise((resolve, reject) => {
      const asking = httpRequest({
        agent: line, headers: { ...headers, ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) }) },
        host: "127.0.0.1", method, path: `${pathname}${search}`, port, signal: AbortSignal.timeout(ms),
      }, (response) => {
        const parts = [];
        let size = 0;
        response.on("data", (part) => {
          size += part.length;
          if (size > most) response.destroy(new Error("the answer is too long"));
          else parts.push(part);
        });
        response.once("error", reject);
        response.once("end", () => resolve({ status: response.statusCode, text: Buffer.concat(parts).toString("utf8") }));
      });
      asking.once("error", reject);
      asking.end(body);
    });
  }

  /** Asks who is at the other end of this connection. The name of DataConnect's present run, or an error. */
  async function prove(line) {
    // The question waits in a file in this person's own folder, and the request only names it: a DataConnect on another
    // computer cannot read it, so nobody can pass its answer on (`this-computer-question.ts` in the server).
    const question = base64url(randomBytes(32));
    const ask = base64url(randomBytes(16));
    const file = path.join(folder, `ask-${ask}`);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(file, question, { flag: "wx", mode: 0o600 });
    const { status, text } = await say(line, `${origin}/owner/this-computer`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ask }),
    }, QUICK_MS, PROOF_BYTES).finally(() => rm(file, { force: true }));
    const proof = status === 200 ? JSON.parse(text) : {};
    // The same text as `thisComputerProofMessage` in the server, with the port this program used, not one it was told.
    const signed = Buffer.from(`dataconnect-this-computer-v1\n127.0.0.1:${port}\n${proof.console}\n${question}`);
    if (typeof proof.console !== "string" || !verify(null, signed, publicKey, Buffer.from(String(proof.signature), "base64url"))) {
      throw new Error("this is not DataConnect");
    }
    return proof.console;
  }

  /**
   * The only way out of this program. A true proof says that DataConnect holds the port now; another program may have
   * held it when this connection was opened, and pass the question on. So a request goes out only on a connection that
   * was opened after the same run of DataConnect had proven itself: a run keeps its port until it ends. The first
   * request, and the first one after DataConnect was started again, therefore take a second connection.
   */
  async function exchange(url, init, ms) {
    for (let left = 2; left > 0; left -= 1) {
      const before = proven;
      const line = openLine();
      let sent = false;
      try {
        const now = await prove(line);
        if (now === before) {
          sent = true;
          return await say(line, url, init, ms);
        }
        proven = now;
      } catch (error) {
        if (sent && ms > QUICK_MS && error.name === "AbortError") throw error;
        throw new NotRunning(NOT_RUNNING);
      } finally {
        line.destroy();
      }
    }
    throw new NotRunning(NOT_RUNNING);
  }

  async function json(url, init = {}, ms = QUICK_MS) {
    const { status, text } = await exchange(url, init, ms);
    // DataConnect answers 503 while it starts.
    if (status >= 500) throw new NotRunning(NOT_RUNNING);
    const body = parsed(text) ?? {};
    if (status < 200 || status > 299) throw Object.assign(new Error(body.error_description ?? body.error ?? `HTTP ${status}`), { oauth: body.error });
    return body;
  }

  /**
   * Where to register, approve and get tokens. DataConnect may also have an internet address and names that one in what
   * it publishes. The same pages answer here, so each path is used on this computer and nothing depends on that address.
   */
  async function endpoints() {
    const [server, resource] = await Promise.all([
      json(`${origin}/.well-known/oauth-authorization-server`),
      json(`${origin}/.well-known/oauth-protected-resource${new URL(address).pathname}`),
    ]);
    const here = (url) => {
      const { pathname, search } = new URL(url);
      return `${origin}${pathname}${search}`;
    };
    return {
      authorize: here(server.authorization_endpoint),
      issuer: server.issuer,
      register: here(server.registration_endpoint),
      resource: resource.resource,
      token: here(server.token_endpoint),
    };
  }

  const form = (fields) => ({
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString(),
  });

  async function saveTokens(clientId, tokens, before) {
    await store.write({
      ...before,
      client_id: clientId,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token ?? before?.refresh_token,
    });
  }

  /** Starts an approval, or returns the one under way. Resolves once the browser was asked to open. */
  function startApproval() {
    approval ??= beginApproval().catch((error) => {
      approval = null;
      throw error;
    });
    return approval;
  }

  async function beginApproval() {
    const at = await endpoints();
    const state = base64url(randomBytes(24));
    const verifier = base64url(randomBytes(48));
    let finish;
    const given = new Promise((resolve) => {
      finish = resolve;
    });
    let clientId;
    let redirect;
    let used = false;
    const listener = createServer(async (incoming, response) => {
      const url = new URL(incoming.url, "http://127.0.0.1");
      const answer = (status, title, text) => {
        response.writeHead(status, { "cache-control": "no-store", connection: "close", "content-type": "text/html; charset=utf-8" });
        response.end(page(title, text));
      };
      // Any page in the browser can send a request here. Only the one that carries this approval's state counts.
      if (url.pathname !== "/callback" || url.searchParams.get("state") !== state || used) {
        answer(404, "Nothing here", "Go back to Claude.");
        return;
      }
      used = true;
      const code = url.searchParams.get("code");
      const issuer = url.searchParams.get("iss");
      if (!code || (issuer !== null && issuer !== at.issuer)) {
        answer(200, "Claude was not given access", "Nothing was shared. You can close this tab.");
        finish(false);
        return;
      }
      try {
        await store.locked(async () => {
          const tokens = await json(at.token, form({
            client_id: clientId, code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirect, resource: at.resource,
          }), RENEW_MS);
          await saveTokens(clientId, tokens, null);
        });
        answer(200, "Claude can read what you allowed", "You can close this tab. Go back to Claude and ask your question.");
        finish(true);
      } catch {
        answer(200, "That did not work", "Nothing was shared. Go back to Claude and ask it to connect to DataConnect again.");
        finish(false);
      }
    });
    await new Promise((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    // Claude ends this program by closing its input; an approval that nobody answered must not keep it alive.
    listener.unref();
    const timer = setTimeout(() => finish(false), APPROVAL_MS);
    timer.unref();
    void given.then((ok) => {
      clearTimeout(timer);
      listener.close();
      approval = null;
      if (ok) toolsChanged();
    });
    try {
      redirect = `http://127.0.0.1:${listener.address().port}/callback`;
      // A new registration each time: one that DataConnect has since forgotten would end on an error page in the browser.
      ({ client_id: clientId } = await json(at.register, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: CLIENT_NAME,
          grant_types: ["authorization_code", "refresh_token"],
          redirect_uris: [redirect],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      }));
      const url = new URL(at.authorize);
      for (const [name, value] of Object.entries({
        client_id: clientId, code_challenge: base64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256",
        redirect_uri: redirect, resource: at.resource, response_type: "code", state,
      })) url.searchParams.set(name, value);
      return { given, opened: await open(url.href), url: url.href };
    } catch (error) {
      finish(false);
      throw error;
    }
  }

  /** A new access token for the one that was refused. Null when the access is over. */
  function renew(refused) {
    return store.locked(async () => {
      const state = await store.read();
      // Another copy of this program renewed it, or the person approved again, while this one waited.
      if (state?.access_token && state.access_token !== refused) return state.access_token;
      if (!state?.refresh_token) return null;
      const at = await endpoints();
      try {
        const tokens = await json(at.token, form({ client_id: state.client_id, grant_type: "refresh_token", refresh_token: state.refresh_token, resource: at.resource }), RENEW_MS);
        await saveTokens(state.client_id, tokens, state);
        return tokens.access_token;
      } catch (error) {
        if (error.oauth === "invalid_grant" || error.oauth === "invalid_client") return null;
        throw error;
      }
    });
  }

  function post(message, token, ms) {
    return exchange(address, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "mcp-protocol-version": protocol,
      },
      body: JSON.stringify(message),
    }, ms).catch((error) => {
      throw error instanceof NotRunning ? error : new Error("DataConnect took too long to answer. Ask for less at once, or try again.");
    });
  }

  /** Writes down that the access is over. False when an approval came in the meantime: that one stays. */
  function forget(refused) {
    return store.locked(async () => {
      const now = await store.read();
      if (now?.access_token && now.access_token !== refused) return false;
      // The empty state stays, so the next start does not open the browser by itself.
      await store.write({});
      return true;
    });
  }

  /** Passes one message to DataConnect and returns its reply. */
  async function pass(message, ms = CALL_MS) {
    let token = (await store.read())?.access_token;
    if (!token) throw new NoAccess(ACCESS_ENDED);
    let response = await post(message, token, ms);
    if (response.status === 401) {
      const renewed = await renew(token);
      if (renewed) {
        token = renewed;
        response = await post(message, token, ms);
      }
      if (response.status === 401) {
        if (!(await forget(token))) return pass(message, ms);
        toolsChanged();
        throw new NoAccess(ACCESS_ENDED);
      }
    }
    if (response.status >= 500) throw new NotRunning(NOT_RUNNING);
    const reply = parsed(response.text);
    if (reply?.jsonrpc !== "2.0") throw new Error(reply?.error?.message ?? `DataConnect answered with HTTP ${response.status}.`);
    return reply;
  }

  const toolsChanged = () => send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });

  async function connect() {
    if ((await store.read())?.access_token) {
      toolsChanged();
      return said(CONNECTED);
    }
    const { given, opened, url } = await startApproval();
    if (!opened) return said(`${APPROVE_IN_BROWSER} The browser did not open. The address to open is ${url}`);
    const answer = await Promise.race([given, sleep(connectWaitMs).then(() => null)]);
    if (answer === null) return said(APPROVE_IN_BROWSER);
    return answer ? said(CONNECTED) : said("The person did not give access. Nothing was shared.");
  }

  async function initialize(params) {
    if (PROTOCOL_VERSIONS.includes(params?.protocolVersion)) protocol = params.protocolVersion;
    // DataConnect's own words on how to use its tools, when it can be asked at once.
    const reply = await pass({ jsonrpc: "2.0", id: 0, method: "initialize", params: { ...params, protocolVersion: protocol } }, QUICK_MS).catch(() => null);
    return {
      protocolVersion: protocol,
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: "dataconnect", title: "DataConnect", version },
      ...(reply?.result?.instructions ? { instructions: reply.result.instructions } : {}),
    };
  }

  /** The tools DataConnect offers. While it is closed, the last list stays, so that a question gets "open DataConnect". */
  async function listTools(message) {
    const state = await store.read();
    if (!state?.access_token) return { tools: [CONNECT_TOOL] };
    try {
      const { result } = await pass(message);
      if (!result) return { tools: state.tools ?? [] };
      if (JSON.stringify(result.tools) !== JSON.stringify(state.tools)) {
        await store.locked(async () => {
          const now = await store.read();
          if (now?.access_token) await store.write({ ...now, tools: result.tools });
        });
      }
      return result;
    } catch (error) {
      if (error instanceof NoAccess) return { tools: [CONNECT_TOOL] };
      return { tools: state.tools ?? [CONNECT_TOOL] };
    }
  }

  async function callTool(message) {
    try {
      if (message.params?.name === CONNECT_TOOL.name) return { result: await connect() };
      const { result, error } = await pass(message);
      return error ? { error } : { result };
    } catch (error) {
      return { result: said(error.message, true) };
    }
  }

  /** The first start after the install: ask for the approval now, while the person is there. */
  async function firstStart() {
    if ((await store.read()) !== null) return;
    try {
      // Claude may start two copies at once: one of them asks.
      await store.locked(async () => {
        if ((await store.read()) !== null) return;
        await startApproval();
        await store.write({});
      });
    } catch {
      // DataConnect is closed: `connect` asks when the person first needs it.
    }
  }

  async function answer(message) {
    switch (message.method) {
      case "initialize": return { result: await initialize(message.params) };
      case "ping": return { result: {} };
      case "tools/list": return { result: await listTools(message) };
      case "tools/call": return callTool(message);
      default: return { error: { code: -32601, message: "Method not found" } };
    }
  }

  async function receive(message) {
    if (message?.method === "notifications/initialized") {
      await firstStart();
      return;
    }
    if (message?.id === undefined || typeof message.method !== "string") return;
    const outcome = await answer(message).catch((error) => ({ error: { code: -32603, message: error.message } }));
    send({ jsonrpc: "2.0", id: message.id, ...outcome });
  }

  return { receive, idle: () => store.idle() };
}

function main([address, version, key]) {
  const { receive, idle } = createBridge({ address, key, version, send: (message) => process.stdout.write(`${JSON.stringify(message)}\n`) });
  createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    void receive(message);
  }).on("close", end);
  // A renewal under way ends first: the old refresh token is used up, and the new one is only in its answer.
  function end() {
    void Promise.race([idle(), sleep(RENEW_MS)]).then(() => process.exit(0));
  }
  process.on("SIGTERM", end);
}

// Claude may start this file through a link to its folder, or load it from a program of its own, which can put words
// of its own before the manifest's. What stays the same is what the manifest gives it, beginning with the address.
const given = process.argv.findIndex((word) => /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(word));
if (given !== -1) main(process.argv.slice(given));
