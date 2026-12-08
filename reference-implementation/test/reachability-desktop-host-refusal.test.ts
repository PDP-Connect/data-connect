// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// When the home for remote access cannot be settled, the desktop host builds nothing that can create or read
// an identity, keeps the rest of the server starting, and remote access reports why.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { respondToConsoleProof } from "../server/reachability/console-proof.ts";
import { homeRefusal, startDesktopReachability } from "../server/reachability/desktop-host.ts";
import { ReachabilityError } from "../server/reachability/approvals.ts";
import { mountOwnerReachability, publicReachabilityError } from "../server/routes/owner-reachability.ts";

async function started(t: test.TestContext, setting: Record<string, string>, prepare: (dataDir: string) => Promise<void>) {
  const parent = process.env.TEST_TMPDIR ?? join(homedir(), ".tmp");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(parent, "rhr-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "unified");
  const env: Record<string, string> = {
    PDPP_DATA_DIR: dataDir, HOME: root, USERPROFILE: root, XDG_STATE_HOME: join(root, "state"),
    PDPP_MANAGED_DESKTOP_HOST: "1", PDPP_OWNER_CREDENTIAL_REVEAL_PROOF: randomBytes(32).toString("hex"),
    HOSTNAME: "127.0.0.1", PORT: "", PDPP_OWNER_PASSWORD: randomBytes(32).toString("hex"),
    PDPP_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString("hex"), ...setting,
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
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
  await prepare(dataDir);
  const lease = { pid: process.ppid, owner_pid: process.pid, owner_started_at_ticks: 123, port: address.port };
  await writeFile(join(leases, "console.json"), JSON.stringify({ ...lease, label: "console" }));
  await writeFile(join(leases, "reference-implementation.json"), JSON.stringify({ ...lease, label: "reference-implementation" }));
  const host = await startDesktopReachability({ dataDir, bindHost: "127.0.0.1", owner: "owned-fixture", passwordConfigured: true });
  return { dataDir, host };
}

const refusedStart = (host: Awaited<ReturnType<typeof started>>["host"]) => {
  assert.ok(host, "the server still starts");
  assert.equal(host.service, null, "no remote access service is built");
  assert.equal(host.statePaths, undefined, "nothing inspects or repairs a folder");
  assert.ok(host.unavailable instanceof ReachabilityError);
  assert.equal(host.unavailable.code, "host_home_unusable");
  return publicReachabilityError(host.unavailable);
};

test("a hand-set home that cannot be used: remote access is unavailable, and nothing is made under the data folder", async (t) => {
  const { dataDir, host } = await started(t, { PDPP_REACHABILITY_HOME: "relative/home" }, async () => undefined);
  const error = refusedStart(host);
  assert.equal(error.code, "host_home_unusable");
  assert.match(error.message, /PDPP_REACHABILITY_HOME/);
  assert.deepEqual(await readdir(dataDir), [], "no `reachability` folder, no custody, no record");
});

test("an unexpected failure to settle the home is a refusal too, and builds nothing on the earlier folder", async (t) => {
  const { dataDir, host } = await started(t, {}, async (dataDir) => {
    await symlink(join(dataDir, "reachability"), join(dataDir, "reachability")); // a loop: looking at it fails with ELOOP
  });
  const error = refusedStart(host);
  assert.equal(error.code, "host_home_unusable");
  assert.deepEqual(await readdir(dataDir), ["reachability"], "only the loop that was there");
  assert.equal((await lstat(join(dataDir, "reachability"))).isSymbolicLink(), true);
});

test("the owner routes answer with the refusal, with the folder's sentence", async () => {
  const routes = new Map<string, (request: unknown, response: unknown) => Promise<unknown>>();
  const next = async (_r: unknown, _s: unknown, go?: () => void) => go?.();
  const app = {
    get: (path: string, ...args: never[]) => { routes.set(`GET ${path}`, args.at(-1)!); },
    post: (path: string, ...args: never[]) => { routes.set(`POST ${path}`, args.at(-1)!); },
  };
  const unavailable = homeRefusal(Object.assign(new Error("DataConnect saved this install's remote access files at /x/home, but that folder is gone. Put it back."), { code: "reachability_home_unusable" }));
  mountOwnerReachability(app as never, { service: null, unavailable, operations: {} as never, setups: {} as never, requireToken: next, requireOwner: next, requireAdmin: next, requireAdminBearer: next, requireCsrf: next, usage: () => ({}) as never } as never);
  let status = 0;
  let payload: { error: { code: string; message: string } } | undefined;
  const response = { setHeader: () => undefined, status: (code: number) => ((status = code), response), json: (body: unknown) => ((payload = body as typeof payload), response) };
  await routes.get("GET /v1/owner/reachability/state-paths")!({ params: {}, body: {} }, response);
  assert.equal(payload?.error.code, "host_home_unusable");
  assert.match(payload?.error.message ?? "", /folder is gone/);
  assert.equal(status >= 400, true);
});
