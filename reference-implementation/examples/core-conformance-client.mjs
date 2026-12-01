// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const suiteRoot = process.env.PDPP_CORE_CHECKOUT;
if (!suiteRoot) {
  throw new Error("Set PDPP_CORE_CHECKOUT to the PDPP suite checkout.");
}

const targetRoot = resolve(process.env.PDPP_DATACONNECT_CHECKOUT ?? fileURLToPath(new URL("../../", import.meta.url)));
const packageDirectory = join(targetRoot, "reference-implementation/vendor/mcp-server");
const { bin } = JSON.parse(readFileSync(join(packageDirectory, "package.json"), "utf8"));
const executable = join(packageDirectory, bin["pdpp-mcp-server"]);
const targetVersion = execFileSync("git", ["rev-parse", "HEAD"], { cwd: targetRoot, encoding: "utf8" }).trim();

const require = createRequire(join(targetRoot, "package.json"));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const harnessModule = (name) =>
  pathToFileURL(resolve(suiteRoot, "packages/conformance-suite/src/harness", name)).href;
const { startClientFixture } = await import(harnessModule("client-adapter.ts"));
const { PreconditionFailed } = await import(harnessModule("adapter.ts"));

const ACCESS_TOKEN = "client-fixture-access-token";

async function startReader(fixture) {
  const cacheRoot = await mkdtemp(join(tmpdir(), "pdpp-client-conformance-"));
  const client = new Client({ name: "pdpp-core-conformance", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [executable, "--provider-url", fixture.url, "--cache-root", cacheRoot],
    env: { PDPP_OWNER_TOKEN: "", PDPP_OWNER_SESSION_COOKIE: "" },
    stderr: "ignore",
  });
  const close = async () => {
    try {
      await transport.close();
    } finally {
      await rm(cacheRoot, { recursive: true, force: true });
    }
  };
  try {
    const host = new URL(fixture.url).host.replace(/[^a-zA-Z0-9.-]/gu, "_");
    await mkdir(join(cacheRoot, "clients"), { mode: 0o700 });
    await writeFile(
      join(cacheRoot, "clients", `${host}.json`),
      JSON.stringify({ credential: { access_token: ACCESS_TOKEN } }),
      { mode: 0o600 }
    );
    await client.connect(transport);
  } catch (error) {
    await close();
    throw error;
  }
  return {
    read: (stream, params = {}) => client.callTool({ name: "query_records", arguments: { stream, ...params } }),
    close,
  };
}

export default function createTarget() {
  let fixture;
  let reader;
  const unavailable = async () => {
    throw new PreconditionFailed("The scoped MCP tool leaves authorization and sync orchestration to its caller.");
  };
  return {
    targetId: "dataconnect-pdpp-mcp-server",
    targetVersion,
    roles: ["client"],
    capabilities: {
      blobs: false,
      incrementalSync: false,
      ownerTokens: false,
      refreshTokens: false,
      selfExport: false,
      separatedDeployment: false,
      singleUseGrants: false,
      views: false,
    },
    get baseUrl() {
      return fixture.url;
    },
    get clientUnderTest() {
      return {
        fixture,
        authorize: unavailable,
        syncOnce: unavailable,
        syncAgain: unavailable,
        readPage: async (stream, cursor) => {
          const result = await reader.read(stream, cursor === undefined ? {} : { cursor });
          const observed = result.structuredContent;
          return {
            ok: result.isError !== true,
            // The fixture's only successful list status is 200. Errors carry the actual status.
            status: observed?.http_status ?? (result.isError === true ? 0 : 200),
            errorCode: observed?.error?.code,
            errorType: observed?.error?.type,
          };
        },
      };
    },
    issueGrant: async () => null,
    ownerToken: async () => null,
    revokeGrant: unavailable,
    async setup() {
      fixture = await startClientFixture();
      reader = await startReader(fixture);
      return { streams: [] };
    },
    async teardown() {
      try {
        await reader?.close();
      } finally {
        await fixture?.close();
      }
    },
  };
}

/** Observe records released by the tool when the RS responds with different version fields. */
export async function observeReadVersion() {
  const fixture = await startClientFixture();
  let reader;
  try {
    reader = await startReader(fixture);
    const record = { id: "version-fixture", instance_id: "synthetic-instance", data: { title: "Notebook" } };
    const observations = [];
    for (const version of ["0.1", null, "0.1.0", ["0.1", "0.1"]]) {
      fixture.configure({ kind: "page", version, records: [record] });
      // biome-ignore lint/performance/noAwaitInLoops: one fixture serves each response in sequence.
      const result = await reader.read("fixture_stream");
      const request = fixture.requestLog().at(-1);
      observations.push({
        providedVersion: version,
        requestedVersion: request?.headers["pdpp-version"] ?? null,
        accepted: result.isError !== true,
        handedOutRecord: result.structuredContent?.data?.data?.some((row) => row.id === record.id) ?? false,
      });
    }
    return observations;
  } finally {
    try {
      await reader?.close();
    } finally {
      await fixture.close();
    }
  }
}
