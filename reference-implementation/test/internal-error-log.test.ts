// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A request that fails inside the server answers 500 with a request id and says nothing of the inside. The operator's log must hold the cause under that
 * same id, and must not hold the error's message, which can quote a stored value.
 */

import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";
import pino from "pino";
import { issueOwnerToken } from "../server/auth.ts";
import { startServer } from "../server/index.ts";
import { postgresQuery } from "../server/postgres-storage.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;

if (POSTGRES_URL) {
  test("a request that fails inside the server is logged under the request id its caller got", async () => {
    const previousDatabaseUrl = process.env.PDPP_DATABASE_URL;
    process.env.PDPP_DATABASE_URL = POSTGRES_URL;
    const lines: string[] = [];
    const logger = pino(
      { level: "info" },
      new Writable({
        write(chunk, _encoding, done) {
          lines.push(...String(chunk).split("\n").filter(Boolean));
          done();
        },
      })
    );
    const server = await startServer({ asPort: 0, logger, reconcilePolyfillManifests: false, rsPort: 0 });
    try {
      const authorization = `Bearer ${await issueOwnerToken("internal-error-owner")}`;
      const read = () => fetch(`http://localhost:${server.rsPort}/v1/streams`, { headers: { authorization } });
      assert.equal((await read()).status, 200, "the read works before the store breaks");
      await postgresQuery("ALTER TABLE connectors RENAME TO connectors_away");
      let failed: Response;
      try {
        failed = await read();
      } finally {
        await postgresQuery("ALTER TABLE connectors_away RENAME TO connectors");
      }
      assert.equal(failed.status, 500);
      const { error } = (await failed.json()) as { error: { code: string; message: string; request_id: string } };
      assert.equal(error.code, "api_error", "the caller gets Core's code, not the database's");
      assert.ok(!error.message.includes("connectors"), "the caller does not learn a table name");
      assert.equal(failed.headers.get("Request-Id"), error.request_id);
      const logged = lines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => line.request_id === error.request_id);
      assert.equal(logged.length, 1, "one line names the request");
      assert.equal(logged[0]?.msg, "request failed");
      assert.equal(logged[0]?.errorCode, "42P01", "the line says a table is missing");
      assert.ok(Array.isArray(logged[0]?.thrownAt) && logged[0].thrownAt.length > 0, "the line says where");
      assert.ok(!JSON.stringify(logged[0]).includes("does not exist"), "the error's message is not logged");
    } finally {
      await closeTestServer(server);
      if (previousDatabaseUrl === undefined) {
        delete process.env.PDPP_DATABASE_URL;
      } else {
        process.env.PDPP_DATABASE_URL = previousDatabaseUrl;
      }
    }
  });
} else {
  test("internal errors in the log", { skip: "PDPP_TEST_POSTGRES_URL unset" }, () => undefined);
}
