// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// A batch of records is saved in groups: one transaction for many records on PostgreSQL, one for each on SQLite.
//
// Protected risk: a group changes what the sender is told or what is stored. A record of a group is lost, saved twice or
// gets a wrong version; one bad record takes its neighbours with it; the sender hears "not saved" about records that were
// saved, or "saved" about records that were not; a stopped source still gets records; words of a cleared record come back
// in search; or the counts no longer match the records.

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test, { type TestContext } from "node:test";
import pg from "pg";
import { getConnectorManifest, registerConnector } from "../server/auth.ts";
import { __setCrashPointHookForTest } from "../server/crash-point.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  __setAdmissionPreCheckPhaseHookForTest,
  __setIndexPublishPhaseHookForTest,
  deleteAllRecords,
  drainConnectorInstanceIndexWorkForTests,
  ingestRecord,
  ingestRecords,
} from "../server/records.ts";
import { mountRefSourceWebhooks } from "../server/routes/source-webhooks.ts";
import { systemScope } from "../server/person-scope.ts";
import { reconcileDirtyRetainedSize } from "../server/retained-size-read-model.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const CONNECTOR_ID = "grouped_save_probe";
const SOURCE = "cin_grouped_save_probe";
const BATCH = "batch_grouped_save_probe";
const TARGET = { connector_id: CONNECTOR_ID, connector_instance_id: SOURCE };
const NOW = "2026-12-07T12:00:00.000Z";
const ADMITTED = { requireConnectionAdmission: true };

type Row = Record<string, unknown>;
type Input = Parameters<typeof ingestRecords>[1][number];
interface Store {
  name: "postgres" | "sqlite";
  rows: (sql: string, params?: readonly unknown[]) => Promise<Row[]>;
}

const stream = (name: string, semantics: string) => ({
  name,
  primary_key: ["id"],
  query: { search: { lexical_fields: ["text"] } },
  schema: {
    properties: { id: { type: "string" }, text: { type: "string" } },
    required: ["id"],
    type: "object",
  },
  selection: { fields: true, resources: true },
  semantics,
});

const register = () =>
  registerConnector(
    withFixtureSourceDeclaration(
      {
        capabilities: { human_interaction: [] },
        connector_id: CONNECTOR_ID,
        connector_key: CONNECTOR_ID,
        display_name: "Grouped save probe",
        manifest_uri: "https://registry.pdpp.dev/connectors/grouped-save-probe",
        protocol_version: "0.1.0",
        streams: [stream("notes", "mutable_state"), stream("events", "append_only")],
        version: "1.0.0",
      },
      { sourceId: "https://registry.pdpp.dev/connectors/grouped-save-probe" }
    ) as Parameters<typeof registerConnector>[0]
  );

const note = (key: string, text = `text ${key}`, extra: Partial<Input> = {}): Input =>
  ({ data: { id: key, text }, emitted_at: NOW, key, stream: "notes", ...extra }) as Input;
const notes = (count: number, prefix = "n"): Input[] =>
  Array.from({ length: count }, (_, index) => note(`${prefix}${index}`));

async function onEachStore(t: TestContext, run: (store: Store) => Promise<void>, only?: Store["name"]): Promise<void> {
  const prepare = async (store: Store) => {
    await register();
    await store.rows(
      `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at)
       VALUES($1, 'owner_local', $2, 'Probe', 'active', 'account', $1, '{}', $3, $3)`,
      [SOURCE, CONNECTOR_ID, NOW]
    );
    await run(store);
    await drainConnectorInstanceIndexWorkForTests();
    await countsMatch(store);
  };
  const clearHooks = () => {
    __setCrashPointHookForTest(null);
    __setAdmissionPreCheckPhaseHookForTest(null);
    __setIndexPublishPhaseHookForTest(null);
  };
  if (only !== "postgres") {
    await t.test("SQLite", async () => {
      initDb(":memory:");
      try {
        await prepare({
          name: "sqlite",
          rows: (sql, params = []) => {
            const order: unknown[] = [];
            const text = sql.replace(/\$(\d+)/g, (_, n) => {
              order.push(params[Number(n) - 1]);
              return "?";
            });
            const statement = getDb().prepare(text);
            return Promise.resolve(
              /^\s*SELECT/i.test(text) ? (statement.all(...(order as never[])) as Row[]) : (statement.run(...(order as never[])), [])
            );
          },
        });
      } finally {
        clearHooks();
        closeDb();
      }
    });
  }
  if (only !== "sqlite") {
    await t.test("PostgreSQL", { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
      await withTemporaryPostgresDatabase(
        {
          closeConnections: closePostgresStorage,
          connectionString: configuredPostgresTestUrl as string,
          databaseName: "grouped-record-save",
        },
        async (databaseUrl) => {
          initDb(":memory:");
          try {
            await initPostgresStorage({ backend: "postgres", databaseUrl });
            await prepare({
              name: "postgres",
              rows: async (sql, params = []) => (await postgresQuery(sql, [...params])).rows as Row[],
            });
          } finally {
            clearHooks();
            await closePostgresStorage();
            closeDb();
          }
        }
      );
    });
  }
}

const records = (store: Store) =>
  store.rows(
    `SELECT stream, record_key, version, deleted FROM records WHERE connector_instance_id = $1 ORDER BY version, stream, record_key`,
    [SOURCE]
  );
const keys = async (store: Store) => (await records(store)).map((row) => String(row.record_key));

/** What is kept beside the records agrees with them: the counts, the sizes, the versions and the history. */
async function countsMatch(store: Store): Promise<void> {
  const number = async (sql: string) => Number((await store.rows(sql, [SOURCE]))[0]?.n ?? 0);
  const live = store.name === "postgres" ? "NOT deleted" : "deleted = 0";
  const stored = await number(`SELECT COUNT(*) AS n FROM records WHERE connector_instance_id = $1 AND ${live}`);
  assert.equal(
    await number("SELECT COALESCE(SUM(live_count), 0) AS n FROM record_live_counts WHERE connector_instance_id = $1"),
    stored,
    "record count"
  );
  assert.equal(
    await number("SELECT COALESCE(SUM(record_count), 0) AS n FROM retained_size_stream WHERE connector_instance_id = $1"),
    stored,
    "size record count"
  );
  const history = await store.rows(
    "SELECT stream, version FROM record_changes WHERE connector_instance_id = $1 ORDER BY stream, version",
    [SOURCE]
  );
  for (const name of new Set(history.map((row) => row.stream))) {
    const rows = history.filter((row) => row.stream === name);
    assert.deepEqual(rows.map((row) => Number(row.version)), rows.map((_, index) => index + 1), `${name}: no version is skipped or reused`);
    // biome-ignore lint/performance/noAwaitInLoops: one small read for each stream.
    const [counter] = await store.rows(
      "SELECT max_version FROM version_counter WHERE connector_instance_id = $1 AND stream = $2",
      [SOURCE, name]
    );
    assert.equal(Number(counter?.max_version), rows.length);
  }
}

test("a batch of any size saves each record once, in its order, and a second copy changes nothing", async (t) => {
  await onEachStore(t, async (store) => {
    let total = 0;
    for (const size of [1, 7, 8, 100, 101, 250]) {
      const batch = notes(size, `s${size}-`);
      // biome-ignore lint/performance/noAwaitInLoops: versions follow the order of the batches.
      const saved = await ingestRecords(TARGET, batch, undefined, ADMITTED);
      assert.deepEqual(
        saved.map((outcome) => [outcome.accepted, outcome.changed, "version" in outcome && outcome.version]),
        batch.map((_, index) => [true, true, total + index + 1]),
        `${size} records`
      );
      total += size;
      const again = await ingestRecords(TARGET, batch, undefined, ADMITTED);
      assert.ok(again.every((outcome) => outcome.accepted && !outcome.changed));
      await countsMatch(store);
    }
    assert.equal((await keys(store)).length, total);
  });
});

test("repeated keys, other streams, changes and deletes in one batch have the result of one record after the other", async (t) => {
  await onEachStore(t, async (store) => {
    await ingestRecords(TARGET, notes(20), undefined, ADMITTED);
    const batch: Input[] = [
      ...notes(9, "new"),
      note("n1", "first change"),
      note("n1", "second change"),
      { ...note("n2"), op: "delete" } as Input,
      note("n2", "back again"),
      { ...note("n3"), op: "delete" } as Input,
      ...notes(12), // 1, 2 and 3 get their first text back; the others are unchanged
      ...notes(10, "e").map((record) => ({ ...record, stream: "events" })),
      { ...note("e1", "another event"), stream: "events" } as Input,
    ];
    const outcomes = await ingestRecords(TARGET, batch, undefined, ADMITTED);
    assert.ok(outcomes.every((outcome) => outcome.accepted));
    assert.deepEqual(
      outcomes.map((outcome) => outcome.changed),
      [...Array(14).fill(true), false, true, true, true, ...Array(8).fill(false), ...Array(10).fill(true), false]
    );
    assert.equal((outcomes.at(-1) as { conflict?: boolean }).conflict, true, "an event keeps its first copy");
    assert.equal((await records(store)).filter((row) => row.stream === "notes" && !row.deleted).length, 29);
  });
});

test("one bad record is refused alone, and the records on both sides of it are saved", async (t) => {
  await onEachStore(t, async (store) => {
    const noKey = { data: { text: "no id" }, emitted_at: NOW, key: "other", stream: "notes" } as Input;
    const outcomes = await ingestRecords(TARGET, [...notes(15, "a"), noKey, ...notes(15, "b")], undefined, ADMITTED);
    assert.deepEqual(outcomes.map((outcome) => outcome.accepted), [...Array(15).fill(true), false, ...Array(15).fill(true)]);
    assert.deepEqual(await keys(store), [...notes(15, "a"), ...notes(15, "b")].map((record) => String(record.key)));
  });
});

test("a record that only the database refuses is refused alone", async (t) => {
  await onEachStore(t, async (store) => {
    // PostgreSQL cannot store this character, and says so after the whole group was sent.
    const outcomes = await ingestRecords(TARGET, [...notes(15, "a"), note("bad", "a\u0000b"), ...notes(15, "b")], undefined, ADMITTED);
    assert.deepEqual(outcomes.map((outcome) => outcome.accepted), [...Array(15).fill(true), false, ...Array(15).fill(true)]);
    assert.equal((await keys(store)).length, 30);
  }, "postgres");
});

/** Let `count` commits of grouped saves pass, then lose the answer of the next one. */
function loseACommit(reached: boolean, count: number): { restore: () => void; seen: () => number } {
  const prototype = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const { query } = prototype;
  const saving = new WeakSet<object>();
  let commits = 0;
  prototype.query = function lossy(this: object, ...args: unknown[]) {
    const sql = typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string } | undefined)?.text);
    if (/INSERT INTO record_changes/.test(sql)) {
      saving.add(this);
    }
    if (sql === "COMMIT" && saving.delete(this)) {
      commits += 1;
      if (commits === count + 1) {
        const ended = Object.assign(new Error("Connection terminated unexpectedly"), { code: "ECONNRESET" });
        return Promise.resolve(query.call(this, reached ? "COMMIT" : "ROLLBACK")).then(() => Promise.reject(ended));
      }
    }
    return query.apply(this, args);
  };
  return {
    restore: () => {
      prototype.query = query;
    },
    seen: () => commits,
  };
}

for (const reached of [true, false]) {
  test(`when the answer of a commit is lost, nothing more is saved and the batch can be sent again (the commit ${reached ? "had" : "had not"} arrived)`, async (t) => {
    await onEachStore(t, async (store) => {
      const batch = notes(350);
      const lost = loseACommit(reached, 1);
      let outcomes: Awaited<ReturnType<typeof ingestRecords>>;
      try {
        outcomes = await ingestRecords(TARGET, batch, undefined, ADMITTED);
      } finally {
        lost.restore();
      }
      assert.equal(lost.seen(), 2, "no record is tried again and no later group is sent");
      assert.ok(outcomes.slice(0, 100).every((outcome) => outcome.accepted && outcome.changed), "the first group stays reported");
      for (const outcome of outcomes.slice(100)) {
        assert.equal(outcome.accepted, false);
        assert.deepEqual(
          [(outcome as { error: { code: string } }).error.code, (outcome as { error: { retryable: boolean } }).error.retryable],
          ["connector_instance_storage_stalled", true]
        );
      }
      assert.equal((await keys(store)).length, reached ? 200 : 100);
      await countsMatch(store);

      const again = await ingestRecords(TARGET, batch, undefined, ADMITTED);
      assert.deepEqual(
        again.map((outcome) => outcome.changed),
        batch.map((_, index) => index >= (reached ? 200 : 100)),
        "the second attempt writes exactly what is missing"
      );
    }, "postgres");
  });
}

/** Run `action` once, before the save with this number starts. */
function beforeSave(number: number, action: () => Promise<unknown>): void {
  let saves = 0;
  __setAdmissionPreCheckPhaseHookForTest(async () => {
    saves += 1;
    if (saves === number) {
      await action();
    }
  });
}

test("a source that is stopped between two groups gets no more records, and the sender is told from where", async (t) => {
  await onEachStore(t, async (store) => {
    beforeSave(2, () =>
      store.rows("UPDATE connector_instances SET status = 'revoked', revoked_at = $2 WHERE connector_instance_id = $1", [SOURCE, NOW])
    );
    const outcomes = await ingestRecords(TARGET, notes(250), undefined, ADMITTED);
    const saved = store.name === "postgres" ? 100 : 1;
    assert.deepEqual(outcomes.map((outcome) => outcome.accepted), outcomes.map((_, index) => index < saved));
    for (const outcome of outcomes.slice(saved)) {
      assert.equal((outcome as { error: { code: string } }).error.code, "connector_instance_not_writable");
    }
    assert.equal((await keys(store)).length, saved);
  });
});

interface Declaration {
  streams: { name: string; primary_key: string[]; semantics: string }[];
}
/** Change the stored declaration as another process does: this one keeps what it has read before. */
async function changeDeclaration(store: Store, change: (declaration: Declaration) => void): Promise<void> {
  const [row] = await store.rows("SELECT manifest FROM connectors WHERE connector_id = $1", [CONNECTOR_ID]);
  const declaration = (typeof row?.manifest === "string" ? JSON.parse(row.manifest) : row?.manifest) as Declaration;
  change(declaration);
  await store.rows("UPDATE connectors SET manifest = $2 WHERE connector_id = $1", [CONNECTOR_ID, JSON.stringify(declaration)]);
}
const notesAre = (fact: Partial<Declaration["streams"][number]>) => (declaration: Declaration) => {
  Object.assign(declaration.streams.find(({ name }) => name === "notes") as object, fact);
};
const refused = (outcome: unknown) => (outcome as { error?: { code: string; retryable: boolean } }).error;
/** PostgreSQL cannot store this text, so a group with it is undone and its records are saved one by one. */
const unstorable = note("unstorable", "a\u0000b");

// Which save of the batch comes right after the change: on PostgreSQL the number of a group or of a record alone.
const CHANGES_DURING_A_SAVE = [
  { before: (known: Input[]) => known.slice(0, 1), name: "one record", save: 1 },
  { before: (known: Input[]) => known, name: "a group", save: 1 },
  { before: (known: Input[]) => [...notes(100, "filler"), ...known.slice(0, 1)], name: "the record after a full group", save: 2 },
  { before: (known: Input[]) => [...known, unstorable], name: "records saved one by one after their group failed", save: 2 },
];

for (const { before, name, save } of CHANGES_DURING_A_SAVE) {
  test(`a stream that starts to keep first copies during a save keeps them: ${name}`, async (t) => {
    await onEachStore(t, async (store) => {
      const first = notes(10, "known");
      await ingestRecords(TARGET, first, undefined, ADMITTED);
      const batch = before(first.map((record) => note(String(record.key), "changed")));
      beforeSave(save, () => changeDeclaration(store, notesAre({ semantics: "append_only" })));
      const outcomes = await ingestRecords(TARGET, batch, undefined, ADMITTED);
      for (const [index, record] of batch.entries()) {
        if (String(record.key).startsWith("known")) {
          assert.deepEqual(
            [outcomes[index]?.accepted, outcomes[index]?.changed, (outcomes[index] as { conflict?: boolean }).conflict],
            [true, false, true],
            String(record.key)
          );
        }
      }
      const changed = (await store.rows("SELECT record_json FROM records WHERE connector_instance_id = $1", [SOURCE])).filter((row) =>
        JSON.stringify(row.record_json).includes("changed")
      );
      assert.deepEqual(changed, [], "no first copy is replaced");
    }, name.includes("one by one") || name.includes("full group") ? "postgres" : undefined);
  });

  test(`a stream that is removed during a save gets no more records: ${name}`, async (t) => {
    await onEachStore(t, async (store) => {
      const first = notes(10, "known");
      await ingestRecords(TARGET, first, undefined, ADMITTED);
      const stored = await records(store);
      const batch = before(notes(10, "later"));
      beforeSave(save, () =>
        changeDeclaration(store, (declaration) => {
          declaration.streams = declaration.streams.filter((entry) => entry.name !== "notes");
        })
      );
      const outcomes = await ingestRecords(TARGET, batch, undefined, { ...ADMITTED, requireDeclaredStream: true });
      const saved = name.includes("full group") ? 100 : 0;
      assert.deepEqual(outcomes.map((outcome) => outcome.accepted), batch.map((_, index) => index < saved));
      for (const outcome of outcomes.slice(saved)) {
        assert.deepEqual([refused(outcome)?.code, refused(outcome)?.retryable], ["connector_declaration_changed", true]);
      }
      assert.deepEqual((await records(store)).slice(0, 10), stored);
      assert.equal((await records(store)).length, 10 + saved);
    }, name.includes("one by one") || name.includes("full group") ? "postgres" : undefined);
  });
}

const removeNotes = (declaration: Declaration) => {
  declaration.streams = declaration.streams.filter(({ name }) => name !== "notes");
};
const contents = (store: Store) =>
  store.rows("SELECT record_key, record_json, version, deleted FROM records WHERE connector_instance_id = $1 ORDER BY version", [SOURCE]);

/** Change the declaration once, when a save on SQLite has prepared its record and does not have the write lock yet. */
function beforeTheWriteLock(change: (declaration: Declaration) => void): void {
  __setCrashPointHookForTest((point) => {
    if (point !== "ingest:before-write-transaction") {
      return;
    }
    __setCrashPointHookForTest(null);
    const row = getDb().prepare("SELECT manifest FROM connectors WHERE connector_id = ?").get(CONNECTOR_ID) as { manifest: string };
    const declaration = JSON.parse(row.manifest) as Declaration;
    change(declaration);
    getDb().prepare("UPDATE connectors SET manifest = ? WHERE connector_id = ?").run(JSON.stringify(declaration), CONNECTOR_ID);
  });
}

test("a webhook event replaces no first copy when its stream is removed during its first record", async (t) => {
  await onEachStore(t, async (store) => {
    const event = (key: string, text: string) => ({ ...note(key, text), stream: "events" }) as Input;
    await ingestRecords(TARGET, [event("a", "first"), event("b", "first")], undefined, ADMITTED);
    const stored = await contents(store);

    let handler: ((req: unknown, res: unknown) => unknown) | undefined;
    let failure: unknown;
    const app = { post: (_path: string, _options: unknown, registered: typeof handler) => (handler = registered) };
    mountRefSourceWebhooks(app as never, {
      getSourceWebhookEventStore: () => ({ claimEvent: () => true }),
      handleError: (_res: unknown, error: unknown) => {
        failure = error;
      },
      ingestRecord,
      parseSourceWebhookSecrets: () => new Map([["probe", { connectorId: CONNECTOR_ID, connectorInstanceId: SOURCE, ownerSubjectId: "owner_local", secret: "s" }]]),
      resolveRegisteredConnectorManifest: () => getConnectorManifest(CONNECTOR_ID),
      resolveRunSettings: () => Promise.resolve({ connectorOptions: null, leftOut: new Set() }),
      resolveSourceWebhookTarget: (target: unknown) => target,
    } as never);

    const removeEvents = (declaration: Declaration) => {
      declaration.streams = declaration.streams.filter(({ name }) => name !== "events");
    };
    if (store.name === "sqlite") {
      beforeTheWriteLock(removeEvents);
    } else {
      beforeSave(1, () => changeDeclaration(store, removeEvents)); // The first record is prepared from this process's cache.
    }
    const body = JSON.stringify({ action: "ingest_records", records: [event("a", "changed"), event("b", "changed")], stream: "events" });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const headers = {
      "pdpp-webhook-event-id": "evt",
      "pdpp-webhook-signature": `sha256=${createHmac("sha256", "s").update(`evt.${timestamp}.${body}`).digest("hex")}`,
      "pdpp-webhook-timestamp": timestamp,
    };
    await handler?.({ body, headers, params: { sourceId: "probe" } }, {});
    assert.equal((failure as { name?: string } | undefined)?.name, "RecordsIngestSystemicFailureError");
    assert.deepEqual(await contents(store), stored);
  });
});

test("SQLite: a declaration that changes after a record was prepared and before the write lock is seen", async (t) => {
  await onEachStore(t, async (store) => {
    await ingestRecord(TARGET, note("a"), ADMITTED);
    const stored = await contents(store);
    const [row] = await store.rows("SELECT manifest FROM connectors WHERE connector_id = $1", [CONNECTOR_ID]);
    const changed = { code: "connector_declaration_changed" };
    const reset = () => store.rows("UPDATE connectors SET manifest = $2 WHERE connector_id = $1", [CONNECTOR_ID, row?.manifest]);

    beforeTheWriteLock(notesAre({ semantics: "append_only" }));
    assert.deepEqual(await ingestRecord(TARGET, note("a", "changed"), ADMITTED), { accepted: true, changed: false, conflict: true });
    await reset();

    beforeTheWriteLock(removeNotes);
    await assert.rejects(ingestRecord(TARGET, note("a", "changed"), { ...ADMITTED, requireDeclaredStream: true }), changed);
    await reset();

    // A device upload brings the facts it read before its reservation, so preparing again cannot help it.
    const attemptContext = { declarationRevision: String(row?.manifest), streams: { notes: { appendOnly: false, primaryKey: ["id"] } } };
    for (const change of [notesAre({ semantics: "append_only" }), removeNotes]) {
      beforeTheWriteLock(change);
      // biome-ignore lint/performance/noAwaitInLoops: each change starts from the first declaration.
      await assert.rejects(ingestRecord(TARGET, note("a", "changed"), { ...ADMITTED, attemptContext }), changed);
      await reset();
    }
    assert.deepEqual(await contents(store), stored);
  }, "sqlite");
});

test("a record that only the new declaration allows is saved, also alone", async (t) => {
  await onEachStore(t, async (store) => {
    const named = (key: string): Input => ({ data: { id: `id of ${key}`, text: key }, emitted_at: NOW, key, stream: "notes" }) as Input;
    const [before] = await ingestRecords(TARGET, [named("a")], undefined, ADMITTED);
    assert.equal(refused(before)?.code, "invalid_record_identity");
    beforeSave(1, () => changeDeclaration(store, notesAre({ primary_key: ["text"] })));
    const [after] = await ingestRecords(TARGET, [named("a")], undefined, ADMITTED);
    assert.equal(after?.accepted, true);
    assert.deepEqual(await keys(store), ["a"]);
  });
});

/** PostgreSQL picks the next `times` grouped saves as the victim of a deadlock. */
function deadlockSaves(times: number): () => void {
  const prototype = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const { query } = prototype;
  let left = times;
  prototype.query = function deadlocked(this: object, ...args: unknown[]) {
    const sql = typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string } | undefined)?.text);
    if (left > 0 && /INSERT INTO record_changes/.test(sql)) {
      left -= 1;
      return Promise.reject(Object.assign(new Error("deadlock detected"), { code: "40P01" }));
    }
    return query.apply(this, args);
  };
  return () => {
    prototype.query = query;
  };
}

for (const times of [1, 2]) {
  test(`a group that meets ${times === 1 ? "a deadlock is saved once more" : "two deadlocks is not saved, and the batch can be sent again"}`, async (t) => {
    await onEachStore(t, async (store) => {
      const batch = notes(150);
      const restore = deadlockSaves(times);
      let outcomes: Awaited<ReturnType<typeof ingestRecords>>;
      try {
        outcomes = await ingestRecords(TARGET, batch, undefined, ADMITTED);
      } finally {
        restore();
      }
      if (times === 2) {
        assert.ok(outcomes.every((outcome) => refused(outcome)?.code === "40P01" && refused(outcome)?.retryable));
        assert.deepEqual(await keys(store), []);
        outcomes = await ingestRecords(TARGET, batch, undefined, ADMITTED);
      }
      assert.deepEqual(
        outcomes.map((outcome) => "version" in outcome && outcome.version),
        batch.map((_, index) => index + 1)
      );
    }, "postgres");
  });
}

test("when the answer of a commit is lost, a caller that acts after each record gets no later record either", async (t) => {
  await onEachStore(t, async (store) => {
    const acted: string[] = [];
    const lost = loseACommit(true, 2);
    let outcomes: Awaited<ReturnType<typeof ingestRecords>>;
    try {
      outcomes = await ingestRecords(
        TARGET,
        notes(6),
        (record) => {
          acted.push(String(record.key));
        },
        ADMITTED
      );
    } finally {
      lost.restore();
    }
    assert.deepEqual(acted, ["n0", "n1"]);
    assert.deepEqual(outcomes.map((outcome) => outcome.accepted), [true, true, false, false, false, false]);
    assert.deepEqual(await keys(store), ["n0", "n1", "n2"], "the lost commit had arrived, and nothing came after it");
  }, "postgres");
});

test("a run that ends between two groups gets no more records", async (t) => {
  await onEachStore(t, async (store) => {
    await store.rows(
      `INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, known_gaps_json, started_at, attempt)
       VALUES('run_grouped', $1, $2, '{}', 'running', '[]', $3, 1)`,
      [SOURCE, CONNECTOR_ID, NOW]
    );
    beforeSave(2, () => store.rows("UPDATE run_history SET status = 'cancelled', completed_at = $1 WHERE run_id = 'run_grouped'", [NOW]));
    const outcomes = await ingestRecords(TARGET, notes(150), undefined, { ...ADMITTED, runId: "run_grouped" });
    assert.deepEqual(outcomes.map((outcome) => outcome.accepted), outcomes.map((_, index) => index < 100));
    assert.equal((await keys(store)).length, 100);
  }, "postgres");
});

const words = async (store: Store) =>
  (await store.rows("SELECT record_key, value FROM lexical_search_index WHERE connector_instance_id = $1 ORDER BY record_key", [SOURCE])).map(
    (row) => `${row.record_key}: ${row.value}`
  );

test("clearing a stream during an import leaves the later records, and no word of a cleared one", async (t) => {
  await onEachStore(t, async (store) => {
    // The search work of the first records waits; then they are cleared and other text gets the same keys and versions.
    let release: () => void = () => undefined;
    let held: () => void = () => undefined;
    const isHeld = new Promise<void>((resolve) => {
      held = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let publications = 0;
    let afterTheFirstTen: string[] | undefined;
    __setIndexPublishPhaseHookForTest(async () => {
      publications += 1;
      held();
      await gate;
      if (publications === 11) {
        afterTheFirstTen = await words(store); // Before the newer text could hide a word that came back.
      }
    });
    await ingestRecords(TARGET, notes(10).map((record) => ({ ...record, data: { ...(record.data as object), text: "cleared" } }) as Input), undefined, ADMITTED);
    await isHeld;
    await deleteAllRecords(TARGET, "notes");
    await ingestRecords(TARGET, notes(10), undefined, ADMITTED);
    release();
    await drainConnectorInstanceIndexWorkForTests();
    assert.deepEqual(afterTheFirstTen, [], "the search work from before the clear published nothing");
    assert.deepEqual(await words(store), notes(10).map((record) => `${record.key}: text ${record.key}`).sort());
    __setIndexPublishPhaseHookForTest(null);

    // A clear between the groups of one import: what was saved before it is gone, the rest is complete.
    let clearing: Promise<unknown> = Promise.resolve();
    beforeSave(2, () => {
      clearing = deleteAllRecords(TARGET, "notes") as Promise<unknown>;
      return Promise.resolve();
    });
    const outcomes = await ingestRecords(TARGET, notes(300, "later"), undefined, ADMITTED);
    await clearing;
    assert.ok(outcomes.every((outcome) => outcome.accepted));
    await drainConnectorInstanceIndexWorkForTests();
    const left = await keys(store);
    assert.ok(left.length > 0 && left.length < 300, `${left.length} records`);
    assert.deepEqual((await words(store)).map((word) => word.split(":")[0]), [...left].sort());
    await reconcileDirtyRetainedSize(systemScope("grouped save test")); // A clear leaves the sizes to this round.
  }, "postgres");
});

test("where a record came from is saved with it or not at all", async (t) => {
  await onEachStore(t, async (store) => {
    await store.rows(
      `INSERT INTO acquisition_batches(batch_id, owner_subject_id, connector_id, connector_instance_id, acquisition_method, status,
         created_at, updated_at) VALUES($2, 'owner_local', $3, $1, 'owner_artifact', 'validated', $4, $4)`,
      [SOURCE, BATCH, CONNECTOR_ID, NOW]
    );
    const from = async () =>
      (await store.rows("SELECT record_key FROM record_acquisition_provenance WHERE connector_instance_id = $1", [SOURCE])).map((row) => String(row.record_key)).sort();
    const provenance = { acquisitionMethod: "owner_artifact", batchId: BATCH };
    await ingestRecords(TARGET, notes(5), undefined, ADMITTED);
    await ingestRecords(TARGET, notes(30), undefined, { ...ADMITTED, provenance });
    assert.deepEqual(await from(), (await keys(store)).sort(), "an unchanged record gets it too");

    const unknown = await ingestRecords(TARGET, notes(12, "x"), undefined, { ...ADMITTED, provenance: { ...provenance, batchId: "absent" } });
    assert.ok(unknown.every((outcome) => !outcome.accepted));
    assert.equal((await keys(store)).length, 30, "no record without its origin");
  });
});
