// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * History that an older version wrote is updated after the server answers, and until then nobody can read a token in it.
 *
 * Every scenario runs against real SQLite and, when configured, real PostgreSQL.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Client } from "pg";

import { accessTokenIdOf, deriveTokenAuditId } from "../lib/access-token-id.ts";
import { listSpineEventsPage } from "../lib/spine.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { HISTORY_TOKEN_NAMES_MIGRATION_ID } from "../server/postgres-migration-ledger.ts";
import { closePostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  type HistoryUpgradeOptions,
  readHistoryUpgradeState,
  upgradeHistoryTokenNames,
} from "../server/stores/history-token-upgrade-store.ts";
import {
  closeStorage,
  isActive,
  OAUTH_CLIENT_ID,
  openStorage,
  rows,
  type StorageSpec,
} from "./helpers/auth-kill-fixture.ts";
import { createScenario } from "./helpers/auth-kill-scenarios.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const OWNER = "owner_local";
const TRACE = "trc_older_version";

const scenario = createScenario({
  postgres: POSTGRES_URL
    ? (databaseName, run) =>
        withTemporaryPostgresDatabase(
          { closeConnections: closePostgresStorage, connectionString: POSTGRES_URL, databaseName },
          run,
        )
    : null,
});

interface EventRow extends Record<string, unknown> {
  readonly event_id: string;
  readonly event_seq: number | string;
  readonly object_id: string;
  readonly token_id: string | null;
}

/** An event with exactly the columns that v0.10.0 and v0.11.0 write, naming its token as `name`. */
async function olderEvent(spec: StorageSpec, type: "query" | "token", name: string): Promise<string> {
  const eventId = `evt_${randomUUID()}`;
  const now = new Date().toISOString();
  // PostgreSQL numbers the event itself; an older SQLite server writes the next number.
  const [column, value] =
    spec.backend === "postgres" ? ["", ""] : ["event_seq, ", "(SELECT COALESCE(MAX(event_seq), 0) + 1 FROM spine_events), "];
  await rows(
    spec,
    `INSERT INTO spine_events(
       ${column}event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id, subject_type,
       subject_id, object_type, object_id, status, client_id, token_id, data_json, version
     ) VALUES(${value}?, ?, ?, ?, 'scn_older', ?, 'client', ?, 'subject', ?, ?, ?, 'succeeded', ?, ?, '{}', '1') RETURNING event_id`,
    [
      eventId,
      type === "token" ? "token.issued" : "query.received",
      now,
      now,
      TRACE,
      OAUTH_CLIENT_ID,
      OWNER,
      type,
      type === "token" ? name : `qry_${eventId}`,
      OAUTH_CLIENT_ID,
      name,
    ],
  );
  return eventId;
}

/** What v0.10.0 and v0.11.0 store when they issue an owner token that an app then uses once. */
async function issueAsOlderVersion(spec: StorageSpec): Promise<string> {
  const token = randomBytes(32).toString("hex");
  await rows(
    spec,
    "INSERT INTO tokens(token_id, grant_id, subject_id, client_id, token_kind, expires_at) VALUES(?, NULL, ?, ?, 'owner', ?) RETURNING token_id",
    [token, OWNER, OAUTH_CLIENT_ID, new Date(Date.now() + 86_400_000).toISOString()],
  );
  await olderEvent(spec, "token", token);
  await olderEvent(spec, "query", token);
  return token;
}

const history = (spec: StorageSpec): Promise<EventRow[]> =>
  rows<EventRow>(
    spec,
    "SELECT event_id, event_seq, object_id, token_id FROM spine_events WHERE trace_id = ? ORDER BY event_seq",
    [TRACE],
  );

const namesToken = (events: readonly EventRow[], tokens: readonly string[]): number =>
  events.filter((event) => tokens.includes(event.object_id) || tokens.includes(event.token_id ?? "")).length;

async function assertHistoryUpdated(spec: StorageSpec, tokens: readonly string[]): Promise<void> {
  const events = await history(spec);
  assert.equal(namesToken(events, tokens), 0, "no event names a token");
  assert.deepEqual(
    new Set(events.map((event) => event.token_id)),
    new Set(tokens.map(deriveTokenAuditId)),
    "every event has the audit id of its token, hashed once",
  );
}

async function ledger(spec: StorageSpec) {
  const [row] = await rows<{ changed_rows: number | string; cursor: string | null; status: string }>(
    spec,
    "SELECT status, cursor, changed_rows FROM storage_migration_ledger WHERE migration_id = ?",
    [HISTORY_TOKEN_NAMES_MIGRATION_ID],
  );
  return row && { changed: Number(row.changed_rows), cursor: row.cursor, status: row.status };
}

async function restart(spec: StorageSpec): Promise<void> {
  await closeStorage(spec);
  await openStorage(spec);
}

/** Run the update without waiting between its batches, and return the lines it logs. */
async function update(options: Partial<HistoryUpgradeOptions> = {}): Promise<string[]> {
  const lines: string[] = [];
  const log = (line: string): void => {
    lines.push(line);
  };
  await upgradeHistoryTokenNames({
    log: { info: log, warn: log },
    pause: () => Promise.resolve(),
    signal: new AbortController().signal,
    ...options,
  });
  return lines;
}

/** Run batches of two events and stop after the first one. */
async function updateOneBatch(): Promise<void> {
  const stop = new AbortController();
  const pause = (): Promise<void> => {
    stop.abort();
    return Promise.resolve();
  };
  assert.deepEqual(await update({ maxBatchRows: 2, pause, signal: stop.signal }), [], "an unfinished update says nothing");
}

function signalled(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const doneLine = (changed: number): string[] => [
  `[PDPP] History from earlier versions is updated: ${changed} events changed.`,
];

const startOn = (spec: StorageSpec) =>
  startServer({
    asPort: 0,
    quiet: true,
    rsPort: 0,
    ...(spec.backend === "postgres"
      ? { databaseUrl: spec.pgUrl as string, storageBackend: "postgres" as const }
      : { dbPath: spec.sqlitePath, storageBackend: "sqlite" as const }),
  });

scenario("a start converts the stored tokens and leaves the history for later", async (spec) => {
  const tokens = [await issueAsOlderVersion(spec), await issueAsOlderVersion(spec)];
  await restart(spec);

  for (const token of tokens) {
    assert.equal(await isActive(token), true, "a held token works before the history is updated");
  }
  const stored = await rows<{ token_id: string }>(spec, "SELECT token_id FROM tokens");
  assert.ok(tokens.every((token) => stored.some((row) => row.token_id === accessTokenIdOf(token))));
  assert.equal(namesToken(await history(spec), tokens), 4, "the start did not touch the history");
  assert.deepEqual(await ledger(spec), { changed: 0, cursor: null, status: "pending" });
  assert.deepEqual(await readHistoryUpgradeState(), { percent: 0, state: "running" });

  assert.deepEqual(await update(), doneLine(4));
  await assertHistoryUpdated(spec, tokens);
  for (const token of tokens) {
    assert.equal(await isActive(token), true, "a held token works afterwards");
  }
  assert.equal((await readHistoryUpgradeState())?.state, "done");

  const before = await history(spec);
  await restart(spec);
  assert.deepEqual(await update(), [], "a later start finds nothing to do");
  assert.deepEqual(await history(spec), before);
});

scenario("a running server updates the history after it answers, and tells the owner", async (spec) => {
  const tokens = [await issueAsOlderVersion(spec)];
  await closeStorage(spec);
  const server = await startOn(spec);
  try {
    const base = `http://localhost:${server.asPort}`;
    const timeline = await fetch(`${base}/_ref/traces/${TRACE}`);
    assert.equal(timeline.status, 200, "the server answers");
    assert.ok(!(await timeline.text()).includes(tokens[0] as string));
    await server.historyUpgradeDone;
    await assertHistoryUpdated(spec, tokens);
    assert.equal(await isActive(tokens[0] as string), true);
    const report = (await (await fetch(`${base}/_ref/deployment`)).json()) as {
      history_upgrade: { completed_at: string; state: string };
    };
    assert.equal(report.history_upgrade.state, "done");
    assert.ok(Date.parse(report.history_upgrade.completed_at) > 0);
  } finally {
    await closeTestServer(server);
    await closeStorage(spec);
    await openStorage(spec);
  }
});

scenario("a database without older history has no update to report", async () => {
  assert.equal(await readHistoryUpgradeState(), null);
  assert.deepEqual(await update(), []);
  assert.equal(await readHistoryUpgradeState(), null);
});

scenario("an update stopped in the middle goes on at the next start", async (spec) => {
  const tokens = [await issueAsOlderVersion(spec), await issueAsOlderVersion(spec), await issueAsOlderVersion(spec)];
  await restart(spec);
  await updateOneBatch();
  // The base fixture wrote events of its own first, so go on until some, and not all, of the older ones are done.
  while (namesToken(await history(spec), tokens) === 6) {
    await updateOneBatch();
  }
  const left = namesToken(await history(spec), tokens);
  assert.ok(left > 0 && left < 6, `premise: ${left} of 6 events are left`);
  const halfway = await ledger(spec);
  const state = await readHistoryUpgradeState();
  assert.ok(state?.state === "running" && state.percent > 0 && state.percent < 100);

  await restart(spec);
  assert.deepEqual(await ledger(spec), halfway, "a start keeps the position");
  assert.deepEqual(await update({ maxBatchRows: 2 }), doneLine(6), "each event is changed once");
  await assertHistoryUpdated(spec, tokens);
});

scenario("a crash before the first batch loses nothing", async (spec) => {
  const tokens = [await issueAsOlderVersion(spec)];
  await restart(spec);
  // No stored token is readable any more: only the record knows that the history is not done.
  await restart(spec);
  assert.deepEqual(await ledger(spec), { changed: 0, cursor: null, status: "pending" });
  assert.deepEqual(await update(), doneLine(2));
  await assertHistoryUpdated(spec, tokens);
});

scenario("an older backup restored after the update is updated again from the beginning", async (spec) => {
  const token = await issueAsOlderVersion(spec);
  await restart(spec);
  await update();
  await rows(spec, "UPDATE tokens SET token_id = ? WHERE token_id = ? RETURNING token_id", [token, accessTokenIdOf(token)]);
  await rows(spec, "UPDATE spine_events SET token_id = ? WHERE token_id = ? RETURNING event_id", [
    token,
    deriveTokenAuditId(token),
  ]);
  assert.equal(namesToken(await history(spec), [token]), 2, "premise");

  await restart(spec);
  assert.deepEqual(await ledger(spec), { changed: 0, cursor: null, status: "pending" });
  assert.deepEqual(await readHistoryUpgradeState(), { percent: 0, state: "running" });
  assert.deepEqual(await update(), doneLine(2));
  await assertHistoryUpdated(spec, [token]);
});

scenario("two servers on one database change each event once, and one takes over from the other", async (spec) => {
  const tokens = [await issueAsOlderVersion(spec), await issueAsOlderVersion(spec), await issueAsOlderVersion(spec)];
  await restart(spec);

  const stopFirst = new AbortController();
  const secondWaits = signalled();
  const firstEnded = signalled();
  let second: Promise<string[]> | undefined;
  const first = update({
    maxBatchRows: 2,
    pause: async () => {
      const before = await ledger(spec);
      second ??= update({
        maxBatchRows: 2,
        pause: () => {
          secondWaits.resolve();
          return firstEnded.promise;
        },
      });
      await secondWaits.promise;
      if (spec.backend === "postgres") {
        assert.deepEqual(await ledger(spec), before, "the second server leaves the work to the first");
      }
      stopFirst.abort();
    },
    signal: stopFirst.signal,
  });
  assert.deepEqual(await first, []);
  firstEnded.resolve();
  assert.deepEqual(await second, doneLine(6));
  await assertHistoryUpdated(spec, tokens);
});

scenario("nothing that reads history gives a token before its event is updated", async (spec) => {
  // A timeline belongs to a person, whom a running server makes at its start.
  await rows(spec, "INSERT INTO people(person_id, subject_id, name, created_at) VALUES('per_owner', ?, 'Owner', 1) RETURNING person_id", [OWNER]);
  const token = await issueAsOlderVersion(spec);
  const storedName = accessTokenIdOf(token);
  await olderEvent(spec, "token", storedName);
  await restart(spec);
  assert.equal(namesToken(await history(spec), [token]), 2, "premise: the history still holds the token");

  const page = await listSpineEventsPage("trace", TRACE, { limit: 50, subjectId: OWNER });
  assert.equal(page.events.length, 3);
  for (const event of page.events) {
    assert.equal(event.token_id, deriveTokenAuditId(token));
  }
  const text = JSON.stringify(page);
  assert.ok(!text.includes(token), "the token is hidden");
  assert.ok(!text.includes(storedName), "its stored name is hidden");

  await update();
  assert.deepEqual(
    await listSpineEventsPage("trace", TRACE, { limit: 50, subjectId: OWNER }),
    page,
    "the update changes nothing a reader sees",
  );
});

scenario("a batch that fails is tried again, and the log does not quote the event", async (spec) => {
  const token = await issueAsOlderVersion(spec);
  await restart(spec);
  // PostgreSQL reports a statement that took too long, so this also goes through the smaller batches.
  if (spec.backend === "postgres") {
    await postgresQuery(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'refused %', OLD.token_id USING ERRCODE = '57014'; END $$`);
    await postgresQuery("CREATE TRIGGER refuse BEFORE UPDATE ON spine_events FOR EACH ROW EXECUTE FUNCTION refuse()");
  } else {
    getDb().exec(
      `CREATE TRIGGER refuse BEFORE UPDATE ON spine_events BEGIN SELECT RAISE(ABORT, 'refused ${token}'); END`,
    );
  }
  const warnings: string[] = [];
  const lines = await update({
    log: { info: (line) => warnings.push(line), warn: (line) => warnings.push(line) },
    maxBatchRows: 4,
    pause: async () => {
      if (warnings.length > 0) {
        await (spec.backend === "postgres"
          ? postgresQuery("DROP TRIGGER IF EXISTS refuse ON spine_events")
          : getDb().exec("DROP TRIGGER IF EXISTS refuse"));
      }
    },
  });
  assert.deepEqual(lines, []);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0] as string, /stopped \((57014|SQLITE_CONSTRAINT_TRIGGER)\); it goes on later/);
  assert.deepEqual(warnings.slice(1), doneLine(2));
  await assertHistoryUpdated(spec, [token]);
});

scenario("a way back to an older version with the update half done", async (spec) => {
  const held = [await issueAsOlderVersion(spec), await issueAsOlderVersion(spec)];
  await restart(spec);
  while (namesToken(await history(spec), held) === 4) {
    await updateOneBatch();
  }
  assert.ok(namesToken(await history(spec), held) > 0, "premise: the update is half done");

  // The older version records a use of a token it did not issue, by the token and by the stored name it finds.
  await olderEvent(spec, "query", held[0] as string);
  await olderEvent(spec, "token", accessTokenIdOf(held[1] as string));
  const position = await ledger(spec);
  await restart(spec);
  assert.deepEqual(await ledger(spec), position, "without a new stored token the update goes on where it was");
  await updateOneBatch();

  // It also issues a token, which the next start of this version converts.
  const issued = await issueAsOlderVersion(spec);
  await restart(spec);
  assert.deepEqual(await ledger(spec), { changed: 0, cursor: null, status: "pending" });
  assert.equal((await update({ maxBatchRows: 2 })).length, 1);
  await assertHistoryUpdated(spec, [...held, issued]);
  for (const token of [...held, issued]) {
    assert.equal(await isActive(token), true, "every token works");
    assert.equal(await isActive(accessTokenIdOf(token)), false, "its stored name does not");
  }
});

test("a move from SQLite to PostgreSQL gives half updated history its current names", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
  timeout: 180_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-move-history-"));
  const spec: StorageSpec = { backend: "sqlite", sqlitePath: join(dir, "pdpp.sqlite") };
  try {
    initDb(spec.sqlitePath);
    const token = await issueAsOlderVersion(spec);
    await restart(spec);
    assert.equal(namesToken(await history(spec), [token]), 2, "premise");
    // The move refuses a database with rows it would leave behind. This is about the history it copies.
    getDb().exec("DELETE FROM storage_migration_ledger");
    closeDb();
    await withTemporaryPostgresDatabase(
      {
        connectionString: POSTGRES_URL as string,
        databaseName: `pdpp_test_move_history_${process.pid}`,
        templateName: null,
      },
      async (databaseUrl) => {
        const cli = join(import.meta.dirname, "../scripts/migrate-storage/cli.ts");
        await promisify(execFile)(
          process.execPath,
          ["--import", "tsx", cli, "execute", "--from", spec.sqlitePath, "--to", databaseUrl, "--quiet"],
          { timeout: 120_000 },
        );
        const client = new Client({ connectionString: databaseUrl });
        await client.connect();
        try {
          const audit = deriveTokenAuditId(token);
          const moved = await client.query(
            "SELECT object_type, token_id, object_id = token_id AS names_token FROM spine_events WHERE trace_id = $1 ORDER BY event_seq",
            [TRACE],
          );
          assert.deepEqual(moved.rows, [
            { names_token: true, object_type: "token", token_id: audit },
            { names_token: false, object_type: "query", token_id: audit },
          ]);
        } finally {
          await client.end();
        }
      },
    );
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});
