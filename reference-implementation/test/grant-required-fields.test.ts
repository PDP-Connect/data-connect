// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Core Sections 5-7 and "Effective projection": the AS freezes each stream's schema-required set into the issued
 * StreamGrant as `required_fields`, and the RS refuses a damaged stored floor before a record read.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { getDb } from "../server/db.ts";
import { clientBlobUrl } from "./helpers/client-blob-url.ts";
import { introspectionHeaders } from "./helpers/introspection.ts";
import { fetchJson, type JsonObject, narrowGithubRequiredFields, startReadFixture } from "./helpers/read-route-fixture.ts";

// `id`, `name` and `full_name` are the github `repositories` stream's schema-required fields.
const REQUIRED = ["id", "name", "full_name"];
const RECORDS = [
  { id: "repo-1", name: "one", full_name: "o/one", description: "first" },
  { id: "repo-2", name: "two", full_name: "o/two", description: "second" },
];

function dataOf(body: JsonObject): JsonObject[] {
  return ((body.data ?? []) as JsonObject[]).map((record) => record.data as JsonObject);
}

function streamGrant(grant: JsonObject): JsonObject {
  return (grant.streams as JsonObject[]).find((stream) => stream.name === "repositories") as JsonObject;
}

test("an issued grant freezes the stream's schema-required set as required_fields, inside fields", async () => {
  const fx = await startReadFixture({ grantedFields: ["description"], records: RECORDS });
  try {
    const stream = streamGrant(fx.grant);
    assert.deepEqual([...(stream.required_fields as string[])].sort(), [...REQUIRED].sort());
    for (const field of stream.required_fields as string[]) {
      assert.ok((stream.fields as string[]).includes(field), `required field ${field} is in fields`);
    }
  } finally {
    await fx.close();
  }
});

test("introspection hands the resource server the same required_fields the client was issued", async () => {
  const fx = await startReadFixture({ grantedFields: ["description"], records: RECORDS });
  try {
    const { body, status } = await fetchJson(`${fx.asUrl}/introspect`, {
      body: JSON.stringify({ token: fx.token }),
      headers: introspectionHeaders(),
      method: "POST",
    });
    assert.equal(status, 200, JSON.stringify(body));
    const detail = (body.authorization_details as JsonObject[])[0] as JsonObject;
    assert.deepEqual(streamGrant(detail).required_fields, streamGrant(fx.grant).required_fields);
  } finally {
    await fx.close();
  }
});

test("a sparse read under a grant with required_fields returns them, on list, detail and changes", async () => {
  const fx = await startReadFixture({ grantedFields: ["description"], records: RECORDS });
  try {
    const list = await fetchJson(`${fx.base}?limit=5&fields=description`, fx.client);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    for (const data of dataOf(list.body)) {
      assert.deepEqual(Object.keys(data).sort(), ["description", "full_name", "id", "name"]);
    }
    const detail = await fetchJson(`${fx.base}/repo-1?fields=description`, fx.client);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.deepEqual(Object.keys(detail.body.data as JsonObject).sort(), ["description", "full_name", "id", "name"]);
    const changes = await fetchJson(`${fx.base}?changes_since=beginning&limit=5&fields=description`, fx.client);
    assert.equal(changes.status, 200, JSON.stringify(changes.body));
    for (const data of dataOf(changes.body)) {
      assert.ok("id" in data && "name" in data && "full_name" in data, JSON.stringify(data));
    }
  } finally {
    await fx.close();
  }
});

test("changing the declaration after issuance does not change what a grant's reads carry", async () => {
  const fx = await startReadFixture({ grantedFields: ["description"], records: RECORDS });
  try {
    const before = [...(streamGrant(fx.grant).required_fields as string[])].sort();
    await narrowGithubRequiredFields(fx.asUrl);
    // The declaration really changed: an owner read, which uses the current declaration, now adds only `id`.
    const owner = await fetchJson(`${fx.base}?limit=5&fields=description&${fx.ownerScope}`, fx.owner);
    assert.equal(owner.status, 200, JSON.stringify(owner.body));
    for (const data of dataOf(owner.body)) {
      assert.deepEqual(Object.keys(data).sort(), ["description", "id"]);
    }
    const list = await fetchJson(`${fx.base}?limit=5&fields=description`, fx.client);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    for (const data of dataOf(list.body)) {
      assert.deepEqual(Object.keys(data).sort(), [...before, "description"].sort());
    }
  } finally {
    await fx.close();
  }
});

type TestRoute = "list" | "detail" | "blob";

const malformedFloors: Array<{
  route: TestRoute;
  title: string;
  alter(streams: JsonObject[]): void;
}> = [
  {
    route: "list",
    title: "missing floor on one of two streams",
    alter(streams) {
      const second = { ...streams[0], name: "fixture_second" } as JsonObject;
      delete second.required_fields;
      streams.push(second);
    },
  },
  {
    route: "detail",
    title: "non-array floor",
    alter(streams) { streams[0]!.required_fields = "id"; },
  },
  {
    route: "blob",
    title: "duplicate floor field",
    alter(streams) { streams[0]!.required_fields = ["id", "id"]; },
  },
  {
    route: "list",
    title: "floor field outside the granted fields",
    alter(streams) { streams[0]!.required_fields = ["fixture_ungranted"]; },
  },
];

for (const { route, title, alter } of malformedFloors) {
  test(`a synthetic grant with ${title} is refused on the ${route} route`, async () => {
    const fx = await startReadFixture({ grantedFields: ["description"], records: RECORDS });
    try {
      let url = `${fx.base}?limit=5`;
      if (route === "detail") url = `${fx.base}/repo-1`;
      if (route === "blob") {
        url = await clientBlobUrl(fx.rsUrl, fx.token, `blob_sha256_${"0".repeat(64)}`);
      }
      await updateSyntheticGrant(fx.grantId, (grant) => alter(grant.streams as JsonObject[]));
      const response = await fetch(url, fx.client);
      const body = await response.json() as JsonObject;
      assert.equal(response.status, 403);
      assert.equal(response.headers.get("WWW-Authenticate"), null);
      assert.equal(body.data, undefined);
      const error = body.error as JsonObject;
      assert.equal(error.code, "grant_invalid");
      assert.equal(error.type, "permission_error");
      assert.equal(error.message, "Grant is malformed or no longer valid");
      assert.equal(error.param, undefined);
    } finally {
      await fx.close();
    }
  });
}

test("a v0.1.0 grant with no stream floors still requires fresh consent", async () => {
  const fx = await startReadFixture({ grantedFields: ["description"], records: RECORDS });
  try {
    await updateSyntheticGrant(fx.grantId, (grant) => {
      grant.version = "0.1.0";
      for (const stream of grant.streams as JsonObject[]) delete stream.required_fields;
    });
    const list = await fetchJson(`${fx.base}?limit=5`, fx.client);
    assert.equal(list.status, 401);
    assert.equal((list.body.error as JsonObject).code, "authorization_state.unsupported_legacy_shape");
    assert.equal(list.body.data, undefined);
  } finally {
    await fx.close();
  }
});

async function updateSyntheticGrant(grantId: string, alter: (grant: JsonObject) => void): Promise<void> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery(
      "SELECT grant_json::text AS grant_json FROM grants WHERE grant_id = $1",
      [grantId]
    );
    const saved = result.rows[0]?.grant_json;
    assert.equal(typeof saved, "string");
    const grant = JSON.parse(String(saved)) as JsonObject;
    alter(grant);
    await postgresQuery("UPDATE grants SET grant_digest = NULL, grant_json = $1::jsonb WHERE grant_id = $2", [JSON.stringify(grant), grantId]);
    return;
  }
  const row = getDb().prepare("SELECT grant_json FROM grants WHERE grant_id = ?").get(grantId) as { grant_json: string };
  const grant = JSON.parse(row.grant_json) as JsonObject;
  alter(grant);
  getDb().prepare("UPDATE grants SET grant_digest = NULL, grant_json = ? WHERE grant_id = ?").run(JSON.stringify(grant), grantId);
}

test("persisted grant version, HTTP contract version and declaration revision are distinct", async () => {
  const fx = await startReadFixture({ grantedFields: ["description"], records: RECORDS });
  try {
    const url = `${fx.base}?limit=5`;
    const good = await fetchJson(url, fx.client);
    assert.equal(good.status, 200);
    assert.ok((good.body.data as unknown[]).length > 0);
    assert.match(String(fx.grant.version), /^0\./u);

    const headers = new Headers(fx.client.headers);
    headers.set("PDPP-Version", "9.0");
    const wrongHttp = await fetch(url, { ...fx.client, headers });
    assert.equal(wrongHttp.status, 400);
    const httpError = ((await wrongHttp.json()) as JsonObject).error as JsonObject;
    assert.equal(httpError.code, "unsupported_version");
    assert.match(String(httpError.message), /PDPP-Version/u);

    await narrowGithubRequiredFields(fx.asUrl);
    assert.equal((await fetchJson(url, fx.client)).status, 200);

    const inspect = async () => fetchJson(`${fx.asUrl}/introspect`, {
      body: JSON.stringify({ token: fx.token }), headers: introspectionHeaders(), method: "POST",
    });
    for (const [version, status, code] of [
      ["9.1.0", 400, "unsupported_version"],
      ["9.invalid", 401, "authorization_state.unsupported_legacy_shape"],
      [undefined, 401, "authorization_state.unsupported_legacy_shape"],
    ] as const) {
      await updateSyntheticGrant(fx.grantId, (grant) => {
        if (version === undefined) delete grant.version;
        else grant.version = version;
      });
      const response = await fetch(url, fx.client);
      const body = (await response.json()) as JsonObject;
      assert.equal(response.status, status);
      assert.equal(response.headers.has("WWW-Authenticate"), status === 401);
      assert.equal(body.data, undefined);
      const error = body.error as JsonObject;
      assert.equal(error.code, code);
      if (status === 400) assert.equal(error.message, "The grant version is not supported by this server");
      const remote = await inspect();
      assert.equal(remote.status, 200);
      assert.equal(remote.body.active, false);
      assert.equal(remote.body.inactive_reason, status === 400 ? "unsupported_grant_version" : code);
      assert.equal(remote.body.authorization_details, undefined);
    }
    await updateSyntheticGrant(fx.grantId, (grant) => { grant.version = fx.grant.version; });
    const restored = await fetchJson(url, fx.client);
    assert.equal(restored.status, 200, "the same token remains usable when the grant version is supported again");
  } finally {
    await fx.close();
  }
});
