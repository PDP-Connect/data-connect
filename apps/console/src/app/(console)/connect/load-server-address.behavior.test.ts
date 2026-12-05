// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";

/**
 * A member connecting an assistant used to meet "Check the server address", a job only an admin can do:
 * the page read the address from the admin-only deployment report, which refuses a member. The address
 * now comes from the answer every signed-in person gets.
 */
let answer: () => Promise<{ mcp_resource: string | null; you_run_this_server?: boolean }> = async () => ({ mcp_resource: null });
const asked: string[] = [];
mock.module("server-only", { namedExports: {} });
mock.module("../lib/control-flow.ts", { namedExports: { rethrowControlFlow: () => {} } });
mock.module("../lib/ref-client.ts", {
  namedExports: {
    // The admin-only report: a member is refused.
    getDeploymentDiagnostics: () => {
      asked.push("deployment report");
      return Promise.reject(new Error("403: Only an admin can open server pages."));
    },
    getServerAddress: () => {
      asked.push("server address");
      return answer();
    },
  },
});
const loader = import("./load-server-address.ts");

test("a member is given the server's address, not told to check it", async () => {
  const { loadServerAddress } = await loader;
  answer = async () => ({ mcp_resource: "https://data.example/mcp" });
  asked.length = 0;
  assert.deepEqual(await loadServerAddress(), { kind: "public", address: "https://data.example", mcpUrl: "https://data.example/mcp" });
  assert.deepEqual(asked, ["server address"], "it never asks for the admin-only report");
});

test("an address that works only on this computer is said to be so", async () => {
  const { loadServerAddress } = await loader;
  answer = async () => ({ mcp_resource: "http://127.0.0.1:18700/mcp" });
  assert.deepEqual(await loadServerAddress(), { kind: "this-computer", address: "http://127.0.0.1:18700", mcpUrl: "http://127.0.0.1:18700/mcp" });
});

test("a server with no address, or an answer that cannot be read, is unknown", async () => {
  const { loadServerAddress } = await loader;
  answer = async () => ({ mcp_resource: null });
  assert.deepEqual(await loadServerAddress(), { kind: "unknown" });
  answer = () => Promise.reject(new Error("server unreachable"));
  assert.deepEqual(await loadServerAddress(), { kind: "unknown" });
});

test("a member is marked as one, so the page can ask her to ask the admin instead of setting the address up", async () => {
  const { loadServerAddress } = await loader;
  answer = async () => ({ mcp_resource: "https://data.example/mcp", you_run_this_server: false });
  assert.deepEqual(await loadServerAddress(), { kind: "public", address: "https://data.example", mcpUrl: "https://data.example/mcp", member: true });
  answer = async () => ({ mcp_resource: null, you_run_this_server: false });
  assert.deepEqual(await loadServerAddress(), { kind: "unknown", member: true });
  answer = async () => ({ mcp_resource: "https://data.example/mcp", you_run_this_server: true });
  assert.deepEqual(await loadServerAddress(), { kind: "public", address: "https://data.example", mcpUrl: "https://data.example/mcp" }, "an admin is not marked");
});
