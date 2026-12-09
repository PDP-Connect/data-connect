// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * No password, no route (desktop).
 *
 * Risk: remote access is turned on for an install whose owner never chose a password, so the
 * address that opens publishes an install anyone could use.
 *
 * Oracle: `desktopRoutePolicy`, the policy the desktop host hands the reachability service, and the
 * host started for real with the owner's choice present and absent:
 *   - with no owner-chosen password, a route can be neither reviewed nor applied, and nothing probes
 *     the console or reads the saved posture first;
 *   - with a password, the route's target is the supervised console's loopback port, never another;
 *   - a password that is gone by the time a reviewed route is applied refuses it there.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OWNER_PASSWORD_OWNER_SET_MARKER_FILE } from "../server/owner-password-owner-set.ts";
import { ReachabilityError } from "../server/reachability/approvals.ts";
import { respondToConsoleProof } from "../server/reachability/console-proof.ts";
import { desktopRoutePolicy, startDesktopReachability } from "../server/reachability/desktop-host.ts";

function policy(over: Partial<Parameters<typeof desktopRoutePolicy>[0]> = {}) {
  const probed: string[] = [];
  const built = desktopRoutePolicy({
    passwordReady: async () => {
      probed.push("password");
      return true;
    },
    posture: async () => {
      probed.push("posture");
      return "off";
    },
    observe: async () => {
      probed.push("console");
      return { port: 4311 };
    },
    socketHomeUsable: () => undefined,
    ...over,
  });
  return { ...built, probed };
}

const refusedWith = (code: string) => (error: unknown) => error instanceof ReachabilityError && error.code === code;

test("with no owner-chosen password a route can be neither reviewed nor applied, and nothing else is probed", async () => {
  const { currentTarget, prepare, probed } = policy({ passwordReady: async () => false });
  await assert.rejects(prepare(), refusedWith("owner_password_required"));
  await assert.rejects(currentTarget(), refusedWith("owner_password_required"));
  assert.deepEqual(probed, [], "neither the posture nor the console is read before the password gate refuses");
});

test("with a password the target is the supervised console's loopback port", async () => {
  const { currentTarget, prepare } = policy();
  await prepare();
  assert.equal(await currentTarget(), "127.0.0.1:4311");
});

test("a password that is gone when a reviewed route is applied refuses it at apply", async () => {
  let chosen = true;
  const { currentTarget, prepare } = policy({ passwordReady: async () => chosen });
  await prepare();
  chosen = false;
  await assert.rejects(currentTarget(), refusedWith("owner_password_required"));
});

test("a saved remote access posture other than off, or no console to point at, refuses the route", async () => {
  await assert.rejects(policy({ posture: async () => "tunnel" }).prepare(), refusedWith("host_policy_denied"));
  await assert.rejects(policy({ posture: async () => "tunnel" }).currentTarget(), refusedWith("host_policy_denied"));
  await assert.rejects(policy({ observe: async () => null }).currentTarget(), refusedWith("host_supervisor_unavailable"));
});

async function startedHost(t: test.TestContext, env: Record<string, string>) {
  const parent = process.env.TEST_TMPDIR ?? join(homedir(), ".tmp");
  await mkdir(parent, { mode: 0o700, recursive: true });
  const root = await mkdtemp(join(parent, "rpg-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const dataDir = join(root, "unified");
  const settings: Record<string, string> = {
    HOME: root,
    HOSTNAME: "127.0.0.1",
    PDPP_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
    PDPP_DATA_DIR: dataDir,
    PDPP_MANAGED_DESKTOP_HOST: "1",
    PDPP_OWNER_CREDENTIAL_REVEAL_PROOF: randomBytes(32).toString("hex"),
    PDPP_OWNER_PASSWORD: randomBytes(32).toString("hex"),
    PORT: "",
    USERPROFILE: root,
    XDG_STATE_HOME: join(root, "state"),
    ...env,
  };
  const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  Object.assign(process.env, settings);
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
  const lease = { owner_pid: process.pid, owner_started_at_ticks: 123, pid: process.ppid, port: address.port };
  await writeFile(join(leases, "console.json"), JSON.stringify({ ...lease, label: "console" }));
  await writeFile(join(leases, "reference-implementation.json"), JSON.stringify({ ...lease, label: "reference-implementation" }));
  return { dataDir };
}

const passwordKnown = async (host: Awaited<ReturnType<typeof startDesktopReachability>>) => {
  assert.ok(host?.service);
  const settings = await host.service.hostSettings();
  assert.ok(settings.known);
  return settings.value.password;
};

test("the started desktop host reports a password only when the owner chose one", async (t) => {
  const { dataDir } = await startedHost(t, { PDPP_OWNER_PASSWORD_SOURCE: "desktop_generated" });
  const input = { bindHost: "127.0.0.1", dataDir, owner: "owned-fixture", passwordConfigured: true };
  const before = await startDesktopReachability(input);
  t.after(() => before?.service?.closeObservers());
  assert.deepEqual(await passwordKnown(before), { known: true, value: false }, "the generated credential is not the owner's choice");
  await writeFile(join(dataDir, OWNER_PASSWORD_OWNER_SET_MARKER_FILE), "{}");
  assert.deepEqual(await passwordKnown(before), { known: true, value: true }, "the owner's choice is read at each call, not at start");
  const unconfigured = await startDesktopReachability({ ...input, passwordConfigured: false });
  t.after(() => unconfigured?.service?.closeObservers());
  assert.deepEqual(await passwordKnown(unconfigured), { known: true, value: false }, "a server started with no password never reports one");
});
