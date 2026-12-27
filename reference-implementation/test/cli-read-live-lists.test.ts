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
  const fx = await makeFixture(t, { searchableNames: true });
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
  const run = async (args: string[], fetchImpl = live) => {
    let stdout = "";
    let stderr = "";
    const io = {
      stderr: { write: (chunk: string) => { stderr += chunk; } },
      stdout: { write: (chunk: string) => { stdout += chunk; } },
    };
    const code = await runRead([...args, "--cache-root", cacheRoot], io as never, fetchImpl);
    return { code, stderr, stdout };
  };
  for (const args of [
    ["schema", PROVIDER],
    ["streams", PROVIDER],
    ["search", PROVIDER, "anything"],
  ]) {
    const { code, stderr, stdout } = await run([...args, "--allow-partial"]);
    assert.equal(code, 0, `${args[0]}: ${stderr}`);
    shapes[args[0] as string] = (JSON.parse(stdout) as { object?: unknown }).object;
  }
  assert.equal(shapes.search, "list");

  // A hybrid search that the limit cuts says has_more and names no next page.
  const hybrid = ["search", PROVIDER, "application", "--mode", "hybrid", "--limit", "1"];
  const cut = await run([...hybrid, "--allow-partial"]);
  assert.equal(cut.code, 0, cut.stderr);
  const answer = JSON.parse(cut.stdout) as { data: unknown[]; has_more: boolean; next_cursor?: unknown };
  assert.deepEqual([answer.data.length, answer.has_more, answer.next_cursor], [1, true, undefined]);
  assert.equal((await run(hybrid)).code, 7, "without --allow-partial the cut result is no success");

  for (const body of [null, {}]) {
    const broken = await run(["streams", PROVIDER, "--allow-partial"], (async () => Response.json(body)) as typeof fetch);
    assert.deepEqual([broken.code, broken.stdout], [7, ""], "an answer without a list is no success");
  }
});
