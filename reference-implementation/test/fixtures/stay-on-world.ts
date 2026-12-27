// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// A real relay-library world for "staying on": the library's own catalog, consent, `forward` engine
// and a real detached session controller, with a synthetic provider whose transport and network
// effects are answered in this process (the library's testing fixtures). Nothing leaves the machine.
import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ForwardRoute, OriginAcknowledgmentReply, OriginAcknowledgmentRequest } from "@tnunamak/gozar";
import { createRouteApi, fakeReadContext, fakeRegistry } from "@tnunamak/gozar/testing";
import type { ManagedRouteLibrary } from "../../server/reachability/remote-access-route.ts";
import { registerEphemeralOrigin, unregisterEphemeralOrigin } from "../../scripts/hermetic/guard.ts";

const packageDir = dirname(createRequire(import.meta.url).resolve("@tnunamak/gozar/package.json"));
const engine = (file: string) => import(pathToFileURL(join(packageDir, "packages", "gozar-node", file)).href);

/** The provider id the fixture registry names; tests read it from the catalog, never by this constant in app code. */
export const FIXTURE_WAY = "stay-on-fixture";

/** Whether a process still runs. One that ended and waits for its parent to read its exit code does not. */
function isRunning(pid: number): boolean {
  try {
    return !/^State:\s+Z/mu.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
}

/**
 * The fake provider with its transport inside the library's detached session controller, where a real
 * provider's tunnel process hangs. By default the transport is answered by the app's process, so killing
 * the app would also take away the only thing that can remove the route; with this one, a killed app
 * leaves what it leaves in production. The address is made up; the library's own challenge is answered
 * through the real listener behind it.
 */
const CONTROLLER_OWNED_PROVIDER = `import plain from "./plain.mjs";
export default {
  ...plain,
  async create(ctx, plan) {
    const receipt = await plain.create(ctx, plan);
    const origin = "https://" + receipt.resourceKey.split(":")[1] + "." + plain.id + ".invalid";
    return { ...receipt, origin, readback: { ...receipt.readback, listener: receipt.origin } };
  },
  verify: (ctx, receipt) => ctx.verifyChallenge(receipt.readback.listener, receipt.readback.target),
};
`;

export async function stayOnWorld(input: {
  home: string;
  registryDir: string;
  facts?: import("@tnunamak/gozar").Fact[];
  /** Setup actions the fake provider reports as missing, so a route needs the owner's step before it opens. */
  setupActions?: NonNullable<Parameters<typeof fakeRegistry>[0]>["setupActions"];
  /** The embedding the service needs for drafts (identity, secret backend, host capabilities). */
  embedding?: Record<string, unknown>;
  acknowledge?: (request: OriginAcknowledgmentRequest) => Promise<OriginAcknowledgmentReply>;
  pollMs?: number;
  /** Who keeps this registry's configuration: two releases of one app share it, so the later one may remove what the earlier left. */
  registryLineage?: { id: string; replaces: string[] };
  /** How the fake provider can run a route. The library lists one way per provider, so a host that runs only one kind asks for that kind. */
  kinds?: ("attached" | "session")[];
  /** Whose process holds the transport: this one, or the library's detached controller. */
  transportIn?: "app" | "controller";
}) {
  const registry = await fakeRegistry({
    id: FIXTURE_WAY,
    kinds: input.kinds ?? ["attached", "session"],
    reach: "internet",
    transport: "https",
    protocols: [],
    dir: input.registryDir,
    ...(input.facts ? { facts: input.facts } : {}),
    ...(input.setupActions ? { setupActions: input.setupActions } : {}),
  });
  const inController = input.transportIn === "controller";
  if (inController) {
    const module = join(registry.root, "providers", FIXTURE_WAY, "index.mjs");
    await rename(module, join(dirname(module), "plain.mjs"));
    await writeFile(module, CONTROLLER_OWNED_PROVIDER);
  }
  const transports = new Map<string, { url: string; target: string }>();
  // The relay's own answer, when set: its connection stays up and the address answers this status.
  const relay = { status: null as number | null };
  let serial = 0;
  const handlers = new Map<string, (input: Record<string, unknown>) => Promise<unknown>>(
    Object.entries({
      '["recipe","probe"]': async () => ({ ok: true }),
      '["process-runtime","open"]': async ({ origin, target }) => {
        const handle = `owned-${process.pid}-${++serial}`;
        transports.set(handle, { url: String(origin), target: String(target) });
        // The target is a loopback port the library's controller binds in its own process, so the test
        // runner's network guard has not seen it bound; this transport is the one place that reaches it.
        registerEphemeralOrigin(`http://${target}`);
        return { handle, origin };
      },
      '["process-runtime","read"]': async ({ handle }) => ({ present: transports.has(String(handle)) }),
      '["process-runtime","close"]': async ({ handle }) => {
        const transport = transports.get(String(handle));
        if (transport) {
          unregisterEphemeralOrigin(`http://${transport.target}`);
        }
        transports.delete(String(handle));
        return { closed: true };
      },
      '["network","fetch"]': async (request) => {
        const url = new URL(String(request.url));
        // The relay answers for the address itself: a carried address whose transport this world never
        // opened (the detached controller kept the earlier world's) still gets the relay's answer, not a
        // fixture error the library retries until its start timeout.
        if (relay.status !== null) {
          return {
            status: relay.status,
            headers: { "content-type": "text/plain" },
            chunks: [{ data: Buffer.from("no tunnel").toString("base64"), delayMs: 0 }],
          };
        }
        const resource = [...transports.values()].find((item) => item.url === url.origin);
        if (!resource) {
          throw new Error("no fixture transport");
        }
        const response = await fetch(`http://${resource.target}${url.pathname}${url.search}`, {
          method: String(request.method),
          headers: request.headers as Record<string, string>,
        });
        const chunks: { data: string; delayMs: number }[] = [];
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          chunks.push({ data: Buffer.from(chunk).toString("base64"), delayMs: 0 });
        }
        return { status: response.status, headers: Object.fromEntries(response.headers), chunks };
      },
    })
  );
  const dispatchEffect = async (request: { kind?: string; operation?: string; input?: unknown }) => {
    const handler = handlers.get(JSON.stringify([request?.kind, request?.operation]));
    if (!handler) {
      throw Object.assign(new Error("No fixture effect"), { code: "unsupported" });
    }
    return structuredClone(await handler(structuredClone(request.input) as Record<string, unknown>));
  };
  // Removing a route whose controller is dead happens in this process, and there the library looks the
  // provider up among its built-in ones. The app only uses those; this fixture has to name its own.
  const adapters = inController
    ? await (await engine("adapter-runtime.mjs")).loadAdapters({ manifest: registry.manifest, root: registry.root })
    : null;
  const api = createRouteApi({
    manifest: registry.manifest,
    root: registry.root,
    readContext: fakeReadContext({ home: input.home }),
    ...({ ...(inController ? { view: { attachedDeps: { adapters } } } : { dispatchEffect }), expose: { startTimeoutMs: 30_000 }, ...(input.embedding ?? {}) } as object),
    ...(input.acknowledge ? { acknowledgeOrigin: input.acknowledge } : {}),
    ...(input.registryLineage ? { registryLineage: input.registryLineage } : {}),
  }) as ReturnType<typeof createRouteApi>;
  const { createForward, readExposure } = await engine("forward.mjs");
  const forward = createForward(api, { home: input.home }) as (request: {
    app: string;
    port: number;
  }) => Promise<ForwardRoute>;
  // The managed route the app calls, bound to this world the way `createGozar` binds it: a fresh engine per
  // call, its state in `home`. `pollMs` is how often the library re-proves an address that is on.
  const managed = () => createForward(api, {
    home: input.home,
    pollMs: input.pollMs ?? 50,
    reconnect: { attempts: 2, baseMs: 5, capMs: 20 },
  });
  const library = {
    exposure: (request: Record<string, unknown>) => readExposure(api, { ...request, home: input.home }),
    forward: { start: (request: unknown) => managed().start(request) },
    plan: Object.assign((request: unknown) => managed().plan(request), {
      diagnostics: (request: unknown) => managed().plan.diagnostics(request),
    }),
    settle: (request: unknown) => managed().settle(request),
  } as unknown as ManagedRouteLibrary;
  const { stopController } = await engine("controller-start.mjs");
  const { disposeTestingRouteHosts } = await engine("attached-route.mjs");
  return {
    api: { ...api, forward },
    library,
    registry,
    relay,
    /** Whether the provider's transport for an address is still up (the process, not the address). */
    transportUp: (origin: string) => [...transports.values()].some((item) => item.url === origin),
    /** Stops any controller the world left, so a test never leaks a process. */
    async dispose(port: number) {
      const { readFile } = await import("node:fs/promises");
      const control = JSON.parse(
        await readFile(join(input.home, `port-${port}`, "control.json"), "utf8").catch(() => "null")
      );
      if (control) {
        await stopController(control).catch(() => undefined);
      }
      // A controller whose host effects ended with an earlier world cannot finish its own removal
      // (the fixture's transport lives in the host process): stop every controller under this home.
      const { readdir } = await import("node:fs/promises");
      for (const pid of await readdir("/proc").catch(() => [] as string[])) {
        if (!/^\d+$/u.test(pid)) {
          continue;
        }
        const command = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
        if (command.includes("--controller\0") && command.includes(`\0${input.home}/`)) {
          try {
            process.kill(Number(pid));
            // It writes in `home` until it is gone, and the test removes that folder next.
            for (let waited = 0; waited < 5000 && isRunning(Number(pid)); waited += 10) {
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          } catch {
            /* already gone */
          }
        }
      }
      // The library's in-process effect hosts keep this process alive until they are disposed.
      await disposeTestingRouteHosts(dispatchEffect).catch(() => undefined);
      for (const transport of transports.values()) {
        unregisterEphemeralOrigin(`http://${transport.target}`);
      }
      transports.clear();
      await registry.cleanup().catch(() => undefined);
    },
  };
}
