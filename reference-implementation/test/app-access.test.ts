// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import * as spine from "../lib/spine.ts";
import { APP_ACCESS_EVENTS_SQL, postgresListAppAccess } from "../lib/postgres-spine.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { endOwnerAccess } from "../operations/as-owner-endings/index.ts";
import { ownerEndingDependencies } from "../server/owner-ending-host.ts";
import { listOwnerGrantsForEnding } from "../server/stores/owner-ending-storage.ts";
import { endAppAccess, requirePersistedGrantState } from "../server/auth.ts";
import { __setCrashPointHookForTest } from "../server/crash-point.ts";
import { appAccessRemovalTargets, attachGrantLastReads, hasDomainControlEvidence, allRedirectsLoopback, httpsIdentityHost, projectAppAccess, type AppAccess, type AppAccessEventRow } from "../lib/app-access.ts";
import { readAppHistory, readAppReadingProjection } from "../lib/app-history.ts";
import { createCimdDocument, createHostedMcpGrantPackage } from "../server/auth.ts";
import { createSqliteConsentDeviceAuthDriver } from "./helpers/sqlite-consent-device-auth-driver.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const NOW = "2026-11-25T00:00:00.000Z";
const ISSUED = "2025-01-01T00:00:00.000Z";
test("only a non-root https client address with no credentials names an app that gave no name", () => {
  assert.equal(httpsIdentityHost("https://ChatGPT.com/metadata/a"), "chatgpt.com");
  for (const id of ["https://chatgpt.com/", "http://chatgpt.com/a", "https://u:p@chatgpt.com/a", "https://chatgpt.com/a#x", "cli_abc", ""]) {
    assert.equal(httpsIdentityHost(id), null, id);
  }
});

test("domain control is evidenced only by a stored signal that names this exact client", () => {
  const signal = (patch: Record<string, unknown> = {}) => JSON.stringify({ status: "domain_control_verified", subject: "https://chatgpt.com/a", ...patch });
  assert.equal(hasDomainControlEvidence("https://chatgpt.com/a", signal()), true);
  assert.equal(hasDomainControlEvidence("https://chatgpt.com/a", JSON.parse(signal())), true);
  for (const value of [null, undefined, "", "not json", "[]", "{}", signal({ status: "pending" }), signal({ status: undefined }), signal({ subject: "https://chatgpt.com/b" }), signal({ subject: undefined })]) {
    assert.equal(hasDomainControlEvidence("https://chatgpt.com/a", value), false, String(value));
  }
});

// One table through both paths: Apps (listAppAccessSqlite) and Activity (readAppHistory) must agree on every case.
test("Apps and Activity agree on who is verified, from stored evidence only", async () => {
  const owner = "parity_owner";
  const good = (id: string) => JSON.stringify({ status: "domain_control_verified", subject: id });
  const cases: { id: string; signal: string | null; status?: string; registered?: boolean; subject?: string; verified: boolean }[] = [
    { id: "https://chatgpt.com/oauth/positive/client.json", signal: good("https://chatgpt.com/oauth/positive/client.json"), verified: true },
    { id: "https://chatgpt.com/oauth/negative/client.json", signal: null, verified: false },
    { id: "https://chatgpt.com/oauth/registered/client.json", signal: null, registered: true, verified: false },
    { id: "https://chatgpt.com/oauth/unknown/client.json", signal: JSON.stringify({ status: "something_else", subject: "https://chatgpt.com/oauth/unknown/client.json" }), verified: false },
    { id: "https://chatgpt.com/oauth/wrong-subject/client.json", signal: good("https://elsewhere.example/client.json"), verified: false },
    { id: "https://chatgpt.com/oauth/malformed/client.json", signal: "{not json", verified: false },
    { id: "https://claude.ai/oauth/revoked/client.json", signal: good("https://claude.ai/oauth/revoked/client.json"), status: "revoked", verified: true },
    { id: "https://claude.ai/oauth/other-person/client.json", signal: good("https://claude.ai/oauth/other-person/client.json"), subject: "someone_else", verified: false },
    { id: "cli_generated_lookalike", signal: null, verified: false },
  ];
  initDb();
  try {
    const db = getDb();
    for (const [index, entry] of cases.entries()) {
      db.prepare(`INSERT INTO grants(grant_id, subject_id, client_id, grant_json, access_mode, issued_at, status, trust_signal_json)
        VALUES (?, ?, ?, '{}', 'continuous', ?, ?, ?)`).run(`parity_${index}`, entry.subject ?? owner, entry.id, ISSUED, entry.status ?? "active", entry.signal);
      if (entry.registered) {
        db.prepare(`INSERT INTO oauth_clients(client_id, registration_mode, token_endpoint_auth_method, metadata_json, created_at, updated_at)
          VALUES (?, 'dynamic', 'none', '{}', ?, ?)`).run(entry.id, ISSUED, ISSUED);
      }
      db.prepare(`INSERT INTO spine_events(event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,actor_type,actor_id,subject_id,object_type,object_id,status,client_id,data_json,version)
        VALUES (?,?, 'disclosure.served','2026-11-24T10:00:00.000Z','2026-11-24T10:00:00.000Z','test',?,'client','c',?,'query','q','succeeded',?,'{}','1')`)
        .run(`parity_event_${index}`, 9000 + index, `parity_trace_${index}`, owner, entry.id);
    }
    const apps = await spine.listAppAccessSqlite(owner, NOW);
    const history = await readAppHistory(owner, { first: "2026-11-24", last: "2026-11-25", offset: 0 }, "sqlite");
    assert.equal(history.mode, "days");
    if (history.mode !== "days") return;
    for (const entry of cases) {
      const fromApps: boolean | undefined = apps.find((app) => app.client_id === entry.id)?.domain_control_verified;
      const fromActivity: boolean | undefined = history.identities.find((identity) => identity.client_id === entry.id)?.domain_control_verified;
      assert.equal(fromActivity, entry.verified, `Activity: ${entry.id}`);
      // A grant that belongs to someone else is not this person's app at all, in Apps.
      assert.equal(fromApps ?? false, entry.verified, `Apps: ${entry.id}`);
    }
  } finally {
    closeDb();
  }
});
test("app access aggregates events without a per-grant lateral subquery", () => {
  assert.doesNotMatch(APP_ACCESS_EVENTS_SQL, /\bLATERAL\b/i);
});
type Write = (sql: string, values: (string | null)[]) => Promise<unknown>;

test("hosted CIMD package children persist the resolved display without changing registered clients", async () => {
  const driver = createSqliteConsentDeviceAuthDriver();
  await driver.setup();
  try {
    const at = new Date().toISOString();
    await createSqliteConnectorInstanceStore().upsert({
      connectorId: "spotify",
      connectorInstanceId: "cin_identity",
      createdAt: at,
      displayName: "Fixture",
      ownerSubjectId: "owner_local",
      sourceBinding: { account: "fixture" },
      sourceBindingKey: "fixture",
      sourceKind: "account",
      status: "active",
      updatedAt: at,
    });
    const issuerBase = "https://issuer.example";
    const document = await createCimdDocument({
      scope: scopeFor("owner_local"),
      clientName: "ChatGPT",
      redirectUris: ["https://issuer.example/callback"],
    });
    const clientId = `${issuerBase}/oauth/client-metadata/${document}`;
    const issue = (id: string) =>
      createHostedMcpGrantPackage({
        authorizationDetails: [
          {
            access_mode: "continuous",
            purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
            purpose_description: "Use this data for personal ai assistant.",
            source: { id: driver.getRegisteredConnectorId(), kind: "connector" },
            streams: [{ fields: ["*"], instance_ids: ["cin_identity"], name: "top_artists" }],
            type: "https://pdpp.dev/data-access",
          },
        ],
        clientId: id,
        opts: { issuerBase },
        storageBindings: [{ connector_id: "spotify" }],
      });
    const result = await issue(clientId);
    const [child] = result.child_grants as {
      grant: { grant_id: string; client: { client_display?: { name: string }; registration_mode?: string } };
    }[];
    assert.ok(child);
    assert.equal(child?.grant.client.client_display?.name, "ChatGPT");
    const persisted = getDb().prepare("SELECT grant_json FROM grants WHERE grant_id=?").get(child.grant.grant_id) as {
      grant_json: string;
    };
    assert.equal(JSON.parse(persisted.grant_json).client.client_display.name, "ChatGPT");
    const registered = await issue(driver.getRegisteredClientId());
    const [registeredChild] = registered.child_grants as { grant: { client: Record<string, unknown> } }[];
    assert.deepEqual(registeredChild?.grant.client, { client_id: driver.getRegisteredClientId() });
  } finally {
    await driver.teardown();
  }
});

async function checkWebAddressNames(write: Write, list: () => Promise<AppAccess[]> | AppAccess[]) {
  const ids = [
    "https://chatgpt.com/old",
    "https://chatgpt.com/codex",
    "https://www.tools.example/one?private=id",
    "cli_unknown",
  ];
  for (const [index, client] of ids.entries()) {
    for (const [suffix, name, date] of [
      ["old", "Old name", ISSUED],
      ["new", index === 0 ? "ChatGPT" : "", "2026-01-01T00:00:00.000Z"],
      ["empty", "  ", "2026-02-01T00:00:00.000Z"],
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: Seed identical ordered fixtures through both store adapters.
      await write(
        `INSERT INTO grants(grant_id, subject_id, client_id, grant_json, access_mode, issued_at)
        VALUES (?, 'identity_owner', ?, ?, 'continuous', ?)`,
        [
          `identity_${index}_${suffix}`,
          client,
          JSON.stringify({ client: { client_display: { name: index === 0 ? name : "" } } }),
          date as string,
        ]
      );
    }
  }
  await write(
    `INSERT INTO grant_packages(package_id, subject_id, client_id, package_json, created_at, approved_at)
    VALUES ('identity_package', 'identity_owner', ?, ?, ?, ?)`,
    [ids[1] ?? "", JSON.stringify({ client: { client_display: { name: "Codex" } } }), ISSUED, ISSUED]
  );
  await write(
    `INSERT INTO grant_package_members(package_id, grant_id, token_id, source_json, added_at)
    VALUES ('identity_package', 'identity_1_new', 'identity_token', '{}', ?)`,
    [ISSUED]
  );
  const result = await list();
  const apps = ids.map((id) => {
    const app = result.find((entry) => entry.client_id === id);
    assert.ok(app);
    return app;
  });
  assert.deepEqual(
    apps.map((a) => [a.client_name, a.return_host, a.domain_control_verified, a.returns_to_this_computer]),
    [
      // These grants carry no stored trust signal: an https-shaped client ID is not evidence.
      ["ChatGPT", "chatgpt.com", false, false],
      ["Codex", "chatgpt.com", false, false],
      ["tools.example", "www.tools.example", false, false],
      ["", null, false, false],
    ]
  );
  assert.equal(apps[2]?.client_name_source, "client_id");
  await write(
    `INSERT INTO oauth_clients(client_id, registration_mode, token_endpoint_auth_method, metadata_json, created_at, updated_at)
    VALUES (?, 'dynamic', 'none', ?, ?, ?)`,
    [
      ids[0] ?? "",
      JSON.stringify({ client_name: "Registered", redirect_uris: ["https://return.example/callback"] }),
      ISSUED,
      ISSUED,
    ]
  );
  const registered = (await list()).find((app) => app.client_id === ids[0]);
  assert.ok(registered);
  assert.equal(registered.client_name, "Registered");
  assert.equal(registered.return_host, "return.example");
  assert.equal(registered.domain_control_verified, false);
}

test("SQLite resolves newest stored names, package names, and safe address fallbacks", async () => {
  initDb();
  try {
    await checkWebAddressNames(
      (sql, values) =>
        Promise.resolve(
          getDb()
            .prepare(sql)
            .run(...values)
        ),
      () => spine.listAppAccessSqlite("identity_owner", NOW)
    );
  } finally {
    closeDb();
  }
});

test("Postgres resolves newest stored names, package names, and safe address fallbacks", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  const connectionString = configuredPostgresTestUrl;
  assert.ok(connectionString);
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString,
      databaseName: `dc_apps_test_${randomUUID().replaceAll("-", "")}`,
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await checkWebAddressNames(
        (sql, values) => {
          let i = 0;
          return postgresQuery(
            sql.replaceAll("?", () => {
              i += 1;
              return `$${i}`;
            }),
            values
          );
        },
        () => postgresListAppAccess("identity_owner", NOW)
      );
    }
  );
});

export async function seedAppAccess(write: Write): Promise<void> {
  for (const [id, status, expiry, client, connection, kind] of [
    ["in_force", "active", null, "app", "cin_mail", "messages"],
    ["second", "active", "2027-01-01T00:00:00.000Z", "app", "cin_mail", "threads"],
    ["sibling", "active", null, "app", "cin_other", "messages"],
    ["removed", "revoked", null, "removed_app", "cin_mail", "messages"],
    ["ran_out", "active", "2026-01-01T00:00:00.000Z", "expired_app", "cin_mail", "messages"],
    ["foreign", "active", null, "foreign_app", "cin_mail", "messages"],
  ] as const) {
    const owner = id === "foreign" ? "other_owner" : "owner_apps";
    await write(
      `INSERT INTO grants(grant_id, subject_id, client_id, grant_json,
      storage_binding_json, trust_signal_json, access_mode, status, issued_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, 'continuous', ?, ?, ?)`,
      [
        id,
        owner,
        client,
        JSON.stringify({
          version: "0.1.0",
          grant_id: id,
          subject: { id: owner },
          client: { client_id: client },
          access_mode: "continuous",
          issued_at: ISSUED,
          ...(expiry ? { expires_at: expiry } : {}),
          purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
          purpose_description: "Use this data for personal ai assistant.",
          source: { kind: "connector", id: "https://sources.example/mail" },
          source_declaration: { version: "1" },
          streams: [{ name: kind, instance_ids: [connection], fields: ["id"], required_fields: ["id"] }],
        }),
        JSON.stringify({ connector_id: "mail" }),
        JSON.stringify({ status: "domain_control_verified", subject: client }),
        status,
        ISSUED,
        expiry,
      ],
    );
    await spine.emitSpineEvent({
      event_type: "disclosure.served",
      grant_id: id,
      object_type: "grant",
      object_id: id,
      status: "succeeded",
      occurred_at: "2026-11-24T00:00:00.000Z",
    });
  }
  await write(
    `INSERT INTO oauth_clients(client_id, registration_mode, token_endpoint_auth_method, metadata_json, created_at, updated_at)
    VALUES ('app', 'dynamic', 'none', ?, ?, ?)`,
    [
      JSON.stringify({
        client_name: "Test app",
        redirect_uris: ["http://[::1]/return"],
      }),
      ISSUED,
      ISSUED,
    ],
  );
  await spine.emitSpineEvent({
    event_type: "grant.revoked",
    grant_id: "removed",
    object_type: "grant",
    object_id: "removed",
    status: "succeeded",
    occurred_at: "2026-11-23T00:00:00.000Z",
  });
}

async function sqliteFixture() {
  initDb();
  await seedAppAccess(async (sql, values) =>
    getDb()
      .prepare(sql)
      .run(...values),
  );
  return spine.listAppAccessSqlite("owner_apps", NOW);
}

test("app access reads permission state, not the successful read outcome", async () => {
  try {
    const apps = await sqliteFixture();
    assert.equal(apps.length, 3);
    const app = apps.find((entry) => entry.client_id === "app");
    assert.ok(app);
    assert.equal(app.sources.length, 2);
    assert.equal(app.sources[0]?.in_force, true);
    assert.deepEqual(app.sources.find((s) => s.source.connection_id === "cin_mail")?.kinds, [
      "messages",
      "threads",
    ]);
    assert.equal(app.sources.find((s) => s.source.connection_id === "cin_mail")?.expires_at, null);
    assert.equal(app.reads_last_7_days, 3);
    assert.equal(app.return_host, "::1");
    assert.equal(app.returns_to_this_computer, true);
    assert.equal(app.domain_control_verified, true);
    assert.equal(
      apps.find((entry) => entry.client_id === "removed_app")?.sources[0]?.stopped_reason,
      "removed",
    );
    assert.equal(
      apps.find((entry) => entry.client_id === "expired_app")?.sources[0]?.stopped_reason,
      "expired",
    );
    const old = await spine.listSpineCorrelations("grant", { limit: 50, subjectId: "owner_local" });
    assert.notEqual(
      old.summaries.find((g) => g.id === "in_force")?.status,
      "active",
      "the old event summary cannot represent the persisted permission lifecycle",
    );
  } finally {
    closeDb();
  }
});

test("Postgres app access equals SQLite for the same persisted fixtures", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  let expected: AppAccess[];
  try {
    expected = await sqliteFixture();
  } finally {
    closeDb();
  }
  await withTemporaryPostgresDatabase(
    {
      connectionString: configuredPostgresTestUrl as string,
      databaseName: `dc_apps_test_${randomUUID().replaceAll("-", "")}`,
      closeConnections: closePostgresStorage,
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await seedAppAccess(async (sql, values) => {
        let index = 0;
        return postgresQuery(
          sql.replaceAll("?", () => `$${++index}`),
          values,
        );
      });
      assert.deepEqual(await postgresListAppAccess("owner_apps", NOW), expected);
      await postgresQuery(`INSERT INTO grants(grant_id, subject_id, client_id, grant_json, access_mode, issued_at)
        VALUES ('empty_access', 'owner_apps', 'app', '{}', 'continuous', $1)`, [ISSUED]);
      for (const [eventType, at] of [
        ["disclosure.served", "2025-01-01T00:00:00.000Z"],
        ["grant.revoked", "2025-01-02T00:00:00.000Z"],
        ["disclosure.served", "2027-01-01T00:00:00.000Z"],
      ] as const) {
        await spine.emitSpineEvent({ event_type: eventType, grant_id: "removed", object_type: "grant", object_id: "removed", status: "succeeded", occurred_at: at });
      }
      const values = ["owner_apps", "2026-11-18T00:00:00.000Z", NOW];
      const old = await postgresQuery(`SELECT g.grant_id, reads.* FROM grants g
        CROSS JOIN LATERAL (SELECT e.connector_instance_id,
          MAX(CASE WHEN e.event_type = 'disclosure.served' THEN e.occurred_at END) AS last_read_at,
          MAX(CASE WHEN e.event_type = 'grant.revoked' THEN e.occurred_at END) AS revoked_at,
          COUNT(*) FILTER (WHERE e.event_type = 'disclosure.served' AND e.occurred_at >= $2 AND e.occurred_at <= $3) AS reads_last_7_days
          FROM spine_events e WHERE e.grant_id = g.grant_id
            AND e.event_type IN ('disclosure.served', 'grant.revoked') GROUP BY e.connector_instance_id
        ) reads WHERE g.subject_id = $1`, values);
      const current = await postgresQuery<AppAccessEventRow>(APP_ACCESS_EVENTS_SQL, values);
      const reading = await readAppReadingProjection("owner_apps",{first:"0001-01-01",last:"9999-12-30",offset:0},"postgres");
      assert.ok(current.rows.length > 0);
      const sorted = (rows: unknown[]) => rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      assert.deepEqual(sorted(attachGrantLastReads(current.rows,reading.grants)), sorted(old.rows));
    },
  );
});

/** What the console does for a removal: take the grants the app access rule covers, and end them with one answer. */
async function removeAccess(clientIds: string[], source?: AppAccess["sources"][number]["source"]) {
  const targets = appAccessRemovalTargets(await spine.listAppAccess("owner_apps", NOW), clientIds, source);
  if ("refused" in targets) throw Object.assign(new Error(targets.refused), targets);
  const ended: string[] = [];
  if (targets.grantIds.length) {
    await endOwnerAccess(
      { action: "revoke", grant_ids: targets.grantIds, dispositions: Object.fromEntries(targets.grantIds.map((id) => [id, "keep"])) },
      ownerEndingDependencies(
        { listOwnerGrants: listOwnerGrantsForEnding, endAccess: endAppAccess, applyRevokeSideEffects: async () => undefined, warn: (error) => assert.fail(String(error)) },
        scopeFor("owner_apps"),
        "remove-request",
        ({ grantIds }) => ended.push(...grantIds),
      ),
    );
  }
  return { ended_count: ended.length };
}

async function checkRemoval(
  write: Write,
  read: (sql: string) => Promise<Record<string, unknown>[]>,
): Promise<void> {
  await seedAppAccess(write);
  const [fixture] = await read(
    "SELECT *, grant_id AS persisted_grant_id, subject_id AS grant_subject_id, client_id AS grant_client_id, access_mode AS grant_access_mode, expires_at AS grant_expires_at FROM grants WHERE grant_id='in_force'",
  );
  assert.ok(fixture);
  requirePersistedGrantState({
    ...fixture,
    grant_json:
      typeof fixture.grant_json === "string" ? fixture.grant_json : JSON.stringify(fixture.grant_json),
    storage_binding_json:
      typeof fixture.storage_binding_json === "string"
        ? fixture.storage_binding_json
        : JSON.stringify(fixture.storage_binding_json),
  });
  await write(
    `INSERT INTO grant_packages(package_id, subject_id, client_id, package_json, created_at, approved_at)
    VALUES ('package', 'owner_apps', 'app', '{}', ?, ?)`,
    [ISSUED, ISSUED],
  );
  for (const id of ["in_force", "second", "sibling"]) {
    await write(
      `INSERT INTO grant_package_members(package_id, grant_id, token_id, source_json, added_at)
      VALUES ('package', ?, ?, ?, ?)`,
      [
        id,
        `token_${id}`,
        JSON.stringify({
          kind: "connector",
          id: "https://sources.example/mail",
        }),
        ISSUED,
      ],
    );
    await write(
      `INSERT INTO tokens(token_id, grant_id, subject_id, client_id, token_kind, created_at)
      VALUES (?, ?, 'owner_apps', 'app', 'client', ?)`,
      [`token_${id}`, id, ISSUED],
    );
  }
  const list = () => spine.listAppAccess("owner_apps", NOW);
  await assert.rejects(removeAccess(["app", "foreign_app"]), { refused: "unknown_app" });
  assert.equal(
    (await list()).find((app) => app.client_id === "app")?.sources.filter((s) => s.in_force).length,
    2,
  );
  // A failure after the grants were revoked, before the package cascade, rolls back all of it: nothing ended, and the owner is told it failed.
  let revoked = 0;
  __setCrashPointHookForTest((name) => {
    if (name === "app-removal:after-grants-revoked" && ++revoked === 1) {
      throw new Error("injected failure after the grants were revoked");
    }
  });
  try {
    await assert.rejects(removeAccess(["app"]), /injected failure after the grants were revoked/);
  } finally {
    __setCrashPointHookForTest(null);
  }
  assert.equal(revoked, 1);
  assert.deepEqual(
    (await read("SELECT grant_id, status FROM grants WHERE grant_id IN ('in_force','second','sibling') ORDER BY grant_id")).map(
      (row) => row.status,
    ),
    ["active", "active", "active"],
  );
  assert.ok((await read("SELECT revoked FROM tokens WHERE client_id='app'")).every((row) => row.revoked === false || row.revoked === 0));
  assert.equal((await read("SELECT status FROM grant_packages WHERE package_id='package'"))[0]?.status, "active");
  assert.equal((await read("SELECT event_id FROM spine_events WHERE request_id='remove-request'")).length, 0);
  // Another person's scope cannot end this person's access, and nothing changes.
  await assert.rejects(endAppAccess(scopeFor("someone_else"), { grantIds: ["in_force"], packageIds: ["package"] }), /not this owner/);
  assert.equal((await read("SELECT status FROM grants WHERE grant_id='in_force'"))[0]?.status, "active");
  const source = (await list())
    .find((app) => app.client_id === "app")
    ?.sources.find((s) => s.source.connection_id === "cin_mail")?.source;
  assert.ok(source);
  const partial = await removeAccess(["app"], source);
  assert.equal(partial.ended_count, 2);
  const after = (await list()).find((app) => app.client_id === "app");
  assert.equal(after?.sources.find((s) => s.source.connection_id === "cin_mail")?.in_force, false);
  assert.equal(after?.sources.find((s) => s.source.connection_id === "cin_other")?.in_force, true);
  assert.equal(
    (await read("SELECT status FROM grant_packages WHERE package_id='package'"))[0]?.status,
    "active",
  );
  assert.equal((await removeAccess(["app"], source)).ended_count, 0);
  const events = await read(
    "SELECT event_type, actor_id, actor_type, client_id, subject_id, status, request_id, data_json FROM spine_events WHERE grant_id='in_force' AND event_type='grant.revoked'",
  );
  assert.equal(events.length, 1);
  assert.equal(events[0]?.actor_id, "pdpp_as");
  assert.equal(events[0]?.actor_type, "authorization_server");
  assert.equal(events[0]?.status, "succeeded");
  assert.equal(events[0]?.client_id, "app");
  assert.equal(events[0]?.subject_id, "owner_apps");
  assert.equal(events[0]?.request_id, "remove-request");
  const body =
    typeof events[0]?.data_json === "string" ? JSON.parse(events[0].data_json) : events[0]?.data_json;
  assert.deepEqual(body.source, {
    kind: "connector",
    id: "https://sources.example/mail",
  });
  const all = await removeAccess(["app"]);
  assert.equal(all.ended_count, 1);
  assert.equal(
    (await list()).find((app) => app.client_id === "app")?.sources.some((s) => s.in_force),
    false,
  );
  assert.equal(
    (await read("SELECT status FROM grant_packages WHERE package_id='package'"))[0]?.status,
    "revoked",
  );
  assert.equal((await removeAccess(["app"])).ended_count, 0);
  assert.equal(
    (await read("SELECT event_id FROM spine_events WHERE event_type='grant_package.revoked'")).length,
    1,
  );
  const tokenRows = await read("SELECT revoked FROM tokens WHERE client_id='app'");
  assert.equal(tokenRows.length, 3);
  assert.ok(tokenRows.every((row) => row.revoked === true || row.revoked === 1));
  assert.equal((await read("SELECT client_id FROM oauth_clients WHERE client_id='app'")).length, 1);

  const webIds = ["https://chatgpt.com/chat", "https://chatgpt.com/chat-v2", "https://chatgpt.com/codex"];
  for (const [index, clientId] of webIds.entries()) {
    const grantId = `web_remove_${index}`;
    const grant =
      typeof fixture.grant_json === "string" ? JSON.parse(fixture.grant_json) : structuredClone(fixture.grant_json);
    grant.grant_id = grantId;
    grant.client = { client_display: { name: index === 2 ? "Codex" : "ChatGPT" }, client_id: clientId };
    // biome-ignore lint/performance/noAwaitInLoops: Both store adapters seed the same complete persisted grants.
    await write(
      `INSERT INTO grants(grant_id, subject_id, client_id, grant_json, storage_binding_json, access_mode, issued_at)
        VALUES (?, 'owner_apps', ?, ?, ?, 'continuous', ?)`,
      [grantId, clientId, JSON.stringify(grant), JSON.stringify({ connector_id: "mail" }), ISSUED]
    );
  }
  const removedWeb = await removeAccess(webIds.slice(0, 2));
  assert.equal(removedWeb.ended_count, 2);
  assert.deepEqual(
    (await read("SELECT grant_id, status FROM grants WHERE grant_id LIKE 'web_remove_%' ORDER BY grant_id")).map(
      (row) => row.status
    ),
    ["revoked", "revoked", "active"]
  );

  for (let index = 0; index < 55; index += 1) {
    await write(
      `INSERT INTO grants(grant_id, subject_id, client_id, grant_json, access_mode, issued_at)
      VALUES (?, 'owner_many_apps', ?, '{}', 'continuous', ?)`,
      [`many_grant_${index}`, `many_app_${index}`, ISSUED],
    );
  }
  const complete = await spine.listAppAccess("owner_many_apps", NOW);
  assert.equal(complete.length, 55, "the list includes registrations beyond the former 50-grant page");
  assert.equal(
    complete.every((app) => app.sources[0]?.in_force),
    true,
  );
}

test("SQLite app removal preserves sibling package access, audit fields, tokens and registration", async () => {
  initDb();
  try {
    await checkRemoval(
      async (sql, values) =>
        getDb()
          .prepare(sql)
          .run(...values),
      async (sql) => getDb().prepare(sql).all() as Record<string, unknown>[],
    );
  } finally {
    closeDb();
  }
});

async function checkLateMember(write: Write, read: (sql: string) => Promise<Record<string, unknown>[]>) {
  for (const id of ["early_1", "early_2", "late", "foreign"]) {
    await write(
      `INSERT INTO grants(grant_id, subject_id, client_id, grant_json, access_mode, issued_at)
       VALUES (?, ?, 'late_app', '{}', 'continuous', ?)`,
      [id, id === "foreign" ? "someone_else" : "owner_late", ISSUED],
    );
  }
  for (const id of ["late_package", "foreign_package"]) {
    await write(
      `INSERT INTO grant_packages(package_id, subject_id, client_id, package_json, created_at, approved_at)
       VALUES (?, 'owner_late', 'late_app', '{}', ?, ?)`,
      [id, ISSUED, ISSUED],
    );
  }
  const member = (packageId: string, grantId: string) =>
    write(
      `INSERT INTO grant_package_members(package_id, grant_id, token_id, source_json, added_at)
       VALUES (?, ?, ?, '{}', ?)`,
      [packageId, grantId, `token_${grantId}`, ISSUED],
    );
  const status = async (table: "grants" | "grant_packages", key: string, id: string) =>
    (await read(`SELECT status FROM ${table} WHERE ${key}='${id}'`))[0]?.status;
  await member("late_package", "early_1");
  await member("late_package", "early_2");
  // The removal was requested while the package held two grants; a third joins before it runs.
  await member("late_package", "late");
  const ended = await endAppAccess(scopeFor("owner_late"), {
    grantIds: ["early_1", "early_2"],
    packageIds: ["late_package"],
  });
  assert.deepEqual([...ended.ended_grant_ids].sort(), ["early_1", "early_2", "late"]);
  assert.equal(await status("grants", "grant_id", "late"), "revoked", "the grant that joined in between ended too");
  assert.equal(await status("grant_packages", "package_id", "late_package"), "revoked");
  assert.equal(
    (await read("SELECT status FROM grant_package_members WHERE package_id='late_package'")).every(
      (row) => row.status === "revoked",
    ),
    true,
  );
  // A package that holds another person's grant refuses the whole removal and changes nothing.
  await member("foreign_package", "foreign");
  await assert.rejects(
    endAppAccess(scopeFor("owner_late"), { grantIds: [], packageIds: ["foreign_package"] }),
    /not this owner/,
  );
  assert.equal(await status("grants", "grant_id", "foreign"), "active");
  assert.equal(await status("grant_packages", "package_id", "foreign_package"), "active");
}

test("SQLite: a grant that joins a package before its removal runs is ended too, and another person's grant refuses it", async () => {
  initDb();
  try {
    await checkLateMember(
      async (sql, values) => getDb().prepare(sql).run(...values),
      async (sql) => getDb().prepare(sql).all() as Record<string, unknown>[],
    );
  } finally {
    closeDb();
  }
});

test("Postgres: a grant that joins a package before its removal runs is ended too, and another person's grant refuses it", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withTemporaryPostgresDatabase(
    {
      connectionString: configuredPostgresTestUrl as string,
      databaseName: `dc_late_${randomUUID().replaceAll("-", "")}`,
      closeConnections: closePostgresStorage,
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await checkLateMember(
        async (sql, values) => {
          let index = 0;
          return postgresQuery(sql.replaceAll("?", () => `$${++index}`), values);
        },
        async (sql) => (await postgresQuery(sql)).rows,
      );
    },
  );
});

test("a multi-connection permission attributes reads to the right connection and refuses a partial revoke", async () => {
  try {
    await sqliteFixture();
    const db = getDb();
    const row = db.prepare("SELECT grant_json FROM grants WHERE grant_id='in_force'").get() as {
      grant_json: string;
    };
    const grant = JSON.parse(row.grant_json);
    grant.streams[0].instance_ids.push("cin_other");
    db.prepare("UPDATE grants SET grant_digest = NULL, grant_json=? WHERE grant_id='in_force'").run(JSON.stringify(grant));
    await spine.emitSpineEvent({
      event_type: "disclosure.served",
      grant_id: "in_force",
      object_id: "in_force",
      object_type: "grant",
      status: "succeeded",
      occurred_at: "2026-11-24T01:00:00.000Z",
      data: { connector_instance_id: "cin_mail" },
    });
    // Home asks for this list on every view: the events are read once, and give the times the reading projection gives.
    const statements: string[] = [];
    const counted: spine.SpineDatabase = {
      prepare: (sql) => {
        statements.push(sql);
        return db.prepare(sql);
      },
    };
    const apps = await spine.listAppAccessSqlite("owner_apps", NOW, counted);
    assert.equal(statements.filter((sql) => /FROM spine_events e\b[^;]*disclosure\.served/u.test(sql)).length, 1);
    const reading = await readAppReadingProjection("owner_apps", { first: "0001-01-01", last: "9999-12-30", offset: 0 }, "sqlite");
    const latest = (times: (string | null | undefined)[]) => times.filter(Boolean).sort().at(-1);
    assert.equal(
      latest(apps.flatMap((entry) => entry.sources.map((source) => source.last_read_at))),
      latest(reading.grants.map((grant) => grant.last_read_at)),
    );
    const app = apps.find((entry) => entry.client_id === "app");
    assert.ok(app);
    const mail = app.sources.find((source) => source.source.connection_id === "cin_mail");
    assert.ok(mail);
    assert.equal(mail.last_read_at, "2026-11-24T01:00:00.000Z");
    assert.equal(
      app.sources.find((source) => source.source.connection_id === "cin_other")?.last_read_at,
      "2026-11-24T00:00:00.000Z",
    );
    assert.deepEqual(appAccessRemovalTargets(apps, ["app"], mail.source), { refused: "covers_other_sources" });
  } finally {
    closeDb();
  }
});

test("Postgres app removal preserves sibling package access, audit fields, tokens and registration", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withTemporaryPostgresDatabase(
    {
      connectionString: configuredPostgresTestUrl as string,
      databaseName: `dc_apps_test_${randomUUID().replaceAll("-", "")}`,
      closeConnections: closePostgresStorage,
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await checkRemoval(
        async (sql, values) => {
          let index = 0;
          return postgresQuery(
            sql.replaceAll("?", () => `$${++index}`),
            values,
          );
        },
        async (sql) => (await postgresQuery(sql)).rows,
      );
    },
  );
});

async function checkMergedSources(write: Write, list: () => Promise<AppAccess[]> | AppAccess[]) {
  for (const service of ["solo", "multi"]) await write("INSERT INTO connectors(connector_id, manifest) VALUES (?, '{}')", [service]);
  for (const [id, service] of [["cin_solo", "solo"], ["cin_one", "multi"], ["cin_two", "multi"], ["cin_three", "multi"]]) {
    await write(`INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_json, source_binding_key, status, created_at, updated_at)
      VALUES (?, 'merge_owner', ?, 'Practice', 'account', '{}', ?, 'active', ?, ?)`, [id!, service!, id!, ISSUED, ISSUED]);
  }
  for (const [id, service, connection, kind, sourceKind] of [
    ["solo_specific", "solo", "cin_solo", "messages", "connector"],
    ["solo_service", "solo", null, "threads", "provider_native"],
    ["multi_specific", "multi", "cin_one", "messages", "connector"],
    ["multi_service", "multi", null, "threads", "provider_native"],
  ]) {
    await write(`INSERT INTO grants(grant_id, subject_id, client_id, grant_json, storage_binding_json, access_mode, issued_at)
      VALUES (?, 'merge_owner', 'merge_app', ?, ?, 'continuous', ?)`,
      [id!, JSON.stringify({source:{kind:sourceKind,id:service},streams:[{name:kind,...(connection?{instance_ids:[connection]}:{})}]}),JSON.stringify({connector_id:service}),ISSUED]);
  }
  const app=(await list())[0]!;
  assert.equal(app.sources.length,3);
  const solo=app.sources.find(s=>s.source.connection_id==='cin_solo')!;
  assert.deepEqual(solo.kinds,['messages','threads']);
  assert.deepEqual(solo.active_grant_ids,['solo_service','solo_specific']);
  const all=app.sources.find(s=>s.source.connector_id==='multi'&&!s.source.connection_id)!;
  assert.equal(all.all_accounts,true);
  assert.equal(all.connection_ids?.length,3);
  const apps=await list();
  assert.deepEqual(appAccessRemovalTargets(apps,['merge_app'],solo.source),{grantIds:['solo_service','solo_specific']});
  assert.deepEqual(appAccessRemovalTargets(apps,['merge_app'],all.source),{grantIds:['multi_service']});
}
test('SQLite merges service-only access using the owner connection inventory and removes exactly its permissions',async()=>{
  initDb();try{await checkMergedSources(async(sql,values)=>getDb().prepare(sql).run(...values),()=>spine.listAppAccessSqlite('merge_owner',NOW));}finally{closeDb();}
});
test('Postgres merges service-only access using the owner connection inventory and removes exactly its permissions',{skip:configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset"},async()=>{
  await withTemporaryPostgresDatabase({connectionString:configuredPostgresTestUrl!,databaseName:`dc_merge_${randomUUID().replaceAll('-','')}`,closeConnections:closePostgresStorage},async databaseUrl=>{
    await initPostgresStorage({backend:'postgres',databaseUrl});
    await checkMergedSources(async(sql,values)=>{let i=0;return postgresQuery(sql.replaceAll('?',()=>`$${++i}`),values);},()=>postgresListAppAccess('merge_owner',NOW));
  });
});

test("a service-only row retains reads attributed to any of its accounts",()=>{
 const apps=projectAppAccess([{grant_id:"service",client_id:"app",status:"active",issued_at:ISSUED,expires_at:null,grant_json:{source:{kind:"connector",id:"mail"},streams:[{name:"messages"}]},storage_binding_json:{connector_id:"mail"},trust_signal_json:null,metadata_json:null}],[{grant_id:"service",connector_instance_id:"cin_one",last_read_at:NOW,revoked_at:null,reads_last_7_days:1}],[],[],NOW,[{connector_id:"mail",connector_instance_id:"cin_one"},{connector_id:"mail",connector_instance_id:"cin_two"}]);
 assert.equal(apps[0]?.sources[0]?.last_read_at,NOW);
 assert.equal(apps[0]?.sources[0]?.all_accounts,true);
});

test("a redirect to this computer is read by the one this-device rule, and look-alikes are not", () => {
  const returnsHere = (host: string) => allRedirectsLoopback([`http://${host}/callback`]);
  for (const host of ["localhost", "127.0.0.1", "127.1.2.3", "[::1]", "[::ffff:127.0.0.1]"]) {
    assert.equal(returnsHere(host), true, host);
  }
  for (const host of ["localhost.", "127.0.0.1.evil.example", "1127.0.0.1", "128.0.0.1", "localhost.evil.example", "example.com", "0.0.0.0", "x.localhost"]) {
    assert.equal(returnsHere(host), false, host);
  }
});

test("grant access merges exact registry aliases and preserves unrelated identities", () => {
  const ids = [
    "mail",
    "https://registry.pdpp.dev/connectors/mail",
    "https://registry.pdpp.org/connectors/mail",
    "https://registry.pdpp.dev/connectors/mail/v2",
    "https://registry.pdpp.dev/connectors/mail/",
  ];
  const [app] = projectAppAccess(ids.map((id, index) => ({
    grant_id: String(index),
    client_id: "app",
    status: index === 4 ? "revoked" : "active",
    issued_at: ISSUED,
    expires_at: null,
    grant_json: { source: { kind: "connector", id }, streams: [{ name: index === 4 ? "threads" : "messages" }] },
    storage_binding_json: index === 0 ? { connector_id: id } : null,
    trust_signal_json: null,
    metadata_json: null,
  })), [], [], [], NOW);

  assert.deepEqual(app?.sources.map((row) => row.source.id).sort(), [ids[3], ids[2], ids[0]]);
  const mail = app?.sources.find((row) => row.source.id === "mail");
  assert.deepEqual(mail?.grant_ids, ["0", "1", "4"]);
  assert.deepEqual(mail?.active_grant_ids, ["0", "1"]);
  assert.deepEqual(mail?.kinds, ["messages"]);
});

test("an app's kinds carry the limits the person chose, and only while every approval in force limits them", () => {
  const grant = (id: string, status: string, stream: Record<string, unknown>) => ({
    grant_id: id, client_id: "app", status, issued_at: ISSUED, expires_at: null,
    grant_json: { source: { kind: "connector", id: "notebook" }, streams: [{ name: "notes", instance_ids: ["cin_a"], ...stream }, { name: "tags", instance_ids: ["cin_a"] }] },
    storage_binding_json: { connector_id: "notebook" }, trust_signal_json: null, metadata_json: null,
  });
  const december = { fields: ["title", "id"], time_constraint: { field: "written_at", since: "2026-12-02T00:00:00.000Z", until: "2026-12-13T00:00:00.000Z" } };
  const limits = (...grants: ReturnType<typeof grant>[]) => projectAppAccess(grants, [], [], [], NOW)[0]?.sources[0]?.kind_limits;
  const chosen = { fields: ["id", "title"], since: "2026-12-02T00:00:00.000Z", until: "2026-12-13T00:00:00.000Z" };

  assert.deepEqual(limits(grant("1", "active", december)), { notes: [chosen] }, "a kind with no limit is not listed");
  assert.deepEqual(limits(grant("1", "active", december), grant("2", "active", december)), { notes: [chosen] });
  assert.deepEqual(limits(grant("1", "active", december), grant("2", "active", { resources: ["r1", "r2"] })), { notes: [chosen, { records: 2 }] });
  assert.equal(limits(grant("1", "active", december), grant("2", "active", {})), undefined, "one approval without a limit gives the whole kind");
  assert.deepEqual(limits(grant("1", "revoked", {}), grant("2", "active", december)), { notes: [chosen] }, "ended access widens nothing");
  assert.deepEqual(limits(grant("1", "active", december), grant("2", "revoked", {})), { notes: [chosen] });
});

test("a source names the approvals in force, one for each package, and not the ones that ended", () => {
  const grant = (id: string, issued_at: string, connection: string, expires_at: string | null = null) => ({
    grant_id: id, client_id: "app", status: "active", issued_at, expires_at,
    grant_json: { source: { kind: "connector", id: "notebook" }, streams: [{ name: "notes", instance_ids: [connection] }] },
    storage_binding_json: { connector_id: "notebook" }, trust_signal_json: null, metadata_json: null,
  });
  const member = (grant_id: string) => ({ grant_id, package_id: "pkg_1" });
  const sources = projectAppAccess([
    grant("old", "2026-08-01T09:00:00.000Z", "cin_a", "2026-08-02T09:00:00.000Z"),
    grant("one", "2026-11-04T10:00:00.000Z", "cin_a"),
    grant("two", "2026-11-04T10:00:00.004Z", "cin_b"),
    grant("three", "2026-11-04T15:00:00.000Z", "cin_a"),
  ], [], [member("one"), member("two")], [], NOW)[0]?.sources ?? [];
  const approvals = (connection: string) => sources.find((entry) => entry.source.connection_id === connection)?.active_approvals;
  assert.deepEqual(approvals("cin_a"), [{ id: "pkg_1", issued_at: "2026-11-04T10:00:00.000Z" }, { id: "three", issued_at: "2026-11-04T15:00:00.000Z" }]);
  assert.deepEqual(approvals("cin_b"), [{ id: "pkg_1", issued_at: "2026-11-04T10:00:00.004Z" }]);
  assert.equal(sources.find((entry) => entry.source.connection_id === "cin_a")?.first_issued_at, "2026-08-01T09:00:00.000Z", "the first of all its grants is unchanged");
  const [ended] = projectAppAccess([grant("old", "2026-08-01T09:00:00.000Z", "cin_a", "2026-08-02T09:00:00.000Z")], [], [], [], NOW)[0]?.sources ?? [];
  assert.equal(ended?.active_approvals, undefined);
});

test("each approval carries the time limits its own active access states for the source", () => {
  const month = { max_duration: "P30D", on_expiry: "delete" };
  const grant = (id: string, issued_at: string, retention: object | null, status = "active") => ({
    grant_id: id, client_id: "app", status, issued_at, expires_at: null,
    grant_json: { source: { kind: "connector", id: "notebook" }, streams: [{ name: "notes", instance_ids: ["cin_a"] }], ...(retention && { retention }) },
    storage_binding_json: { connector_id: "notebook" }, trust_signal_json: null, metadata_json: null,
  });
  const member = (grant_id: string) => ({ grant_id, package_id: "pkg_1" });
  const [source] = projectAppAccess([
    grant("limited", "2026-11-01T10:00:00.000Z", month),
    grant("unlimited", "2026-11-02T10:00:00.000Z", null),
    grant("one", "2026-11-03T10:00:00.000Z", month),
    grant("two", "2026-11-03T10:00:00.004Z", null),
    grant("ended", "2026-11-04T10:00:00.000Z", { max_duration: "P7D" }, "revoked"),
  ], [], [member("one"), member("two")], [], NOW)[0]?.sources ?? [];
  assert.deepEqual(source?.active_approvals, [
    { id: "limited", issued_at: "2026-11-01T10:00:00.000Z", retention_limits: [month] },
    { id: "unlimited", issued_at: "2026-11-02T10:00:00.000Z" },
    { id: "pkg_1", issued_at: "2026-11-03T10:00:00.000Z", retention_limits: [month, null] },
  ]);
});

test("a source is marked only when all its active access is single use", () => {
  const grant = (id: string, mode: string, status = "active") => ({
    grant_id: id,
    client_id: "app",
    status,
    issued_at: ISSUED,
    expires_at: null,
    grant_json: { access_mode: mode, source: { kind: "connector", id: "mail" }, streams: [{ name: "messages" }] },
    storage_binding_json: { connector_id: "mail" },
    trust_signal_json: null,
    metadata_json: null,
  });
  const project = (rows: ReturnType<typeof grant>[]) => projectAppAccess(rows, [], [], [], NOW)[0]?.sources[0];
  const shortLived = grant("once", "single_use");
  const ongoing = grant("ongoing", "continuous");
  assert.equal(project([shortLived])?.short_lived, true);
  assert.equal(project([shortLived, ongoing])?.short_lived, undefined);
  assert.equal(project([ongoing, shortLived])?.short_lived, undefined);
  assert.equal(project([grant("old", "continuous", "revoked"), shortLived])?.short_lived, true);
});

test("an app's return host says whether it came from a registered redirect, a custom-scheme redirect or the client id", () => {
  const grant = (clientId: string, metadata: unknown) => ({
    grant_id: `g-${clientId}`,
    client_id: clientId,
    status: "active",
    issued_at: ISSUED,
    expires_at: null,
    grant_json: { access_mode: "continuous", source: { kind: "connector", id: "mail" }, streams: [{ name: "messages" }] },
    storage_binding_json: { connector_id: "mail" },
    trust_signal_json: null,
    metadata_json: metadata,
  });
  const projected = projectAppAccess(
    [
      grant("cli_web", { client_name: "Web", redirect_uris: ["https://App.Example.com/callback"] }),
      grant("cli_native", { client_name: "Native", redirect_uris: ["myapp://app.example.com/callback"] }),
      grant("cli_bare", { client_name: "Bare", redirect_uris: [] }),
      // Registered before redirects were kept: only the client id says anything, and anyone can write a client id.
      grant("https://old.example/client.json", null),
    ],
    [],
    [],
    [],
    NOW
  );
  const [registered, native, bare, fallback] = ["cli_web", "cli_native", "cli_bare", "https://old.example/client.json"].map((id) =>
    projected.find((app) => app.client_id === id)
  );
  assert.deepEqual([registered?.return_host, registered?.return_host_from], ["app.example.com", "web_redirect"]);
  // Still shown, as before: it is the label the sign-in screens print. It is only never evidence.
  assert.deepEqual([native?.return_host, native?.return_host_from], ["app.example.com", "other_redirect"]);
  assert.deepEqual([bare?.return_host, bare?.return_host_from], [null, null]);
  assert.deepEqual([fallback?.return_host, fallback?.return_host_from], ["old.example", "client_id"]);
});

test("a registration vouches only if every redirect it registered is a web redirect on one host, whatever the order", () => {
  const grant = (clientId: string, redirectUris: string[]) => ({
    grant_id: `g-${clientId}`,
    client_id: clientId,
    status: "active",
    issued_at: ISSUED,
    expires_at: null,
    grant_json: { access_mode: "continuous", source: { kind: "connector", id: "mail" }, streams: [{ name: "messages" }] },
    storage_binding_json: { connector_id: "mail" },
    trust_signal_json: null,
    metadata_json: { client_name: clientId, redirect_uris: redirectUris },
  });
  const cases: [string, string[], string | null][] = [
    ["web-only", ["https://claude.ai/cb"], "web_redirect"],
    ["web-twice-same-host", ["https://claude.ai/cb", "https://CLAUDE.ai/other"], "web_redirect"],
    // The same two redirects in both orders: the label must not depend on which is listed first.
    ["web-then-native", ["https://claude.ai/cb", "myapp://claude.ai/cb"], "other_redirect"],
    ["native-then-web", ["myapp://claude.ai/cb", "https://claude.ai/cb"], "other_redirect"],
    ["web-then-hostless-native", ["https://claude.ai/cb", "com.example.app:/cb"], "other_redirect"],
    ["hostless-native-then-web", ["com.example.app:/cb", "https://claude.ai/cb"], "other_redirect"],
    // Two web redirects at different hosts: the sign-in may go to either, so neither host is the app's place.
    ["web-two-hosts", ["https://claude.ai/cb", "https://elsewhere.example/cb"], "other_redirect"],
    ["web-two-hosts-reversed", ["https://elsewhere.example/cb", "https://claude.ai/cb"], "other_redirect"],
    ["web-and-a-non-address", ["https://claude.ai/cb", 7 as unknown as string], "other_redirect"],
  ];
  const projected = projectAppAccess(cases.map(([id, uris]) => grant(id, uris)), [], [], [], NOW);
  for (const [id, , expected] of cases) {
    assert.equal(projected.find((app) => app.client_id === id)?.return_host_from, expected, id);
  }
});
