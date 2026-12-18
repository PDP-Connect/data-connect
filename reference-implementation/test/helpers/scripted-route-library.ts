// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// A stand-in for the relay library's managed route (`forward.start`, `plan`, `settle`, `exposure`) with the
// library's own shapes, whose status each test sets. It starts nothing and opens no connection.
import type { ManagedRoute, ManagedRouteRequest, RouteSnapshot, RouteWay } from "@tnunamak/gozar";
import type { ManagedRouteLibrary } from "../../server/reachability/remote-access-route.ts";

/** A status object with every field the library sends, defaulting to a route that is off and exposes nothing. */
export function snapshotOf(patch: Partial<RouteSnapshot> = {}): RouteSnapshot {
  return {
    address: null,
    app: "dataconnect",
    cleanup: { next: null, state: "none" },
    down: null,
    error: null,
    exposure: "none",
    intent: "off",
    operationId: null,
    progress: null,
    protection: "sign-in-required",
    revision: 1,
    status: "off",
    step: null,
    version: 1,
    way: null,
    ...patch,
  };
}

/** The status of a route that is on at `url`, proven from the internet for the next hour. */
export function onAt(url: string, patch: Partial<RouteSnapshot> = {}): RouteSnapshot {
  const now = Date.now();
  return snapshotOf({
    address: {
      canChange: true,
      check: { streaming: true, vantage: "public" },
      expiresAt: null,
      reach: "internet",
      url,
      validUntil: new Date(now + 3_600_000).toISOString(),
      verifiedAt: new Date(now).toISOString(),
    },
    exposure: "published",
    intent: "on",
    operationId: "op-1",
    status: "on",
    ...patch,
  });
}

export type ScriptedRoute = {
  request: ManagedRouteRequest;
  route: ManagedRoute;
  /** Moves the route to a new status; every snapshot listener hears it. */
  set(patch: Partial<RouteSnapshot>): void;
  answers: unknown[];
  stopped: boolean;
  released: boolean;
};

export function scriptedRouteLibrary(script: {
  /** What settle answers. Default: nothing left, intent off. */
  settle?: () => Promise<RouteSnapshot>;
  /** The ways plan lists for a reach. Default: none. */
  ways?: (reach: string) => RouteWay[];
  /** The status a route starts in. Default: starting, intent on. */
  started?: (request: ManagedRouteRequest) => Partial<RouteSnapshot>;
  /** Whether subscribing immediately replays the current snapshot. */
  replayOnSubscribe?: boolean;
  /** What an answer does to the route. Default: nothing. */
  onAnswer?: (route: ScriptedRoute, answer: Record<string, unknown>) => void | Promise<void>;
} = {}) {
  const calls: [string, unknown][] = [];
  const routes: ScriptedRoute[] = [];
  const start = (request: ManagedRouteRequest): ManagedRoute => {
    calls.push(["start", request]);
    let current = snapshotOf({ intent: "on", status: "starting", ...script.started?.(request) });
    const listeners = new Set<(snapshot: RouteSnapshot) => void>();
    const scripted: ScriptedRoute = {
      answers: [],
      released: false,
      request,
      route: {
        answer: async (answer) => {
          calls.push(["answer", answer]);
          scripted.answers.push(answer);
          await script.onAnswer?.(scripted, answer as Record<string, unknown>);
          return structuredClone(current);
        },
        on: ((type: string, listener: (snapshot: RouteSnapshot) => void) => {
          if (type !== "snapshot") return () => {};
          listeners.add(listener);
          if (script.replayOnSubscribe !== false) listener(structuredClone(current));
          return () => listeners.delete(listener);
        }) as ManagedRoute["on"],
        release: async () => {
          calls.push(["release", null]);
          scripted.released = true;
          return structuredClone(current);
        },
        snapshot: () => structuredClone(current),
        stop: async () => {
          calls.push(["stop", null]);
          scripted.stopped = true;
          scripted.set({ address: null, cleanup: { next: null, state: "confirmed" }, exposure: "none", intent: "off", status: "off", step: null });
          return structuredClone(current);
        },
      },
      set(patch) {
        current = { ...current, ...patch, revision: current.revision + 1 };
        for (const listener of listeners) listener(structuredClone(current));
      },
      stopped: false,
    };
    routes.push(scripted);
    return scripted.route;
  };
  const plan = Object.assign(
    async (request: { needs?: { reach?: string } }) => {
      calls.push(["plan", request]);
      return script.ways?.(request.needs?.reach ?? "internet") ?? [];
    },
    { diagnostics: async () => [] }
  );
  const library = {
    exposure: async () => "none" as const,
    forward: { start },
    plan,
    settle: async (request: { intent?: string }) => {
      calls.push(["settle", request]);
      // As the library does: `intent: 'off'` turns off what an earlier run left on, without starting it.
      if (request?.intent === "off") return snapshotOf();
      return script.settle ? script.settle() : snapshotOf();
    },
  } as unknown as ManagedRouteLibrary;
  return { calls, library, routes, last: () => routes.at(-1) ?? null };
}

/** One way as `plan` lists it. */
export function wayOf(id: string, patch: Partial<RouteWay> = {}): RouteWay {
  return {
    addressMayChange: true,
    asks: ["approve"],
    disclosures: null,
    facts: [],
    id,
    kind: "session",
    lifetime: "session",
    reach: "internet",
    steps: 1,
    words: { name: id, address: null, cost: null, needs: null, readers: null, confirm: null, support: id },
    ...patch,
  };
}
