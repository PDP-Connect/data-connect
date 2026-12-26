// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { askFromThisComputer } from "../server/this-computer-question.ts";
import { respondToConsoleProof } from "../server/reachability/console-proof.ts";
import { INSTANCE_PROOF_DOMAIN, THIS_COMPUTER_PROOF_DOMAIN } from "../server/instance-identity.ts";
import { startDesktopReachability } from "../server/reachability/desktop-host.ts";
import { projectHostSettings } from "../server/reachability/host-settings.ts";
import { settleDesktopGozarHome } from "../server/reachability/socket-home.ts";
import { parseDesktopLanPauseReason, readPausedSameWifiAddress } from "../server/reachability/lan-pause.ts";
import { CHOSEN_WAY_FILE } from "../server/reachability/socket-home.ts";
import { ownerPasswordOwnerSetMarkerPath } from "../server/owner-password-owner-set.ts";
import { offRemoteAccessConfig } from "../server/remote-access-config.ts";
import { mountOwnerReachability } from "../server/routes/owner-reachability.ts";
import { createHostSecretBackend, createSealedSecretBackend } from "../server/reachability/secret-backend.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { privateTempRoot } from "./helpers/private-temp-root.ts";
import { scriptedRouteLibrary, snapshotOf } from "./helpers/scripted-route-library.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";

const scratch = () => privateTempRoot("rhd-");

/** A console that proves itself, with the leases and settings that the desktop app gives its server. */
async function supervisedConsole(t: TestContext) {
  const root = await scratch();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "unified");
  const env = {
    PDPP_DATA_DIR: dataDir,
    // The account is the scratch folder: nothing here may resolve a path in the real home.
    HOME: root,
    USERPROFILE: root,
    XDG_STATE_HOME: join(root, "state"),
    PDPP_MANAGED_DESKTOP_HOST: "1",
    PDPP_OWNER_CREDENTIAL_REVEAL_PROOF: randomBytes(32).toString("hex"),
    HOSTNAME: "127.0.0.1",
    PORT: "",
    PDPP_OWNER_PASSWORD: randomBytes(32).toString("hex"),
    PDPP_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const identity = { proven: true };
  const console = createServer((request, response) => {
    if (!identity.proven) {
      response.writeHead(204).end();
      return;
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(request.headers)) if (typeof value === "string") headers.set(key, value);
    const answer = respondToConsoleProof(new Request("http://127.0.0.1", { headers }));
    response.writeHead(answer.status, Object.fromEntries(answer.headers)).end();
  }).listen(0, "127.0.0.1");
  await once(console, "listening");
  t.after(() => console[Symbol.asyncDispose]());
  const address = console.address();
  assert.ok(address && typeof address === "object");
  process.env.PORT = String(address.port);
  const leases = join(root, "run");
  await Promise.all([mkdir(dataDir), mkdir(leases)]);
  const lease = { pid: process.ppid, owner_pid: process.pid, owner_started_at_ticks: 123, port: address.port };
  await writeFile(join(leases, "console.json"), JSON.stringify({ ...lease, label: "console" }));
  const reference = (pid: number) => writeFile(join(leases, "reference-implementation.json"), JSON.stringify({
    ...lease, pid, label: "reference-implementation",
  }));
  return { address, dataDir, identity, reference };
}

test("a program on this computer is told the port the server sees its own console on, signed, and nothing else", async (t) => {
  const { address, dataDir, identity, reference } = await supervisedConsole(t);
  await reference(process.ppid);
  const { startServer } = await import("../server/index.ts");
  const startup = await startServer({ asPort: 0, rsPort: 0, dbPath: ":memory:", bindHost: "127.0.0.1", quiet: true, ownerAuthPassword: "" });
  try {
    // What the server says of its own console to a program on this computer, before that program sends a key.
    const send = (body: object, headers: Record<string, string> = {}, port = startup.asPort) =>
      new Promise<{ body: Record<string, unknown>; status: number }>((resolve, reject) => {
        const asking = httpRequest({
          headers: { "content-type": "application/json", ...headers }, host: "127.0.0.1", method: "POST", path: "/owner/this-computer", port,
        }, (response) => {
          let text = "";
          response.on("data", (part) => { text += part; });
          response.on("end", () => resolve({ body: JSON.parse(text), status: response.statusCode ?? 0 }));
        });
        asking.once("error", reject);
        asking.end(JSON.stringify(body));
      });
    const folder = join(process.env.HOME!, ".dataconnect", "claude");
    const ask = (more: object = {}, headers: Record<string, string> = {}, port?: number) => askFromThisComputer(async (name) => {
      const question = await readFile(join(folder, `ask-${name}`), "utf8");
      return { ...(await send({ ask: name, ...more }, headers, port)), question };
    });
    const signs = (body: Record<string, unknown>, text: string) => verify(null, Buffer.from(text), createPublicKey({
      format: "der", key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(String(body.public_key), "base64url")]), type: "spki",
    }), Buffer.from(String(body.signature), "base64url"));
    const first = await ask();
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.port, address.port);
    const answered = (port: number, question: string) => `dataconnect-this-computer-v1\n127.0.0.1:${port}\n${first.body.console}\n${question}`;
    assert.ok(signs(first.body, answered(address.port, first.question)));
    assert.equal(first.body.offered, false, "the switch is off until the person turns it on");
    // From elsewhere nobody can leave a question here. The gate in front of DataConnect's own ways gives this computer's
    // address, and the visitor chooses the host name: nothing in the request tells.
    const { createGate } = await import(new URL("gate.mjs", import.meta.resolve("@tnunamak/gozar")).href) as {
      createGate: (port: number) => Promise<{ close: () => Promise<void>; port: number }>;
    };
    const gate = await createGate(startup.asPort);
    try {
      const old = { ask: randomBytes(16).toString("base64url"), nonce: randomBytes(32).toString("base64url") };
      for (const [headers, port] of [[{}, gate.port], [{ host: "127.0.0.1:7664" }, gate.port], [{ host: "data.example" }, gate.port], [{}, startup.asPort]] as const) {
        const answer = await send(old, headers, port);
        assert.equal(answer.status, 404, JSON.stringify(headers));
        assert.doesNotMatch(JSON.stringify(answer.body), /signature|public_key|offered/u);
      }
      // This account's own program is answered on every way: it is on this computer.
      assert.equal((await ask({}, {}, gate.port)).status, 200);
    } finally {
      await gate.close();
    }
    // Another program on another port that passes the question on gets a signature for the real port only.
    const passedOn = await ask({ port: 1 }, { host: "127.0.0.1:1", "x-forwarded-host": "127.0.0.1:1", "x-forwarded-port": "1" });
    assert.equal(passedOn.body.port, address.port);
    assert.ok(!signs(passedOn.body, answered(1, passedOn.question)));
    assert.equal(passedOn.body.console, first.body.console, "one run keeps its name");
    // Only a plain file with a question, under a plain name.
    const secret = join(folder, "secret");
    await writeFile(secret, "s".repeat(43));
    const named = (letter: string) => letter.repeat(22);
    await Promise.all([
      symlink(secret, join(folder, `ask-${named("l")}`)), mkdir(join(folder, `ask-${named("d")}`)),
      writeFile(join(folder, `ask-${named("s")}`), "short"), writeFile(join(folder, `ask-${named("o")}`), "not base64url! ".repeat(3).slice(0, 43)),
    ]);
    for (const name of [undefined, 7, "", "../secret", `${named("l")}/../secret`, named("l"), named("d"), named("s"), named("o")]) {
      assert.equal((await send({ ask: name })).status, 404, String(name));
    }
    // Neither of the server's two proofs can pass for the other.
    assert.notEqual(THIS_COMPUTER_PROOF_DOMAIN, INSTANCE_PROOF_DOMAIN);
    await writeFile(join(dataDir, "early-features.json"), JSON.stringify({ claudeDesktop: true }));
    assert.equal((await ask()).body.offered, true);
    // Another program holds the port: the server signs nothing.
    identity.proven = false;
    const refused = await ask();
    assert.deepEqual([refused.status, refused.body.signature], [404, undefined]);
    // Another start of the desktop app owns the console now.
    identity.proven = true;
    await reference(process.ppid + 1);
    assert.equal((await ask()).status, 404);
  } finally {
    await closeTestServer(startup);
  }
});

test("desktop host accepts the owned console port only with the current parent lease and proof", async (t) => {
  const { address, dataDir, identity, reference } = await supervisedConsole(t);
  const input = { dataDir, bindHost: "127.0.0.1", owner: "owned-fixture", passwordConfigured: true };
  await reference(process.ppid + 1);
  assert.equal(await startDesktopReachability(input), undefined);
  await reference(process.ppid);
  assert.equal(await startDesktopReachability({ ...input, bindHost: "0.0.0.0" }), undefined);
  const host = await startDesktopReachability(input);
  assert.ok(host?.service);
  assert.deepEqual(await host.hostSettings!.read().then(value => value.target), {
    known: true, value: `127.0.0.1:${address.port}`,
  });
  assert.deepEqual(host.hostCapabilities?.["installer.execute"], { known: true, value: false });
  assert.deepEqual(host.hostCapabilities?.["secrets.backend"], { known: true, value: true });
  // A session lasts while DataConnect runs (the library renews it); a lasting route is not this host's.
  assert.deepEqual(host.hostCapabilities?.["runtime.session"], { known: true, value: true });
  assert.deepEqual(host.hostCapabilities?.["runtime.attached"], { known: true, value: true });
  assert.deepEqual(host.hostCapabilities?.["runtime.durable"], { known: true, value: false });
  // Exercise the real startup path with no injected reachability service.
  const { startServer } = await import("../server/index.ts");
  const startup = await startServer({
    asPort: 0, rsPort: 0, dbPath: ":memory:", bindHost: "127.0.0.1", quiet: true,
    ownerAuthPassword: "",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
  });
  try {
    await startup.reachabilityRecoveryDone;
    const post = async (path: string, body: Record<string, string>) => (
      await fetch(`http://127.0.0.1:${startup.asPort}${path}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      })
    ).json() as Promise<Record<string, string>>;
    const device = await post("/oauth/device_authorization", { client_id: "cli_longview" });
    assert.ok(device.device_code && device.user_code);
    await fetch(`http://127.0.0.1:${startup.asPort}/device/approve`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_code: device.user_code, subject_id: "owner_local" }),
    });
    const token = await post("/oauth/token", {
      client_id: "cli_longview", grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: device.device_code,
    });
    assert.ok(token.access_token);
    const endpoint = `http://127.0.0.1:${startup.rsPort}/v1/owner/reachability/host-settings`;
    assert.equal((await fetch(endpoint)).status, 401);
    const result = await fetch(endpoint, { headers: { Authorization: `Bearer ${token.access_token}` } });
    assert.equal(result.status, 200);
    assert.deepEqual((await result.json() as { data: { value: { target: unknown } } }).data.value.target,
      { known: true, value: `127.0.0.1:${address.port}` });
  } finally {
    await closeTestServer(startup);
  }
  identity.proven = false;
  assert.equal(await host.hostSettings!.read().then(value => value.target.known), false);
});

test("the supervised LAN pause reasons reach the host-settings read without becoming a saved preference", async (t) => {
  const root = await scratch();
  const dataDir = join(root, "unified");
  const leases = join(root, "run");
  const reasonEnv = "PDPP_DESKTOP_LAN_PAUSED";
  const env = {
    HOME: root,
    USERPROFILE: root,
    XDG_STATE_HOME: join(root, "state"),
    PDPP_DATA_DIR: dataDir,
    PDPP_MANAGED_DESKTOP_HOST: "1",
    PDPP_OWNER_CREDENTIAL_REVEAL_PROOF: randomBytes(32).toString("hex"),
  };
  const previous = Object.fromEntries([...Object.keys(env), reasonEnv].map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([mkdir(dataDir), mkdir(leases)]);
  // Only the RI's real parent lease is needed. With no console lease this fixture makes no HTTP probe.
  await writeFile(join(leases, "reference-implementation.json"), JSON.stringify({
    label: "reference-implementation", pid: process.ppid, owner_pid: process.pid, owner_started_at_ticks: 123, port: 12345,
  }));
  const configPath = join(dataDir, "remote-access.json");
  let previousRevision: string | undefined;
  for (const reason of ["no_network", "public_address", "retired"] as const) {
    await writeFile(configPath, JSON.stringify({ posture: "my_devices_only", console_port: null }));
    process.env[reasonEnv] = reason;
    const host = await startDesktopReachability({
      dataDir, bindHost: "127.0.0.1", owner: "lan-pause-fixture", passwordConfigured: false,
    });
    assert.ok(host?.service);
    try {
      const projected = projectHostSettings(await host.hostSettings!.read());
      assert.equal(projected.mode, "lan");
      assert.equal(projected.lanPaused, reason);
      assert.deepEqual(await readPausedSameWifiAddress("http://127.0.0.1:12345/mcp", false, host.readPausedLanReason),
        reason === "retired" ? undefined : reason, "Connect treats a mode that is no longer offered as off");
      assert.notEqual(projected.revision, previousRevision);
      previousRevision = projected.revision;
      const saved = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
      assert.equal(saved.posture, "my_devices_only");
      assert.equal(Object.hasOwn(saved, "lan_paused"), false);
      await writeFile(configPath, JSON.stringify(offRemoteAccessConfig()));
      const off = await host.hostSettings!.read();
      assert.equal(Object.hasOwn(projectHostSettings(off), "lanPaused"), false);
      assert.equal(await host.readPausedLanReason?.(), undefined);
    } finally {
      await host.service.release(0);
    }
  }
});

test("remote access settings that cannot be read count as on until the owner turns them off", async (t) => {
  const root = await scratch();
  const dataDir = join(root, "unified");
  const leases = join(root, "run");
  const env = {
    HOME: root,
    USERPROFILE: root,
    XDG_STATE_HOME: join(root, "state"),
    PDPP_DATA_DIR: dataDir,
    PDPP_MANAGED_DESKTOP_HOST: "1",
    PDPP_OWNER_CREDENTIAL_REVEAL_PROOF: randomBytes(32).toString("hex"),
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([mkdir(dataDir), mkdir(leases)]);
  await writeFile(join(leases, "reference-implementation.json"), JSON.stringify({
    label: "reference-implementation", pid: process.ppid, owner_pid: process.pid, owner_started_at_ticks: 123, port: 12345,
  }));
  const configPath = join(dataDir, "remote-access.json");
  const host = await startDesktopReachability({
    dataDir, bindHost: "127.0.0.1", owner: "unreadable-fixture", passwordConfigured: false,
  });
  assert.ok(host?.service);
  try {
    for (const damaged of ["", '{"posture":"public_u', '{"posture":"public_url"}']) {
      await writeFile(configPath, damaged);
      const settings = projectHostSettings(await host.hostSettings!.read());
      assert.equal(settings.unreadable, true);
      assert.notEqual(settings.mode, "off");
      const off = projectHostSettings(await host.hostSettings!.apply({ expectedRevision: settings.revision, mode: "off", port: null }));
      assert.equal(off.mode, "off");
      assert.equal(Object.hasOwn(off, "unreadable"), false);
      assert.notEqual(off.revision, settings.revision);
      assert.equal((JSON.parse(await readFile(configPath, "utf8")) as { posture: string }).posture, "off");
      const kept = (await readdir(dataDir)).filter((name) => name.startsWith("remote-access.json.unreadable-"));
      assert.equal(kept.length, 1);
      assert.equal(await readFile(join(dataDir, kept[0]!), "utf8"), damaged, "Turn off keeps the file it replaces");
      await rm(join(dataDir, kept[0]!));
    }
  } finally {
    await host.service.release(0);
  }
});

test("settings that cannot be read at a start close the route and keep the owner's way, until Turn off forgets it", async (t) => {
  const root = await scratch();
  const dataDir = join(root, "unified");
  const leases = join(root, "run");
  const env = {
    HOME: root,
    USERPROFILE: root,
    XDG_STATE_HOME: join(root, "state"),
    PDPP_DATA_DIR: dataDir,
    PDPP_MANAGED_DESKTOP_HOST: "1",
    PDPP_OWNER_CREDENTIAL_REVEAL_PROOF: randomBytes(32).toString("hex"),
    HOSTNAME: "127.0.0.1",
    PORT: "",
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const console = createServer((request, response) => {
    const headers = new Headers();
    for (const [key, value] of Object.entries(request.headers)) if (typeof value === "string") headers.set(key, value);
    const answer = respondToConsoleProof(new Request("http://127.0.0.1", { headers }));
    response.writeHead(answer.status, Object.fromEntries(answer.headers)).end();
  }).listen(0, "127.0.0.1");
  await once(console, "listening");
  t.after(() => console[Symbol.asyncDispose]());
  const address = console.address();
  assert.ok(address && typeof address === "object");
  process.env.PORT = String(address.port);
  await Promise.all([mkdir(join(dataDir, "reachability"), { recursive: true, mode: 0o700 }), mkdir(leases)]);
  for (const label of ["console", "reference-implementation"]) {
    await writeFile(join(leases, `${label}.json`), JSON.stringify({
      label, pid: process.ppid, owner_pid: process.pid, owner_started_at_ticks: 123, port: address.port,
    }));
  }
  await writeFile(ownerPasswordOwnerSetMarkerPath(dataDir), "{}");
  const configPath = join(dataDir, "remote-access.json");
  const wayPath = join(dataDir, "reachability", CHOSEN_WAY_FILE);
  const way = { address: "https://first.example", need: "internet", way: "fixture-way:session" };
  // An install that has a saved way has started before, so it has recorded where remote access keeps its files.
  await settleDesktopGozarHome(dataDir);
  await writeFile(wayPath, JSON.stringify(way));

  // One start of the desktop's own host, gate and settings. Only the relay library is a stand-in; it remembers,
  // as the library does, whether the route was left on.
  let leftOn = true;
  const start = async () => {
    const host = await startDesktopReachability({ dataDir, bindHost: "127.0.0.1", owner: "held-fixture", passwordConfigured: true });
    assert.ok(host?.service);
    const scripted = scriptedRouteLibrary({ settle: async () => snapshotOf(leftOn ? { exposure: "unknown", intent: "on" } : {}) });
    Reflect.set(host.service, "library", scripted.library);
    await host.service.boot();
    leftOn = host.service.snapshot()?.intent === "on";
    return { host, routes: scripted.routes, service: host.service };
  };

  // (a) The file cannot be read at one start.
  await writeFile(configPath, '{"posture":"of');
  const failed = await start();
  assert.equal(failed.routes.length, 0, "no route opens");
  assert.equal(failed.service.exposure(), "none");
  const status = failed.service.stayOn();
  if (status.state !== "off-since") {
    const [settings, savedWay, refusal] = await Promise.all([
      failed.host.hostSettings!.read(),
      readFile(wayPath, "utf8").catch(String),
      failed.service.start(way).then(() => "none, it opened", (error) => (error as { code?: string }).code ?? String(error)),
    ]);
    assert.fail(`the settings do not read as "off since": ${JSON.stringify({ refusal, savedWay, settings, snapshot: failed.service.snapshot(), status })}`);
  }
  assert.equal(status.cause, "host_settings_unreadable");
  assert.deepEqual(JSON.parse(await readFile(wayPath, "utf8")), { ...way, held: true }, "the owner's way and address are kept");
  await assert.rejects(failed.service.start(way), { code: "host_settings_unreadable" }, "no route can be opened while they count as on");
  await failed.service.release(0);

  // The next start reads it: the same way and address are back.
  await writeFile(configPath, JSON.stringify(offRemoteAccessConfig()));
  const good = await start();
  assert.equal(good.routes.length, 1);
  assert.equal(good.routes[0]!.request.way, way.way);
  assert.deepEqual(JSON.parse(await readFile(wayPath, "utf8")), way);
  await good.service.release(0);

  // (b) Unreadable again, and the owner presses Turn off on the notice.
  await writeFile(configPath, '{"posture":"of');
  const again = await start();
  type Answer = { json(value: unknown): void; setHeader(): void; status(code: number): Answer };
  const handlers = new Map<string, (request: unknown, response: Answer) => Promise<void>>();
  const register = (method: string) => (path: string, ...rest: unknown[]) => void handlers.set(`${method} ${path}`, rest.at(-1) as never);
  const allow = () => undefined;
  mountOwnerReachability({ get: register("GET"), post: register("POST") } as never, {
    hostSettings: again.host.hostSettings!, hostSettingsDisconnect: true, service: again.service,
    requireAdmin: allow, requireAdminBearer: allow, requireOwner: allow, requireToken: allow,
  });
  const settings = await again.host.hostSettings!.read();
  assert.equal(settings.unreadable, true);
  let code = 200;
  let sent: unknown;
  const response: Answer = { json: (value) => void (sent = value), setHeader() {}, status: (value) => ((code = value), response) };
  await handlers.get("POST /v1/owner/reachability/host-settings")!(
    { body: { acknowledgeDisconnect: true, expectedRevision: settings.revision, mode: "off", port: null } }, response);
  assert.equal(code, 200, JSON.stringify(sent));
  assert.equal((sent as { data: { mode: string } }).data.mode, "off");
  await again.service.release(0);
  leftOn = false;
  const after = await start();
  assert.equal(after.routes.length, 0, "Turn off holds over a restart");
  assert.equal(after.service.stayOn().state, "off");
  await after.service.release(0);
});

test("an unrelated Connect address has no paused LAN reason", async () => {
  for (const invalid of [undefined, "1", "0", "private", "no_network "]) {
    assert.equal(parseDesktopLanPauseReason(invalid), undefined);
  }
  let reads = 0;
  const read = async () => {
    reads++;
    return "public_address" as const;
  };
  assert.equal(await readPausedSameWifiAddress("http://127.0.0.1:12345/mcp", true, read), undefined);
  assert.equal(await readPausedSameWifiAddress("https://example.test/mcp", false, read), undefined);
  assert.equal(await readPausedSameWifiAddress("http://192.168.1.9:12345/mcp", false, read), undefined);
  assert.equal(await readPausedSameWifiAddress("http://127.0.0.1:12345/mcp?other=1", false, read), undefined);
  assert.equal(await readPausedSameWifiAddress(null, false, read), undefined);
  assert.equal(reads, 0);
  assert.equal(await readPausedSameWifiAddress("http://127.0.0.1:12345/mcp", false, undefined), undefined);
  assert.equal(await readPausedSameWifiAddress("http://127.0.0.1:12345/mcp", false, read), "public_address");
  assert.equal(reads, 1);
});

test("desktop custody seals bytes, scopes access and survives reopening with the same key", async (t) => {
  const root = await scratch();
  const key = randomBytes(32).toString("hex");
  const before = process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY;
  process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = key;
  t.after(async () => {
    if (before === undefined) delete process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY;
    else process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = before;
    await rm(root, { recursive: true, force: true });
  });
  const bytes = randomBytes(32);
  const scopeId = "owner-scoped";
  const first = createHostSecretBackend(createSealedSecretBackend(root));
  const { handle } = await first.put({ scopeId, inputId: "input", revision: "revision", bytes });
  const [entry] = await readdir(root);
  assert.ok(entry);
  const encrypted = await readFile(join(root, entry));
  assert.ok(!encrypted.includes(bytes));
  assert.ok(!encrypted.includes(bytes.toString("base64")));
  const reopened = createHostSecretBackend(createSealedSecretBackend(root));
  const ref = { scopeId, handle };
  assert.deepEqual(await reopened.presence({ scopeId: "different", handle }), { known: true, value: false });
  assert.equal(await reopened.withSecret(ref, async value => Buffer.from(value).equals(bytes)), true);
  process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  assert.deepEqual(await reopened.presence(ref), { known: false, reason: "secret_backend_locked" });
  await assert.rejects(reopened.delete(ref), { code: "secret_backend_locked" });
  process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = key;
  assert.deepEqual(await reopened.delete(ref), { deleted: true });
  assert.deepEqual(await reopened.presence(ref), { known: true, value: false });
});

// The Linux launchers execve into the server, so the pid a lease names is the
// server's own pid and its parent is the app, not the launcher. The launcher
// records its pid in PDPP_LAUNCHER_PID before it execs; both servers key their
// identity checks on it instead of assuming the launcher is their parent.
test("desktop host accepts an exec'd launcher whose lease names the server's own pid", async (t) => {
  const root = await scratch();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "unified");
  const env = {
    PDPP_DATA_DIR: dataDir,
    // The account is the scratch folder: nothing here may resolve a path in the real home.
    HOME: root,
    USERPROFILE: root,
    XDG_STATE_HOME: join(root, "state"),
    PDPP_MANAGED_DESKTOP_HOST: "1",
    PDPP_OWNER_CREDENTIAL_REVEAL_PROOF: randomBytes(32).toString("hex"),
    PDPP_LAUNCHER_PID: String(process.pid),
    HOSTNAME: "127.0.0.1",
    PORT: "",
    PDPP_OWNER_PASSWORD: randomBytes(32).toString("hex"),
    PDPP_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const console = createServer((request, response) => {
    const headers = new Headers();
    for (const [key, value] of Object.entries(request.headers)) if (typeof value === "string") headers.set(key, value);
    const answer = respondToConsoleProof(new Request("http://127.0.0.1", { headers }));
    response.writeHead(answer.status, Object.fromEntries(answer.headers)).end();
  }).listen(0, "127.0.0.1");
  await once(console, "listening");
  t.after(() => console[Symbol.asyncDispose]());
  const address = console.address();
  assert.ok(address && typeof address === "object");
  process.env.PORT = String(address.port);
  const leases = join(root, "run");
  await Promise.all([mkdir(dataDir), mkdir(leases)]);
  const lease = { pid: process.pid, owner_pid: process.ppid, owner_started_at_ticks: 123, port: address.port };
  await writeFile(join(leases, "console.json"), JSON.stringify({ ...lease, label: "console" }));
  const reference = (pid: number) => writeFile(join(leases, "reference-implementation.json"), JSON.stringify({
    ...lease, pid, label: "reference-implementation",
  }));
  const input = { dataDir, bindHost: "127.0.0.1", owner: "owned-fixture", passwordConfigured: true };
  await reference(process.pid + 1);
  assert.equal(await startDesktopReachability(input), undefined);
  await reference(process.pid);
  const host = await startDesktopReachability(input);
  assert.ok(host?.service, "service starts when the lease names the exec'd server's own pid");
  assert.deepEqual(await host.hostSettings!.read().then(value => value.target), {
    known: true, value: `127.0.0.1:${address.port}`,
  });
});

test("desktop host repairs group- and other-writable state folders inside the data directory at start", async (t) => {
  const root = await scratch();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "unified");
  const outside = join(root, "outside");
  const home = join(dataDir, "reachability");
  await Promise.all([
    mkdir(home, { recursive: true, mode: 0o777 }),
    mkdir(outside, { recursive: true, mode: 0o777 }),
  ]);
  await chmod(home, 0o777);
  await chmod(outside, 0o777);

  const env = {
    PDPP_DATA_DIR: dataDir,
    // The account is the scratch folder: nothing here may resolve a path in the real home.
    HOME: root,
    USERPROFILE: root,
    XDG_STATE_HOME: join(root, "state"),
    // Keeps the home under the scratch folder, not the account's real home.
    PDPP_REACHABILITY_HOME: home,
    PDPP_MANAGED_DESKTOP_HOST: "1",
    PDPP_OWNER_CREDENTIAL_REVEAL_PROOF: randomBytes(32).toString("hex"),
    HOSTNAME: "127.0.0.1",
    PORT: "",
    PDPP_OWNER_PASSWORD: randomBytes(32).toString("hex"),
    PDPP_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const leases = join(root, "run");
  await mkdir(leases, { recursive: true });
  const lease = { pid: process.ppid, owner_pid: process.pid, owner_started_at_ticks: 123, port: 12345 };
  await writeFile(join(leases, "console.json"), JSON.stringify({ ...lease, label: "console" }));
  await writeFile(join(leases, "reference-implementation.json"), JSON.stringify({
    ...lease, pid: process.ppid, label: "reference-implementation",
  }));

  const input = { dataDir, bindHost: "127.0.0.1", owner: "owned-fixture", passwordConfigured: true };
  const host = await startDesktopReachability(input);
  assert.ok(host?.statePaths);

  const homeMode = (await lstat(home)).mode & 0o777;
  const outsideMode = (await lstat(outside)).mode & 0o777;

  assert.equal(homeMode & 0o022, 0, "state folder inside dataDir had group and other write bits stripped");
  assert.equal(outsideMode, 0o777, "folder outside dataDir is unchanged");

  const report = await host.statePaths.inspect();
  assert.deepEqual(report.paths, []);
  assert.equal(report.home, home, "diagnostics name the home set by hand, not the default one");
});
