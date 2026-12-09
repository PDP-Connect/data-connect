// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";

/**
 * A member connecting an assistant used to meet "Check the server address", a job only an admin can do:
 * the page read the address from the admin-only deployment report, which refuses a member. The address
 * now comes from the answer every signed-in person gets.
 */
let answer: () => Promise<{ mcp_resource: string | null; you_run_this_server?: boolean; same_wifi_paused?: "no_network" | "public_address" }> = async () => ({ mcp_resource: null });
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
  answer = async () => ({ mcp_resource: "https://data.example/mcp", you_run_this_server: true });
  asked.length = 0;
  assert.deepEqual(await loadServerAddress(), { kind: "public", address: "https://data.example", mcpUrl: "https://data.example/mcp" });
  assert.deepEqual(asked, ["server address"], "it never asks for the admin-only report");
});

test("an address that works only on this computer is said to be so", async () => {
  const { loadServerAddress } = await loader;
  answer = async () => ({ mcp_resource: "http://127.0.0.1:18700/mcp", you_run_this_server: true });
  assert.deepEqual(await loadServerAddress(), { kind: "this-computer", address: "http://127.0.0.1:18700", mcpUrl: "http://127.0.0.1:18700/mcp" });
});

test("the member-safe address read carries only the attributable Same Wi-Fi pause to Connect", async () => {
  const { loadServerAddress } = await loader;
  asked.length = 0;
  answer = async () => ({ mcp_resource: "http://127.0.0.1:18700/mcp", same_wifi_paused: "public_address", you_run_this_server: false });
  assert.deepEqual(await loadServerAddress(), { kind: "unknown", sameWifiPaused: "public_address", member: true });
  assert.deepEqual(asked, ["server address"], "never read the admin-only report");
  answer = async () => ({ mcp_resource: "http://127.0.0.1:18700/mcp", same_wifi_paused: "no_network" });
  assert.deepEqual(await loadServerAddress(), { kind: "unknown", unread: true });
});

test("a server with no address is unknown, and its admin is confirmed", async () => {
  const { loadServerAddress } = await loader;
  answer = async () => ({ mcp_resource: null, you_run_this_server: true });
  assert.deepEqual(await loadServerAddress(), { kind: "unknown" });
});

test("a read that failed, or an answer that does not say who is asking, is unread, never taken for an admin", async () => {
  const { loadServerAddress } = await loader;
  answer = () => Promise.reject(new Error("server unreachable"));
  assert.deepEqual(await loadServerAddress(), { kind: "unknown", unread: true }, "the read failed");
  answer = async () => ({ mcp_resource: null });
  assert.deepEqual(await loadServerAddress(), { kind: "unknown", unread: true }, "the answer does not say");
  answer = async () => ({ mcp_resource: "https://data.example/mcp" });
  assert.deepEqual(
    await loadServerAddress(),
    { kind: "public", address: "https://data.example", mcpUrl: "https://data.example/mcp", unread: true },
    "a usable address is kept; only the role is unknown",
  );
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
