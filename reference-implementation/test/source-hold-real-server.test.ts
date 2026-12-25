// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The real server program, started again and again as its own process on one store. It is stopped as a person stops it, and
// then its source takes it down with it, as a sync that uses up all memory does.

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import pg from "pg";
import type { ScheduleApi } from "../runtime/controller.ts";
import { registerEphemeralOrigin, unregisterEphemeralOrigin } from "../scripts/hermetic/guard.ts";
import { createFileLocalConnectorSourceStore } from "../server/connector-install/local-source.ts";
import { testProcessMark } from "../server/real-home-guard.ts";
import { connectionOf, DAY, manifestOf, MIN } from "./helpers/installed-sources.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import Database from "./helpers/sqlite-driver.ts";

const ROOT = join(import.meta.dirname, "..");
const CONNECTOR = "takes-it-down";
const PASSWORD = "stand-in-owner-password";
const PASSED_OVER = "SELECT id FROM run_history WHERE status = 'skipped'";

/** A connection as a person adds it in the app: its id is not the one that a connector without a named account gets. */
const CONNECTION = connectionOf(CONNECTOR);
const ADD_CONNECTION = `INSERT INTO connector_instances(
    connector_instance_id, owner_subject_id, connector_id, display_name, status,
    source_kind, source_binding_key, source_binding_json, created_at, updated_at)
  SELECT '${CONNECTION}', 'owner_local', connector_id, 'Added', 'active', 'account', 'added', '{}', created_at, created_at
  FROM connectors WHERE connector_id LIKE '%${CONNECTOR}'`;

interface Store {
  readonly addConnection: () => Promise<void>;
  readonly env: NodeJS.ProcessEnv;
  /** Makes every stored sync `ms` older: the same as waiting that long. */
  readonly letPass: (ms: number) => Promise<void>;
  /** How often the scheduler wrote that the source was due and that it did not start it. */
  readonly passedOver: () => Promise<number>;
}

/** Polls with a deadline: what is waited for is a fact of another process. */
async function until(what: string, server: ChildProcess, output: () => string, done: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 90_000;
  while (!(await done())) {
    assert.ok(Date.now() < deadline, `${what} was not seen; the server is ${server.exitCode ?? server.signalCode ?? "up"}\n${output().slice(-3000)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as { port: number };
  probe.close();
  await once(probe, "close");
  return port;
}

async function signIn(url: string): Promise<string> {
  const cookie = (response: Response, name: string) =>
    response.headers.getSetCookie().map((each) => each.split(";")[0] ?? "").find((each) => each.startsWith(`${name}=`)) ?? "";
  const page = await fetch(`${url}/owner/login`, { headers: { Accept: "text/html" } });
  const csrf = /name="_csrf" value="([^"]+)"/.exec(await page.text())?.[1] ?? "";
  const signedIn = await fetch(`${url}/owner/login`, {
    body: new URLSearchParams({ _csrf: csrf, password: PASSWORD, return_to: "/" }),
    headers: { Accept: "text/html", Cookie: cookie(page, "pdpp_owner_csrf") },
    method: "POST",
    redirect: "manual",
  });
  return cookie(signedIn, "pdpp_owner_session");
}

/** An install with one source that syncs until its server stops. It signals no process: see `crash`. */
async function installOneSource(dir: string) {
  const root = join(dir, "source");
  const syncs = join(dir, "syncs");
  mkdirSync(join(root, "profile"), { recursive: true });
  mkdirSync(join(root, "dist"));
  const manifest = { ...manifestOf(CONNECTOR, "none"), connector_id: `https://registry.pdpp.dev/connectors/${CONNECTOR}`, connector_key: CONNECTOR };
  writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify(manifest));
  writeFileSync(
    join(root, "dist", "collection-profile.mjs"),
    `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(syncs)}, "sync\\n");
process.stdin.resume().on("end", () => process.exit(0));
`
  );
  const sources = createFileLocalConnectorSourceStore(join(dir, "data"));
  await sources.select(CONNECTOR, (await sources.add(root)).sourceId);
  return {
    manifest,
    syncs: () => (existsSync(syncs) ? readFileSync(syncs, "utf8").split("\n").length - 1 : 0),
  };
}

async function sourceThatTakesTheServerDown(t: TestContext, dir: string, store: Store) {
  const source = await installOneSource(dir);
  const running: ChildProcess[] = [];
  t.after(async () => {
    for (const child of running.filter((each) => each.exitCode === null && each.signalCode === null)) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  });

  async function start() {
    const [asPort, rsPort] = [await freePort(), await freePort()];
    const url = `http://127.0.0.1:${asPort}`;
    registerEphemeralOrigin(url);
    t.after(() => unregisterEphemeralOrigin(url));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...testProcessMark(process.env, process.argv[1]),
      AS_PORT: String(asPort),
      HOME: dir,
      PDPP_BIND_HOST: "127.0.0.1",
      PDPP_DATA_DIR: join(dir, "data"),
      PDPP_OWNER_PASSWORD: PASSWORD,
      RS_PORT: String(rsPort),
      XDG_STATE_HOME: join(dir, "state"),
      ...store.env,
    };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--import", join(ROOT, "scripts/hermetic/preload.ts"), "server/index.ts"],
      { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] }
    );
    running.push(child);
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        output += String(chunk);
      });
    }
    const gone = () => child.exitCode !== null || child.signalCode !== null;
    let session = "";
    const api = async (path: string, method = "GET", body?: unknown) => {
      const response = await fetch(url + path, {
        ...(body ? { body: JSON.stringify(body) } : {}),
        headers: { "Content-Type": "application/json", Cookie: session },
        method,
      });
      assert.ok(response.ok, `${path}: ${response.status} ${await response.clone().text()}`);
      return response.json() as Promise<unknown>;
    };
    const wait = (what: string, done: () => boolean | Promise<boolean>) => until(what, child, () => output, done);
    await wait("the server", () => {
      assert.ok(!gone(), `the server did not start\n${output.slice(-3000)}`);
      return fetch(`${url}/owner/login`).then((response) => response.ok, () => false);
    });
    session = await signIn(url);
    return {
      gone,
      async close() {
        child.kill("SIGTERM");
        await wait("the end of the server", gone);
      },
      /** Ends the server as the system does when a sync uses up all memory: only the child this test started, by its handle. */
      async crash() {
        assert.ok(!gone(), "the server is up until its source takes it down");
        child.kill("SIGKILL");
        await wait("the crash of the server", gone);
      },
      connect: () => api("/connectors", "POST", source.manifest),
      hold: async () => {
        const { data } = (await api("/_ref/schedules")) as { data: ScheduleApi[] };
        assert.equal(data.length, 1);
        return data[0]?.hold ?? null;
      },
      /** Saves the schedule as it is, which makes the server look at once at what is due. */
      schedule: () =>
        api(`/_ref/connections/${CONNECTION}/schedule`, "PUT", { enabled: true, interval_seconds: DAY / 1000, jitter_seconds: 0 }),
      wait,
    };
  }
  return { source, start };
}

async function closedThenTakenDown(t: TestContext, dir: string, store: Store) {
  const { source, start } = await sourceThatTakesTheServerDown(t, dir, store);
  let server = await start();
  await server.connect();
  await store.addConnection();
  await server.schedule();

  for (const nth of [1, 2, 3]) {
    await server.wait(`sync ${nth}`, () => source.syncs() === nth);
    assert.equal(await server.hold(), null);
    await server.close();
    server = await start();
  }
  await server.wait("the sync after the third close", () => source.syncs() === 4);
  assert.equal(await server.hold(), null, "a server that was closed did not crash");

  for (const crashes of [1, 2, 3]) {
    await server.wait(`the sync before crash ${crashes}`, () => source.syncs() === 3 + crashes);
    await server.crash();
    server = await start();
    assert.deepEqual(await server.hold(), { crashes, reason: "crashed", start: crashes < 3 ? "later" : "person" });
    await store.letPass(crashes === 1 ? 5 * MIN : crashes === 2 ? 30 * MIN : 3 * DAY);
    await server.schedule();
  }

  const before = await store.passedOver();
  await server.schedule();
  await server.wait("the scheduler passing the source over", async () => (await store.passedOver()) > before);
  assert.equal(source.syncs(), 6, "nothing starts by itself any more");
  assert.equal(server.gone(), false, "and the server stays up");
  await server.close();
}

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-source-hold-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

const older = (time: unknown, ms: number) => (typeof time === "string" ? new Date(Date.parse(time) - ms).toISOString() : null);

test("the real server on SQLite: closing it is no crash, and a source that takes it down three times waits", { timeout: 600_000 }, async (t) => {
  const dir = scratch(t);
  const path = join(dir, "test.db");
  await closedThenTakenDown(t, dir, {
    addConnection: async () => {
      const db = new Database(path, { timeout: 10_000 });
      assert.equal(db.prepare(ADD_CONNECTION).run().changes, 1);
      db.close();
    },
    env: { PDPP_DATABASE_URL: "", PDPP_DB_PATH: path, PDPP_STORAGE_BACKEND: "sqlite" },
    letPass: async (ms) => {
      const db = new Database(path, { timeout: 10_000 });
      db.function("older", (time) => older(time, ms));
      db.prepare("UPDATE run_history SET started_at = older(started_at), completed_at = older(completed_at)").run();
      db.close();
    },
    passedOver: async () => {
      const db = new Database(path, { readonly: true, timeout: 10_000 });
      const { length } = db.prepare(PASSED_OVER).all();
      db.close();
      return length;
    },
  });
});

test("the real server on PostgreSQL: closing it is no crash, and a source that takes it down three times waits (skipped: PDPP_TEST_POSTGRES_URL unset)", {
  skip: !configuredPostgresTestUrl,
  timeout: 600_000,
}, async (t) => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase(
    { connectionString: configuredPostgresTestUrl, databaseName: "pdpp_source_hold_real_server" },
    async (databaseUrl) => {
      await closedThenTakenDown(t, scratch(t), {
        addConnection: async () => {
          const client = new pg.Client({ connectionString: databaseUrl });
          await client.connect();
          assert.equal((await client.query(ADD_CONNECTION)).rowCount, 1);
          await client.end();
        },
        env: { PDPP_DATABASE_URL: databaseUrl, PDPP_STORAGE_BACKEND: "postgres" },
        letPass: async (ms) => {
          const client = new pg.Client({ connectionString: databaseUrl });
          await client.connect();
          const { rows } = await client.query("SELECT id, started_at, completed_at FROM run_history");
          for (const row of rows) {
            await client.query("UPDATE run_history SET started_at = $2, completed_at = $3 WHERE id = $1", [
              row.id,
              older(row.started_at, ms),
              older(row.completed_at, ms),
            ]);
          }
          await client.end();
        },
        passedOver: async () => {
          const client = new pg.Client({ connectionString: databaseUrl });
          await client.connect();
          const { rows } = await client.query(PASSED_OVER);
          await client.end();
          return rows.length;
        },
      });
    }
  );
});
