// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Ask's console MCP endpoint against the real reference server: real tools,
 * real resource server, an owner bearer minted by the server. The session
 * check is injected (it is the console's only seam to the authorization
 * server); everything else is the production path.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The reference server graph has top-level await; this package is CJS, so load it dynamically.
const ref = async () => {
  const base = "../../../../../../reference-implementation";
  const [auth, db, index, records, instances, close, creds] = await Promise.all([
    import(`${base}/server/auth.ts`),
    import(`${base}/server/db.ts`),
    import(`${base}/server/index.ts`),
    import(`${base}/server/records.ts`),
    import(`${base}/server/stores/connector-instance-store.ts`),
    import(`${base}/test/helpers/close-test-server.ts`),
    import(`${base}/test/helpers/introspection-test-credentials.ts`),
  ]);
  return {
    closeTestServer: close.closeTestServer,
    createSqliteConnectorInstanceStore: instances.createSqliteConnectorInstanceStore,
    getDb: db.getDb,
    ingestRecord: records.ingestRecord,
    issueOwnerToken: auth.issueOwnerToken as (subject: string) => Promise<string>,
    startServer: index.startServer,
    TEST_INTROSPECTION_SERVER_OPTS: creds.TEST_INTROSPECTION_SERVER_OPTS,
  };
};
type Ref = Awaited<ReturnType<typeof ref>>;
import { type ConsoleMcpDeps, handleConsoleMcp, type RequestLogLine } from "./console-mcp-handler.ts";

const HOST = "console.test";
const ORIGIN = `http://${HOST}`;

async function seed(r: Ref, as: string): Promise<void> {
  for (const name of ["spotify", "github"]) {
    const raw = JSON.parse(
      readFileSync(
        new URL(`../../../../../../reference-implementation/fixtures/seed-manifests/${name}.json`, import.meta.url),
        "utf8"
      )
    );
    await fetch(`${as}/connectors`, {
      body: JSON.stringify({ ...raw, connector_id: name }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    const now = new Date().toISOString();
    await r.createSqliteConnectorInstanceStore().upsert({
      connectorId: name,
      connectorInstanceId: `cin_${name}`,
      createdAt: now,
      displayName: `${name} account`,
      ownerSubjectId: "owner_local",
      sourceBinding: { fixture: name },
      sourceBindingKey: `cin_${name}`,
      sourceKind: "account",
      status: "active",
      updatedAt: now,
    });
  }
  await r.ingestRecord(
    { connector_id: "spotify", connector_instance_id: "cin_spotify" },
    {
      data: { id: "t1", name: "Coffee Filter Blues" },
      emitted_at: new Date().toISOString(),
      key: "t1",
      stream: "saved_tracks",
    } as never
  );
}

async function withWorld(
  run: (world: { deps: ConsoleMcpDeps; token: string; post: (body: unknown, init?: RequestInit) => Promise<Response> }) => Promise<void>,
  overrides: Partial<ConsoleMcpDeps> = {}
): Promise<void> {
  const r = await ref();
  const server = await r.startServer({
    asPort: 0,
    dbPath: ":memory:",
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
    ...r.TEST_INTROSPECTION_SERVER_OPTS,
  });
  try {
    await seed(r, `http://localhost:${server.asPort}`);
    const token = await r.issueOwnerToken("owner_local");
    const deps: ConsoleMcpDeps = {
      getOwnerToken: async () => token,
      hasOwnerSession: async () => true,
      isAllowedHost: (host) => host === HOST,
      rsUrl: `http://localhost:${server.rsPort}`,
      ...overrides,
    };
    const post = (body: unknown, init: RequestInit = {}) =>
      handleConsoleMcp(
        new Request(`${ORIGIN}/api/chat/mcp`, {
          body: JSON.stringify(body),
          headers: { "content-type": "application/json", host: HOST, origin: ORIGIN },
          method: "POST",
          ...init,
        }),
        deps
      );
    await run({ deps, post, token });
  } finally {
    await r.closeTestServer(server);
  }
}

const rpc = (method: string, params?: unknown) => ({ id: 1, jsonrpc: "2.0", method, params });
const call = (name: string, args: unknown) => rpc("tools/call", { arguments: args, name });

test("a signed-in session lists the read tools and runs a read", async () => {
  await withWorld(async ({ post }) => {
    const list = await post(rpc("tools/list"));
    assert.equal(list.status, 200);
    const names = ((await list.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    assert.deepEqual(names.sort(), ["aggregate", "fetch", "query_records", "read_record_field", "schema", "search"]);

    // No connection_id: the one source that has the stream is resolved for the caller.
    const read = await post(call("query_records", { stream: "saved_tracks" }));
    assert.equal(read.status, 200);
    const text = await read.text();
    assert.match(text, /Coffee Filter Blues/);
    assert.doesNotMatch(text, /isError":true/);

    // Search fans in across every source with the owner bearer; the seed fixtures declare no searchable fields, so no hits.
    const search = await (await post(call("search", { q: "coffee" }))).text();
    assert.match(search, /search: 0 hit\(s\)/);
  });
});

test("no session gets 401 and the token is never minted", async () => {
  let minted = 0;
  await withWorld(
    async ({ post }) => {
      const response = await post(rpc("tools/list"));
      assert.equal(response.status, 401);
      assert.equal(minted, 0);
    },
    {
      getOwnerToken: async () => {
        minted += 1;
        return "unused";
      },
      hasOwnerSession: async () => false,
    }
  );
});

test("a cross-origin, wrong-host or non-JSON request is refused before the session is read", async () => {
  let sessionReads = 0;
  await withWorld(
    async ({ post }) => {
      const cases: RequestInit[] = [
        { headers: { "content-type": "application/json", host: HOST, origin: "https://evil.example" } },
        { headers: { "content-type": "application/json", host: HOST } },
        { headers: { "content-type": "application/json", host: HOST, origin: ORIGIN, "sec-fetch-site": "cross-site" } },
        { headers: { "content-type": "text/plain", host: HOST, origin: ORIGIN } },
        { headers: { "content-type": "application/json", host: "other.test", origin: "http://other.test" } },
      ];
      for (const init of cases) {
        assert.equal((await post(rpc("tools/list"), init)).status, 403);
      }
      assert.equal(sessionReads, 0);
    },
    {
      hasOwnerSession: async () => {
        sessionReads += 1;
        return true;
      },
    }
  );
});

test("only read methods and read tools are reachable", async () => {
  await withWorld(async ({ post }) => {
    for (const body of [
      rpc("resources/read", { uri: "pdpp://x" }),
      rpc("prompts/list"),
      call("delete_record", { stream: "saved_tracks", key: "t1" }),
      call("create_record", {}),
      [rpc("tools/list"), call("write_something", {})],
    ]) {
      const response = await post(body);
      assert.equal(response.status, 403, JSON.stringify(body));
    }
    const gone = (await ref()).getDb().prepare("SELECT COUNT(*) AS n FROM records WHERE record_key = 't1'").get() as { n: number };
    assert.equal(gone.n, 1);
  });
});

test("the owner bearer never appears in a response", async () => {
  await withWorld(async ({ post, token }) => {
    for (const body of [rpc("initialize", {}), rpc("tools/list"), call("schema", {}), call("query_records", { stream: "nope" })]) {
      const response = await post(body);
      assert.ok(!(await response.text()).includes(token));
      assert.equal(response.headers.get("authorization"), null);
    }
  });
});

test("an owner with no stream by that name gets a not-found tool error, not a widened read", async () => {
  await withWorld(async ({ post }) => {
    const text = await (await post(call("query_records", { stream: "no_such_stream" }))).text();
    assert.match(text, /No source has a stream named/);
  });
});

test("reads are scoped to the subject the bearer was issued for", async () => {
  // The test world has one owner password per server, so a second signed-in
  // person cannot log in. Isolation is tested where it is enforced: a bearer
  // for another subject sees none of owner_local's records.
  await withWorld(async ({ deps }) => {
    const other = await (await ref()).issueOwnerToken("owner_other");
    const post = (body: unknown) =>
      handleConsoleMcp(
        new Request(`${ORIGIN}/api/chat/mcp`, {
          body: JSON.stringify(body),
          headers: { "content-type": "application/json", host: HOST, origin: ORIGIN },
          method: "POST",
        }),
        { ...deps, getOwnerToken: async () => other }
      );
    const text = await (await post(call("search", { q: "coffee" }))).text();
    assert.doesNotMatch(text, /Coffee Filter Blues/);
    const read = await (await post(call("query_records", { stream: "saved_tracks" }))).text();
    assert.doesNotMatch(read, /Coffee Filter Blues/);
  });
});

test("Chat reads appear in Activity exactly as Explore's do", async () => {
  await withWorld(async ({ deps, post, token }) => {
    const db = (await ref()).getDb();
    const events = () => (db.prepare("SELECT COUNT(*) AS n FROM spine_events").get() as { n: number }).n;
    const ownerGet = async (path: string) => {
      const before = events();
      const response = await fetch(`${deps.rsUrl}${path}`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(response.status, 200);
      return events() - before;
    };

    // Explore's path: owner bearer straight to the resource server.
    const readDelta = await ownerGet("/v1/streams/saved_tracks/records?connection_id=cin_spotify");
    const schemaDelta = await ownerGet("/v1/schema");
    assert.ok(readDelta > 0, "owner reads are traced");

    // Ask's read is the same read plus the schema lookup that picks the source.
    const before = events();
    assert.equal((await post(call("query_records", { stream: "saved_tracks" }))).status, 200);
    assert.equal(events() - before, readDelta + schemaDelta);
  });
});

test("each request leaves one log line with the status, the time, the method and the tool, and nothing the person asked or got back", async () => {
  const lines: RequestLogLine[] = [];
  await withWorld(
    async ({ post }) => {
      await post(call("query_records", { filter: { name: "Coffee Filter Blues" }, stream: "saved_tracks" }));
      await post(call("search", { q: "secret-person-words" }));
      await post(call("delete_everything", { q: "secret-person-words" }));
    },
    { log: (line) => lines.push(line) }
  );
  assert.equal(lines.length, 3);
  assert.deepEqual(
    lines.map((l) => [l.status, l.method, l.tool, l.errorClass]),
    [
      [200, "tools/call", "query_records", undefined],
      [200, "tools/call", "search", undefined],
      [403, undefined, undefined, "not_allowed"],
    ]
  );
  for (const line of lines) {
    assert.ok(Number.isInteger(line.durationMs) && line.durationMs >= 0);
    assert.ok(Object.keys(line).every((k) => ["durationMs", "errorClass", "method", "status", "tool"].includes(k)));
  }
  const logged = JSON.stringify(lines);
  assert.doesNotMatch(logged, /Coffee Filter Blues|secret-person-words|saved_tracks|delete_everything|owner_local|Bearer/);
});

test("a signed-out request is logged with its refusal code, and a failure to get the owner token with its own", async () => {
  const lines: RequestLogLine[] = [];
  await withWorld(
    async ({ post }) => {
      await post(rpc("tools/list"));
    },
    { hasOwnerSession: async () => false, log: (line) => lines.push(line) }
  );
  await withWorld(
    async ({ post }) => {
      await post(rpc("tools/list"));
    },
    {
      getOwnerToken: async () => {
        throw new Error("no token");
      },
      log: (line) => lines.push(line),
    }
  );
  assert.deepEqual(
    lines.map((l) => [l.status, l.errorClass]),
    [
      [401, "authentication_error"],
      [503, "unavailable"],
    ]
  );
});
