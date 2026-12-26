// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// One computer with a stand-in for Tailscale on it, under the relay library's own catalog, setup steps and managed
// route (its testing effects). Nothing leaves the machine and no program is started.
//
// The stand-in answers what the library asks: `tailscale status`, `up` and `serve status`, and the local service's
// status, serve-config (with its ETag) and query-feature. What Tailscale's own pages look like is not in it.
import { randomUUID } from "node:crypto";
import http from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createServiceVerifier, type OriginAcknowledgmentReply, type OriginAcknowledgmentRequest } from "@tnunamak/gozar";
import { createTestingGozar, type TestingEffect } from "@tnunamak/gozar/testing";
import type { ManagedRouteLibrary } from "../../../server/reachability/remote-access-route.ts";

const packageDir = dirname(createRequire(import.meta.url).resolve("@tnunamak/gozar/package.json"));
const HOST = "laptop.example-tailnet.ts.net";
export const LASTING_ADDRESS = `https://${HOST}`;

export type TailscaleState = "missing" | "not started" | "NeedsLogin" | "Starting" | "Running";
type ServeConfig = { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> };

function tailscale(state: TailscaleState, allowed: boolean) {
  let authUrl = "";
  let version = 1;
  const self = {
    state,
    allowed,
    config: {} as ServeConfig,
    signIn() {
      self.state = "Running";
      authUrl = "";
    },
    /** Somebody turns the address off with Tailscale's own command. */
    closeByHand() {
      self.config = {};
      version++;
    },
    status() {
      if (self.state !== "Running") return { BackendState: self.state, AuthURL: authUrl, Health: [], CapMap: null };
      const caps = self.allowed ? { https: null, funnel: null, "https://tailscale.com/cap/funnel-ports?ports=443,8443,10000": null } : {};
      return {
        BackendState: "Running",
        AuthURL: "",
        Health: [],
        Self: { ID: "fixture-node", UserID: 7, DNSName: `${HOST}.`, CapMap: caps },
        User: { 7: { ID: 7, LoginName: "person@example.invalid" } },
        CurrentTailnet: { Name: "person@example.invalid", MagicDNSSuffix: "example-tailnet.ts.net", MagicDNSEnabled: true },
        CertDomains: self.allowed ? [HOST] : null,
      };
    },
    run(args: string[]) {
      if (self.state === "missing") return { exitCode: 127, stderr: "tailscale: command not found", stdout: "" };
      if (self.state === "not started") return { exitCode: 1, stderr: "failed to connect to local tailscaled; it doesn't appear to be running", stdout: "" };
      if (args[0] === "status") return { exitCode: 0, stderr: "", stdout: JSON.stringify(self.status()) };
      if (args[0] === "serve") return { exitCode: 0, stderr: "", stdout: JSON.stringify(self.config) };
      if (args[0] !== "up") throw new Error(`unexpected command: ${args.join(" ")}`);
      authUrl ||= `https://login.tailscale.com/a/${randomUUID()}`;
      return { exitCode: 1, stderr: "timeout waiting for Tailscale service to enter a Running state", stdout: JSON.stringify({ AuthURL: authUrl, BackendState: "NeedsLogin" }) };
    },
    request({ method, path, headers = {}, body = null }: { method: string; path: string; headers?: Record<string, string>; body?: unknown }) {
      const url = new URL(path, "http://local-tailscaled.sock");
      const answer = (value: unknown, extra: Record<string, string> = {}, status = 200) => ({ body: typeof value === "string" ? value : JSON.stringify(value), headers: extra, status });
      if (url.pathname === "/localapi/v0/status") return answer(self.status());
      if (url.pathname === "/localapi/v0/query-feature") {
        return answer(self.allowed ? { Complete: true } : { ShouldWait: true, Text: "Not enabled.", URL: "https://login.tailscale.com/f/funnel?node=fixture-node" });
      }
      if (url.pathname !== "/localapi/v0/serve-config") return answer("not found", {}, 404);
      const etag = `"${version}"`;
      if (method === "GET") return answer(self.config, { etag });
      if (Object.entries(headers).find(([name]) => name.toLowerCase() === "if-match")?.[1] !== etag) return answer("etag mismatch", {}, 412);
      self.config = structuredClone(body) as ServeConfig;
      version++;
      return answer("");
    },
  };
  return self;
}

/** The computer, an app listening on it, and the library between them. `home` is where the library keeps its state. */
export async function tailscaleComputer(input: {
  home: string;
  state: TailscaleState;
  /** The Tailscale network already allows a public address. */
  allowed?: boolean;
  acknowledge?: (request: OriginAcknowledgmentRequest) => Promise<OriginAcknowledgmentReply>;
}) {
  const daemon = tailscale(input.state, input.allowed ?? false);
  const verifier = createServiceVerifier();
  const app = http.createServer((req, res) => {
    if (!verifier(req, res)) res.end("app");
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const port = (app.address() as import("node:net").AddressInfo).port;
  /** A request to the public address arrives only while a serve rule forwards it; one to this computer goes straight through. */
  const through = (request: { url: string; method: string; headers: Record<string, string> }) =>
    new Promise<unknown>((resolve, reject) => {
      const url = new URL(request.url);
      const target = url.protocol === "http:" ? url.origin : daemon.config.Web?.[`${url.hostname}:${url.port || 443}`]?.Handlers?.["/"]?.Proxy;
      if (!target) return resolve({ chunks: [], headers: {}, status: 502 });
      http.request(`${target}${url.pathname}${url.search}`, { headers: request.headers, method: request.method }, (response) => {
        const chunks: { data: string; delayMs: number }[] = [];
        response.on("data", (chunk) => chunks.push({ data: Buffer.from(chunk).toString("base64"), delayMs: 0 }));
        response.on("end", () => resolve({ chunks, headers: response.headers, status: response.statusCode }));
      }).on("error", reject).end();
    });
  const effect = (kind: string, operation: string, handle: (input: never) => unknown): TestingEffect =>
    ({ handle: async (given: unknown) => handle(given as never), kind, operation }) as TestingEffect;
  const harness = await createTestingGozar({
    ...(input.acknowledge ? { acknowledgeOrigin: input.acknowledge } : {}),
    effects: [
      effect("recipe", "probe", ({ recipe }: { recipe: { program?: string; args: string[] } }) =>
        recipe.program === "tailscale" ? daemon.run(recipe.args)
        : /^ssh/u.test(recipe.program ?? "") ? { exitCode: 0, stderr: "", stdout: "OpenSSH_9.6p1" }
        : { exitCode: 1, stderr: "", stdout: "" }),
      effect("spawn", "run", ({ args }: { args: string[] }) => daemon.run(args)),
      effect("local-api", "request", (request: Parameters<typeof daemon.request>[0]) => daemon.request(request)),
      effect("network", "fetch", through),
    ],
    forwardHome: input.home,
    hostCapabilities: {},
    identity: { bootId: randomUUID(), instanceId: "fixture-instance" },
  });
  // Bound as `createGozar` binds it, but the library looks at a step and at an address that is on without its long pauses.
  const { createForward } = await import(pathToFileURL(join(packageDir, "packages", "gozar-node", "forward.mjs")).href);
  const forward = createForward(harness.gozar, { home: input.home, pollMs: 50, reconnect: { attempts: 2, baseMs: 20, capMs: 100 } });
  return {
    daemon,
    library: { exposure: harness.gozar.exposure, forward, plan: forward.plan, settle: forward.settle } as ManagedRouteLibrary,
    target: `127.0.0.1:${port}`,
    async close() {
      await harness.close().catch(() => undefined);
      app.closeAllConnections();
      await new Promise((resolve) => app.close(resolve));
    },
  };
}
