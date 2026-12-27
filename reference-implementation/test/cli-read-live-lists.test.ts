// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The command line tool accepts the lists as this server really writes them, not only as its own fixtures do. */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runRead } from "../vendor/cli/src/read/commands.ts";
import { getPdppCacheLayout, writePdppSecretFile } from "../vendor/cli/src/cache-layout.ts";
import { CLIENT_TOKEN, makeFixture } from "./helpers/pairwise-rs-read-fixture.ts";

const PROVIDER = "https://provider.test";

test("each list command ends with success on a live server's answer", async (t) => {
  const fx = await makeFixture(t);
  const cacheRoot = await mkdtemp(join(tmpdir(), "pdpp-cli-live-"));
  t.after(() => rm(cacheRoot, { force: true, recursive: true }));
  writePdppSecretFile(
    getPdppCacheLayout(cacheRoot).credentialFile(PROVIDER),
    JSON.stringify({
      authorization_server: PROVIDER,
      client: { client_id: "test-client" },
      created_at: "2026-06-08T00:00:00.000Z",
      credential: { access_token: CLIENT_TOKEN, token_type: "Bearer" },
      provider_url: PROVIDER,
      scope: "pdpp:read",
    })
  );
  const live = ((input: string | URL | Request, init?: RequestInit) =>
    fetch(String(input instanceof Request ? input.url : input).replace(PROVIDER, fx.rsUrl), init)) as typeof fetch;
  const shapes: Record<string, unknown> = {};
  for (const args of [
    ["schema", PROVIDER],
    ["streams", PROVIDER],
    ["search", PROVIDER, "anything"],
  ]) {
    let stdout = "";
    let stderr = "";
    const io = {
      stderr: { write: (chunk: string) => { stderr += chunk; } },
      stdout: { write: (chunk: string) => { stdout += chunk; } },
    };
    const code = await runRead([...args, "--allow-partial", "--cache-root", cacheRoot], io as never, live);
    assert.equal(code, 0, `${args[0]}: ${stderr}`);
    shapes[args[0] as string] = (JSON.parse(stdout) as { object?: unknown }).object;
  }
  assert.equal(shapes.search, "list");
});
