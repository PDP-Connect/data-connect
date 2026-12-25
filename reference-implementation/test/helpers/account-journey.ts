// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// One made-up account on a real server, for tests of what happens to a source and its records when its sign-in
// changes. Only the provider is replaced: the credential check and the connector process refuse "wrong-sign-in", a
// sync with "unclear-sign-in" fails without saying why, and the credential check says that "other-account" is for
// another account.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { closeDb, getDb } from "../../server/db.ts";
import { startServer } from "../../server/index.ts";
import { closePostgresStorage, isPostgresStorageBackend, postgresQuery } from "../../server/postgres-storage.ts";
import {
  createRequestConnectorInstanceCredentialStore,
  createRequestConnectorInstanceStore,
} from "../../server/request-store-factories.ts";
import { createSourceHolds } from "../../server/source-holds.ts";
import { createSchedulerStore } from "../../server/stores/scheduler-store.ts";
import { closeTestServer } from "./close-test-server.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "../fixtures/demo-clients.ts";
import { configuredPostgresTestUrl } from "./postgres-test-urls.ts";
import { readShippedManifests } from "./shipped-manifests.ts";

process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY ??= "test account added again encryption key";

export const OWNER = "owner_local";
const JSON_HEADERS = { Accept: "application/json", "Content-Type": "application/json" };

export type Json = Record<string, unknown>;

export interface Account {
  readonly checksAtOnce: boolean;
  readonly connector: string;
  readonly kind: string;
  readonly fields: readonly string[];
  readonly file: string;
  readonly secret: (value: string) => string;
  readonly setupFields: Json;
  readonly stream: string;
  /** The connector needs no sign-in, so the owner connects it by running it and names no account. */
  readonly withoutAccount?: true;
}

// The shipped definitions. The first two cannot check a sign-in until a sync runs; the third checks it at once.
export const SLACK: Account = {
  checksAtOnce: false,
  connector: "slack",
  kind: "secret_bundle",
  fields: ["id"],
  file: "slack.json",
  // This kind seals every field of the sign-in together.
  secret: (value) =>
    JSON.stringify({ slack_cookie: `xoxd-${value}`, slack_token: `xoxc-${value}`, slack_workspace: "made-up-team" }),
  setupFields: { slack_workspace: "made-up-team" },
  stream: "workspace",
};
export const APPLE_CONTACTS: Account = {
  checksAtOnce: false,
  connector: "apple-contacts",
  fields: ["id"],
  file: "apple_contacts.json",
  kind: "app_password",
  secret: (value) => value,
  setupFields: { account_email: "made-up@example.com" },
  stream: "address_books",
};
export const STEAM: Account = {
  checksAtOnce: false,
  connector: "steam",
  fields: ["id"],
  file: "steam.json",
  kind: "api_key",
  secret: (value) => value,
  setupFields: { steamid: "76561190000000000" },
  stream: "owned_games",
};
export const YNAB: Account = {
  checksAtOnce: false,
  connector: "ynab",
  fields: ["id"],
  file: "ynab.json",
  kind: "personal_access_token",
  secret: (value) => value,
  setupFields: {},
  stream: "budgets",
};
export const GMAIL: Account = {
  checksAtOnce: true,
  connector: "gmail",
  fields: ["name"],
  file: "gmail.json",
  kind: "app_password",
  secret: (value) => value,
  setupFields: { account_email: "made-up@example.com" },
  stream: "labels",
};

export const POCKET: Account = {
  checksAtOnce: false,
  connector: "pocket",
  fields: ["id"],
  file: "pocket.json",
  kind: "none",
  secret: (value) => value,
  setupFields: {},
  stream: "items",
  withoutAccount: true,
};

const connectorDir = mkdtempSync(join(tmpdir(), "pdpp-added-again-connector-"));
const connectorPath = join(connectorDir, "connector.mjs");
writeFileSync(
  connectorPath,
  `
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).once("line", async (line) => {
  const given = line + JSON.stringify(process.env);
  const ending = /ends-with-([A-Za-z0-9_-]+)/.exec(given)?.[1];
  const { error, file, first } = ending ? JSON.parse(Buffer.from(ending, "base64url").toString()) : {};
  if (file) writeFileSync(file + ".used", "");
  while (file && !existsSync(file + ".released")) await new Promise((resolve) => setTimeout(resolve, 10));
  if (first) process.stdout.write(JSON.stringify(first) + "\\n");
  const refused = given.includes("wrong-sign-in") || given.includes("unclear-sign-in") || Boolean(ending);
  const done = ending
    ? { type: "DONE", status: "failed", records_emitted: 0, error }
    : given.includes("unclear-sign-in")
    ? { type: "DONE", status: "failed", records_emitted: 0, error: { message: "it did not work", retryable: false } }
    : refused
    ? { type: "DONE", status: "failed", records_emitted: 0, error: { code: "credential_rejected", message: "sign-in refused", retryable: false } }
    : { type: "DONE", status: "succeeded", records_emitted: 0 };
  process.stdout.write(JSON.stringify(done) + "\\n", () => process.exit(refused ? 1 : 0));
});
`,
  "utf8"
);
const ending = (value: Json) => `ends-with-${Buffer.from(JSON.stringify(value)).toString("base64url")}`;
/** A sign-in whose sync fails with exactly this error. */
export const endsWith = (error: Json): string => ending({ error });
/** The same, but the sync first asks the person for an approval in another app, and gets none. */
export const endsWithoutApproval = (error: Json): string =>
  ending({
    error,
    first: {
      assistance_request_id: "approval",
      message: "Approve this sign-in in the other app.",
      owner_action: "act_elsewhere",
      progress_posture: "blocked",
      response_contract: "none",
      type: "ASSISTANCE",
    },
  });
/** The same, but the sync that uses it goes on until `release` is called. */
export function endsWithOnRelease(error: Json) {
  const file = join(connectorDir, randomUUID());
  return {
    key: ending({ error, file }),
    release: () => writeFileSync(`${file}.released`, ""),
    async untilASyncUsesIt(): Promise<void> {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        if (existsSync(`${file}.used`)) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error("no sync used this sign-in");
    },
  };
}
after(() => rmSync(connectorDir, { force: true, recursive: true }));

async function request(url: string, init: RequestInit = {}): Promise<{ body: Json; status: number }> {
  const response = await fetch(url, init);
  const text = await response.text();
  return { body: text ? (JSON.parse(text) as Json) : {}, status: response.status };
}

const post = (url: string, body: unknown, headers: Record<string, string> = JSON_HEADERS) =>
  request(url, { body: JSON.stringify(body), headers, method: "POST" });

export function errorCode(result: { body: Json }): unknown {
  return (result.body.error as Json | undefined)?.code;
}

async function ownerToken(asUrl: string): Promise<string> {
  const form = (values: Record<string, string>): RequestInit => ({
    body: new URLSearchParams(values).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const device = await request(`${asUrl}/oauth/device_authorization`, form({ client_id: "pdpp_cli" }));
  await (
    await fetch(
      `${asUrl}/device/approve`,
      form({ subject_id: OWNER, user_code: String(device.body.user_code) })
    )
  ).text();
  const token = await request(
    `${asUrl}/oauth/token`,
    form({
      client_id: "pdpp_cli",
      device_code: String(device.body.device_code),
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    })
  );
  return String(token.body.access_token);
}

const shippedManifest = (account: Account): Json =>
  readShippedManifests().find((entry) => entry.file === account.file)?.manifest as Json;

/** One server, one account of `account.connector` with one record, and one app the owner approved for it. */
export class Journey {
  readonly #account: Account;
  readonly #asUrl: string;
  readonly #rsUrl: string;
  connectionId = "";
  #appToken = "";
  #ownerToken = "";

  /** Sends a line the server cannot accept. It keeps the line, and the owner can read it. */
  async sendUnreadableRecord(): Promise<{ body: Json; status: number }> {
    return await request(
      `${this.#rsUrl}/v1/ingest/${this.#account.stream}?connector_id=${this.#account.connector}` +
        `&connector_instance_id=${this.connectionId}`,
      {
        body: "{not a record",
        headers: { Authorization: `Bearer ${this.#ownerToken}`, "Content-Type": "application/x-ndjson" },
        method: "POST",
      }
    );
  }

  constructor(account: Account, asUrl: string, rsUrl: string) {
    this.#account = account;
    this.#asUrl = asUrl;
    this.#rsUrl = rsUrl;
  }

  addAccount() {
    return post(`${this.#asUrl}/_ref/connectors/${this.#account.connector}/draft-connection`, {
      setup_fields: this.#account.setupFields,
    });
  }

  signIn(value: string) {
    return post(`${this.#asUrl}/_ref/connections/${this.connectionId}/static-secret-credential`, {
      credential_kind: this.#account.kind,
      secret: this.#account.secret(value),
      setup_fields: this.#account.setupFields,
    });
  }

  /** Runs the connector by its name, as the owner does for a source without a named account. */
  async runConnector(): Promise<void> {
    const started = await post(`${this.#asUrl}/_ref/connectors/${this.#account.connector}/run`, {});
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const active = await createRequestConnectorInstanceStore().listActiveByConnector(OWNER, this.#account.connector);
    assert.equal(active.length, 1, "one source");
    this.connectionId = String(active[0]?.connectorInstanceId);
    await this.untilNoSyncRuns();
  }

  async connect(manifest: Json): Promise<void> {
    if (this.#account.withoutAccount) {
      await this.runConnector();
    } else {
      const created = await this.addAccount();
      assert.equal(created.status, 201, JSON.stringify(created.body));
      this.connectionId = String(created.body.connection_id);
      const signedIn = await this.signIn("first-sign-in");
      assert.equal(signedIn.status, 201, JSON.stringify(signedIn.body));
    }
    this.#ownerToken = await ownerToken(this.#asUrl);
    await this.saveRecord();
    assert.equal(await this.status(), "active");
    await this.approveApp(manifest);
    // Signing in started a sync. A test that then changes the key and asks for a sync would join that one.
    await this.untilNoSyncRuns();
  }

  /** Saves the one record of the source. */
  async saveRecord(): Promise<void> {
    const saved = await this.sendRecord(this.connectionId);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  }

  /** Sends the one record to the connection with this id. */
  sendRecord(connectionId: string) {
    const record = { id: "kept", name: "kept", url: "https://example.com/kept" };
    return request(
      `${this.#rsUrl}/v1/ingest/${this.#account.stream}?connector_id=${this.#account.connector}` +
        `&connector_instance_id=${connectionId}`,
      {
        body: JSON.stringify({ data: record, emitted_at: "2026-01-01T00:00:00Z", key: "kept" }),
        headers: { Authorization: `Bearer ${this.#ownerToken}`, "Content-Type": "application/x-ndjson" },
        method: "POST",
      }
    );
  }

  /** The app asks for the source as it is now and the owner reviews the request. The answer approves what was reviewed. */
  async reviewApp(manifest = shippedManifest(this.#account)): Promise<() => Promise<{ body: Json; status: number }>> {
    const pushed = await post(`${this.#asUrl}/oauth/par`, {
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/assist_export",
          purpose_description: "read what the owner connected",
          source: { id: (manifest.source as Json).id },
          streams: [{ fields: this.#account.fields, name: this.#account.stream }],
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_id: "longview",
    });
    const review = await post(`${this.#asUrl}/consent/review`, {
      request_uri: pushed.body.request_uri,
      subject_id: OWNER,
    });
    assert.ok(review.body.approval_review_revision, JSON.stringify([pushed.body, review.body]));
    return () =>
      post(`${this.#asUrl}/consent/approve`, {
        approval_review_revision: review.body.approval_review_revision,
        confirm_reviewed_decision: "1",
        request_uri: pushed.body.request_uri,
      });
  }

  /** The owner approves the app for the source as it is now; the app reads with this approval from here on. */
  async approveApp(manifest = shippedManifest(this.#account)): Promise<void> {
    const approved = await (await this.reviewApp(manifest))();
    assert.ok(approved.body.token, JSON.stringify(approved.body));
    this.#appToken = String(approved.body.token);
  }

  async status(): Promise<string | undefined> {
    return (await createRequestConnectorInstanceStore().get(this.connectionId))?.status;
  }

  /** Whether the server keeps the mark that this id was deleted. */
  async markedDeleted(connectionId: string): Promise<boolean> {
    return (await createRequestConnectorInstanceStore().getTombstoneByConnectionId(connectionId)) !== null;
  }

  async storedSecret(): Promise<string> {
    const stored = await createRequestConnectorInstanceCredentialStore().recoverSecret({
      connectorInstanceId: this.connectionId,
      ownerSubjectId: OWNER,
    });
    return stored.secret;
  }

  /** Puts a sign-in in the place of the stored one, as when the provider stops accepting a key that worked. */
  async store(value: string): Promise<void> {
    await createRequestConnectorInstanceCredentialStore().capture({
      connectorInstanceId: this.connectionId,
      credentialKind: this.#account.kind as "api_key",
      now: new Date().toISOString(),
      ownerSubjectId: OWNER,
      secret: this.#account.secret(value),
    });
  }

  async put(state: "active" | "paused" | "revoked"): Promise<void> {
    if (state === "active") return;
    const changed = await post(
      `${this.#asUrl}/_ref/connections/${this.connectionId}/${state === "paused" ? "pause" : "revoke"}`,
      {}
    );
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(await this.status(), state);
  }

  disconnect() {
    return post(`${this.#asUrl}/_ref/connections/${this.connectionId}/revoke`, {});
  }

  /** Asks to delete the source, once the sync that saving a sign-in started has ended. */
  async remove(query = ""): Promise<{ body: Json; status: number }> {
    for (let attempt = 0; ; attempt += 1) {
      const answer = await request(`${this.#asUrl}/_ref/connections/${this.connectionId}${query}`, { method: "DELETE" });
      if (errorCode(answer) !== "connection_run_active" || attempt >= 200) return answer;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** Deletes the source with its records. */
  async deleteSource(): Promise<void> {
    const deleted = await this.remove();
    assert.ok(deleted.status < 300, JSON.stringify(deleted.body));
  }

  /** The sync that was refused marks the stored sign-in just after it ends. */
  async signInMarkedRefused(): Promise<boolean> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const stored = await createRequestConnectorInstanceCredentialStore().getMetadata(this.connectionId);
      if (stored?.status === "rejected") return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  storedKey() {
    return createRequestConnectorInstanceCredentialStore().getMetadata(this.connectionId);
  }

  /** Why the source waits for a person, as the scheduler and the page read it; null when it does not. */
  async waitsFor(): Promise<string | null> {
    const source = { connectorId: this.#account.connector, connectorInstanceId: this.connectionId };
    const hold = (await createSourceHolds(createSchedulerStore()).read([source])).get(this.connectionId);
    return hold?.start === "person" ? hold.reason : null;
  }

  /** Lets the scheduler start one sync, and waits until it has recorded the end. */
  async scheduledSync(): Promise<void> {
    await this.untilNoSyncRuns();
    const lastRun = async () => (await createSchedulerStore().getLatestRunHistoryForConnection(this.connectionId))?.runId;
    const before = await lastRun();
    await this.#schedule(true);
    try {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        if ((await lastRun()) !== before) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error("the scheduler recorded no sync");
    } finally {
      await this.#schedule(false);
    }
  }

  // The first sync succeeded a moment ago, so the interval is the shortest there is.
  async #schedule(enabled: boolean): Promise<void> {
    const saved = await request(`${this.#asUrl}/_ref/connections/${this.connectionId}/schedule`, {
      body: JSON.stringify({ enabled, interval_seconds: 1 }),
      headers: JSON_HEADERS,
      method: "PUT",
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  }

  /** Waits for the sync that saving a sign-in started. */
  async untilNoSyncRuns(): Promise<void> {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (!(await createSchedulerStore().getActiveRun(this.connectionId))) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("a sync is still running");
  }

  /** Runs one sync, or joins the one that saving a sign-in started, and waits for its outcome. */
  async sync(): Promise<unknown> {
    const started = await post(`${this.#asUrl}/_ref/connections/${this.connectionId}/run`, {});
    const runId = /run_[0-9a-f-]{36}/.exec(JSON.stringify(started.body))?.[0];
    assert.ok(runId, JSON.stringify(started.body));
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const timeline = await request(`${this.#asUrl}/_ref/runs/${runId}/timeline`);
      const events = (timeline.body.data ?? timeline.body.events ?? []) as Json[];
      const end = events.find((event) => /^run\.(completed|failed|cancelled|abandoned)$/.test(String(event.event_type)));
      if (end) return end.event_type;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`run ${runId} did not end`);
  }

  get setupFields(): Json {
    return this.#account.setupFields;
  }

  async recordCount(): Promise<number> {
    const rows = await sql("SELECT record_key FROM records WHERE connector_instance_id = ?", [this.connectionId]);
    return rows.length;
  }

  /** What the owner and the approved app get when they read this source's records: the HTTP status and the count. */
  async reads(): Promise<Record<"app" | "owner", string>> {
    const read = async (token: string, scope: string): Promise<string> => {
      const answer = await request(`${this.#rsUrl}/v1/streams/${this.#account.stream}/records${scope}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return `${answer.status}, ${Array.isArray(answer.body.data) ? answer.body.data.length : errorCode(answer)}`;
    };
    return {
      app: await read(this.#appToken, ""),
      owner: await read(this.#ownerToken, `?connection_id=${this.connectionId}`),
    };
  }

  async assertListed(when: string): Promise<void> {
    const listed = await request(`${this.#asUrl}/_ref/connections`);
    assert.ok(
      (listed.body.data as Json[]).some((row) => row.connector_instance_id === this.connectionId),
      `the source is listed ${when}: ${JSON.stringify(listed.body.data)}`
    );
  }
}

async function sql(statement: string, values: string[]): Promise<unknown[]> {
  if (!isPostgresStorageBackend()) {
    const prepared = getDb().prepare(statement);
    return statement.startsWith("SELECT") ? prepared.all(...values) : [prepared.run(...values)];
  }
  let position = 0;
  return (await postgresQuery(statement.replace(/\?/g, () => `$${++position}`), values)).rows;
}

/** What adding the account again used to write over the existing source. */
export const overwriteAsOlderVersion = (journey: Journey) =>
  sql(
    `UPDATE connector_instances SET status = 'draft', revoked_at = NULL, source_binding_json = ?
     WHERE connector_instance_id = ?`,
    [JSON.stringify({ kind: "static_secret_draft", setup_fields: journey.setupFields }), journey.connectionId]
  );

export const emptySource = (journey: Journey) =>
  sql("DELETE FROM records WHERE connector_instance_id = ?", [journey.connectionId]);

export const READABLE = { app: "200, 1", owner: "200, 1" };

export async function withJourney(
  account: Account,
  databaseUrl: string | undefined,
  run: (journey: Journey) => Promise<void>,
  /** `keep` leaves the source in the file at `dbPath`; `resume` opens that file again with this source in it. */
  options: { readonly dbPath?: string; readonly keep?: boolean; readonly resume?: string } = {}
): Promise<void> {
  const manifest = shippedManifest(account);
  const server = await startServer({
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    connectorPathResolver: () => connectorPath,
    ...(databaseUrl ? { databaseUrl, storageBackend: "postgres" as const } : {}),
    dbPath: options.dbPath ?? ":memory:",
    ownerAuthPassword: "",
    ownerAuthSubjectId: OWNER,
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
    staticSecretCredentialProber: async ({ secret }: { secret: string }) => {
      if (!account.checksAtOnce) return { ok: true, skipped: true };
      return secret.includes("wrong-sign-in")
        ? { detail: null, ok: false, reason: "credential_rejected" }
        : {
            detail: null,
            identity: secret.includes("other-account") ? "other@example.com" : String(account.setupFields.account_email),
            ok: true,
          };
    },
  } as unknown as Parameters<typeof startServer>[0]);
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const registered = await post(`${asUrl}/connectors`, manifest);
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    const journey = new Journey(account, asUrl, `http://localhost:${server.rsPort}`);
    if (options.resume) journey.connectionId = options.resume;
    else await journey.connect(manifest);
    try {
      await run(journey);
    } finally {
      // The PostgreSQL test database is shared by every case, so each case removes its own source.
      if (!options.keep) await journey.deleteSource();
    }
  } finally {
    await closeTestServer(server);
    await closePostgresStorage();
    closeDb();
  }
}

const postgresUrl = configuredPostgresTestUrl;
/** Every case runs on both databases. */
export const databases: [string, string | undefined, false | string][] = [
  ["SQLite", undefined, false],
  ["PostgreSQL", postgresUrl ?? undefined, postgresUrl ? false : "PDPP_TEST_POSTGRES_URL not set"],
];
