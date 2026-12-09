// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The On card, the automatic proof re-check, route loss, Turn on again, the
// facts list in Details and Try again.
import { copySupport } from "./support-copy.fixture.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { mock, type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import ts from "typescript";
import { formatLocalTime } from "./plain-text.ts";
import type { requestReachability } from "./reachability-client.ts";
import { publicError } from "./reachability-errors.ts";
import { projectCatalogFixture, projectRouteFixture, libraryWayFacts } from "./real-gozar-shapes.fixture.ts";

mock.module(new URL("./owner-password-first-setup-actions.ts", import.meta.url).href, {
  namedExports: { canOpenOwnerPasswordWindowAction: async () => true, requestOwnerPasswordWindowAction: async () => ({ ok: true }) },
});
mock.module(new URL("./reachability-client.ts", import.meta.url).href, {
  namedExports: {
    requestReachability: async () => {
      throw new Error("Use the test transport");
    },
  },
});

type Result = Awaited<ReturnType<typeof requestReachability>>;
type Call = { url: string; body?: Record<string, unknown> };
const ok = (data: unknown): Result => ({ ok: true, data });
const fail = (code: string): Result => ({ ok: false, ...publicError(code, "server words") });

const T0 = Date.parse("2026-11-18T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const fact = (id: string, value: string | null, known = true) => ({
  id,
  group: "cost",
  label: id,
  known,
  ...(known ? { value } : { value: null, reason: "needs-provider-call" }),
  source: "provider",
  asOf: null,
});

type RouteOver = { providerId?: string | null; approvedConsentFactsDigest?: string | null; id?: string; origin?: string; observedAt?: number; validUntil?: number | null; expiresAt?: number | null; facts?: unknown[]; state?: string };
function routeAt(over: RouteOver = {}) {
  const observedAt = over.observedAt ?? T0;
  const validUntil = over.validUntil === undefined ? observedAt + 30_000 : over.validUntil;
  const expiresAt = over.expiresAt === undefined ? T0 + 3_600_000 : over.expiresAt;
  return {
    providerId: over.providerId ?? null,
    // What the host's start record says the owner approved; "digest-1" is what review() shows by default.
    approvedConsentFactsDigest: over.approvedConsentFactsDigest === undefined ? "digest-1" : over.approvedConsentFactsDigest,
    handle: { id: over.id ?? "route-1", generation: 1, kind: "session" },
    origin: over.origin ?? "https://one.example.invalid",
    binding: { authority: "host", remedy: null, target: { known: false, reason: "x" } },
    cleanup: { state: "none", nextAction: null },
    expiresAt: expiresAt === null ? { known: false, reason: "not-observed" } : { known: true, value: iso(expiresAt) },
    facts: over.facts ?? [],
    hostConfiguration: { target: { known: true, value: "127.0.0.1:37807" } },
    published: "https://one.example.invalid",
    routeState: "verified",
    state: over.state ?? "usable",
    verification: {
      status: "verified",
      vantage: "public",
      observedAt: iso(observedAt),
      validUntil: validUntil === null ? { known: false, reason: "x" } : { known: true, value: iso(validUntil) },
    },
  };
}
const lifecycle = (phase: string, over: Record<string, unknown> = {}) => ({
  handle: { id: "route-1", generation: 1, kind: "session" },
  phase,
  confinement: { known: false },
  cleanup: "none",
  stopRequested: false,
  reason: null,
  ...over,
});
const onState = (route: unknown = routeAt(), phase = "verified") => ok({ routes: [route], reasons: {}, starting: false, services: [], lifecycle: lifecycle(phase), operations: [] });
const offState = ok({ routes: [], reasons: {}, starting: false, services: [] });

const provider = {
  providerId: "localhost-run",
  ...libraryWayFacts("localhost-run"),
  label: "Tunnel service",
  reach: "internet",
  transport: "https",
  availability: { session: { state: "available", reason: "" } },
  configuration: { revision: "r1", actions: [], inputRequirements: [], values: {}, credentials: {} },
  facts: [],
  prerequisites: [],
};
const catalog = { catalogRevision: "c1", observedAt: "x", schemaVersion: 1, providers: [provider] };
const draft = { draftId: "d-1", configuration: { revision: "r2", actions: [], inputRequirements: [], values: {}, credentials: {} } };
const review = (id: string, digest = "digest-1") => ({
  id,
  kind: "route",
  candidate: {
    providerId: "localhost-run",
    display: { label: "Tunnel service", description: "", needs: "" },
    consentFactsDigest: digest,
    expiresAt: "2999-01-01T00:00:00.000Z",
    eligible: true,
    facts: [fact("Cost", "free")],
    consent: {
      consentFactsDigest: digest,
      scope: { kind: "route", query: { target: "127.0.0.1:37807", expectedOrigin: null, usage: { kind: "session", lifetimeMs: 3_600_000 } } },
      facts: [fact("Cost", "free")],
      disclosures: { traffic: { providerCanReadPayload: true }, cost: { kind: "free", summary: "Free" }, address: { stability: "ephemeral" } },
    },
  },
});

type Handler = (call: Call) => Result | Promise<Result>;
type Entry = Result | ((call: Call) => Result | Promise<Result>);
function host(table: Record<string, Entry> = {}): Handler {
  const all: Record<string, Entry> = {
    "/catalog": ok(catalog),
    "/state": offState,
    "/host-settings": ok({ known: false, reason: "unavailable" }),
    "/host-capabilities": ok({ "host.platform": { known: true, value: "linux" } }),
    "/drafts": ok(draft),
    "/drafts/d-1/commit": ok(draft.configuration),
    "/drafts/d-1/review": ok(review("rev-1")),
    ...table,
  };
  return (call) => {
    const hit = all[call.url.split("?")[0]!];
    if (!hit) return fail("route_not_found");
    return typeof hit === "function" ? hit(call) : hit;
  };
}

async function withScreen<T>(
  handler: Handler,
  run: (screen: {
    container: Element;
    calls: Call[];
    press: (label: RegExp) => Promise<void>;
    tick: (ms: number) => Promise<void>;
    text: () => string;
    allText: () => string;
    /** Labels of the confirmation buttons the helper pressed, in order. */
    confirmed: string[];
  }) => Promise<T>,
  t?: TestContext
): Promise<T> {
  try {
    t?.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: T0 });
  } catch {
    // A test that opens a second screen keeps the clock it already has.
  }
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement });
  const { RemoteAccessSetting } = await import("./remote-access-setting.tsx");
  const container = dom.window.document.querySelector("#root")!;
  const root = createRoot(container);
  const calls: Call[] = [];
  const request = (async (url: string, body?: Record<string, unknown>) => {
    const call = { url, ...(body ? { body } : {}) };
    calls.push(call);
    return handler(call);
  }) as typeof requestReachability;
  const settle = () => act(async () => {});
  const confirmed: string[] = [];
  const confirmDialogs = async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await settle();
      const dialog = container.querySelector('[role="alertdialog"]');
      const confirm = [...(dialog?.querySelectorAll("button") ?? [])].find((node) =>
        /^(?:Continue turning on|Turn off|Turn off and on)$/.test(node.textContent ?? "")
      );
      if (!confirm) return;
      confirmed.push(confirm.textContent ?? "");
      await act(async () => confirm.click());
    }
  };
  try {
    await act(async () => root.render(createElement(RemoteAccessSetting, { request, appVersion: "0.0.0-test" })));
    await settle();
    return await run({
      container,
      calls,
      confirmed,
      tick: async (ms) => {
        await act(async () => t?.mock.timers.tick(ms));
        await settle();
        await confirmDialogs();
      },
      text: () => {
        const clone = container.cloneNode(true) as Element;
        for (const node of clone.querySelectorAll("[data-diagnostics]")) node.remove();
        return clone.textContent ?? "";
      },
      allText: () => container.textContent ?? "",
      press: async (label) => {
        const button = [...container.querySelectorAll("button")].find((node) => label.test(node.textContent ?? ""));
        assert.ok(button, `no button matching ${label}`);
        await act(async () => button.click());
        await settle();
        await confirmDialogs();
      },
    });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const checks = (calls: Call[]) => calls.filter((call) => call.url === "/routes/route-1/check");

// ---------- the card ----------

test("On shows the address, Copy, the check age, the server's end time, the way it runs through, and a link on", async (t) => {
  const route = routeAt({
    expiresAt: T0 + 5 * 60_000 + 3_600_000,
    facts: [
      fact("Cost", "free"),
      { ...fact("payload-readers", "The tunnel relay can read the traffic."), group: "privacy" },
    ],
    providerId: "localhost-run",
  });
  await withScreen(host({ "/state": onState(route) }), async ({ container, text }) => {
    const visible = text();
    assert.ok(container.querySelector('section[aria-label="Remote access"]'), "the card is the page's Remote access section");
    assert.match(visible, /On/);
    // Remote-access brief, decision 2: show separate status and guidance for both outcomes.
    assert.match(visible, /Available · ChatGPT/);
    assert.match(visible, /This address works from the internet; connect ChatGPT below\./);
    assert.match(visible, /Available · Your phone/);
    assert.match(visible, /Open this address on your phone\./);
    const accessRows = [...container.querySelectorAll('[aria-label="Who can open this address"] > div')];
    assert.equal(accessRows[0]?.querySelector("span")?.className, "text-primary");
    // The address sits in a copyable field with its own label.
    assert.match(visible, /Your address/);
    assert.ok(visible.includes("https://one.example.invalid"), visible);
    assert.ok([...container.querySelectorAll("button")].some((node) => node.textContent === "Copy address"));
    assert.match(visible, /Works from the internet · checked just now/);
    assert.ok(visible.includes(`Turns off at ${formatLocalTime(T0 + 5 * 60_000 + 3_600_000, { language: "en-US", zone: 0 })}`), visible);
    assert.ok(visible.includes("Keep this computer awake and online until then."), visible);
    assert.ok([...container.querySelectorAll("button")].some((node) => node.textContent === "Turn off"));
    // Three fact lines under the address: when it ends, the way and cost it runs
    // through, and who can read the traffic.
    const onCard = container.querySelector('section[aria-label="On"]');
    assert.ok(onCard, "the On card is mounted");
    const factLines = [...onCard.querySelectorAll(":scope > div > ul > li")].map((node) => node.textContent ?? "");
    assert.equal(factLines.length, 3, factLines.join("|"));
    // GRAMMAR.md 9: each line's icon is a line icon from the bundled set, not an emoji.
    const icon = (index: number, name: string) => assert.ok(onCard.querySelectorAll(":scope > div > ul > li")[index]?.querySelector(`[data-icon="${name}"]`), `${name} icon on line ${index}`);
    icon(0, "timer");
    assert.match(factLines[0] ?? "", /Turns off at .*\. Keep this computer awake and online until then\./);
    icon(1, "through");
    assert.ok((factLines[1] ?? "").includes("Through Temporary address · Free"), factLines[1] ?? "no way line");
    icon(2, "eye");
    assert.ok((factLines[2] ?? "").includes("The tunnel relay can read the traffic."), factLines[2] ?? "no readers line");
    // The next step names the apps; the link to them sits on its right.
    assert.ok(visible.includes("Next: connect ChatGPT or Claude"), visible);
    const link = [...container.querySelectorAll("a")].find((node) => node.textContent === "Connect apps ›");
    assert.equal(link?.getAttribute("href"), "/connect-an-app");
    // Details is a footer row: what was checked on the left, the toggle on the right.
    const footer = onCard.querySelector("[data-diagnostics]");
    assert.ok(footer, "the On card carries one Details");
    assert.match(footer.textContent ?? "", /Copy details for support/);
    assert.equal(onCard.querySelector("details"), null);
    assert.doesNotMatch(visible, /connected to|is connected|QR/i);
    assert.doesNotMatch(visible, /\b1 hour\b|15 minutes/);
  }, t);
});

test("private and same-Wi-Fi routes state which outcome can use the address", async (t) => {
  for (const [reach, phoneStatus, phoneSentence] of [
    ["tailnet", "Needs Tailscale · Your phone", "Use Tailscale on your phone with the same account."],
    ["lan", "Same Wi-Fi · Your phone", "Your phone and this computer need the same Wi-Fi."],
  ] as const) {
    const privateCatalog = ok({ ...catalog, providers: [{ ...provider, reach }] });
    const route = routeAt({ providerId: "localhost-run" });
    await withScreen(host({ "/catalog": privateCatalog, "/state": onState(route) }), async ({ text }) => {
      const visible = text();
      assert.match(visible, /Not available · ChatGPT/);
      assert.match(visible, /ChatGPT needs an address that works from the internet\./);
      assert.ok(visible.includes(phoneStatus), visible);
      assert.ok(visible.includes(phoneSentence), visible);
    }, t);
  }
});

test("an unlisted route does not claim that the phone or ChatGPT can open it", async (t) => {
  const route = routeAt({ providerId: "unknown-way" });
  await withScreen(host({ "/state": onState(route) }), async ({ text }) => {
    const visible = text();
    assert.match(visible, /Unknown · ChatGPT/);
    assert.match(visible, /We don't know whether ChatGPT can open this address\./);
    assert.match(visible, /Unknown · Your phone/);
    assert.match(visible, /We don't know whether your phone can open this address\./);
  }, t);
});

test("a public address without a public check stays unconfirmed", async (t) => {
  const route = routeAt({ providerId: "localhost-run" });
  route.verification.vantage = "this-device";
  await withScreen(host({ "/state": onState(route) }), async ({ text }) => {
    const visible = text();
    assert.match(visible, /Not confirmed · ChatGPT/);
    assert.match(visible, /Not confirmed · Your phone/);
    assert.doesNotMatch(visible, /Available · ChatGPT|Available · Your phone/);
  }, t);
});

// The tunnel is up and its row reads verified from the internet, but the server does not give apps
// this address (it labels the route anything but Verified, so discovery and Connect still name this
// computer). Neither "Available" nor "Works from the internet" may show: both are written only from
// what the server gives apps (`givenToAppsFromInternet`).
test("a tunnel that is up while apps are still given this computer's address never reads Available or Works from the internet", async (t) => {
  for (const label of ["Unpublished", "Not verified"]) {
    const route = { ...routeAt({ providerId: "localhost-run" }), presentation: { label } };
    await withScreen(host({ "/state": onState(route) }), async ({ text }) => {
      const visible = text();
      assert.doesNotMatch(visible, /Available · ChatGPT|Available · Your phone/, `${label}: ${visible}`);
      assert.doesNotMatch(visible, /Works from the internet/, `${label}: ${visible}`);
    }, t);
  }
});

test("the end time is the server's, not a fixed length: a 7-minute route shows 7 minutes from now", async (t) => {
  const route = routeAt({ expiresAt: T0 + 7 * 60_000 });
  await withScreen(host({ "/state": onState(route) }), async ({ text }) => {
    assert.ok(text().includes(`Turns off at ${formatLocalTime(T0 + 7 * 60_000, { language: "en-US", zone: 0 })}`), text());
  }, t);
});

test("with no end time from the server, a temporary address says so and shows no time", async (t) => {
  await withScreen(host({ "/state": onState(routeAt({ expiresAt: null })) }), async ({ text }) => {
    assert.match(text(), /Temporary address; it may turn off or change/);
    assert.doesNotMatch(text(), /Turns off at/);
  }, t);
});

test("Copy address writes the address to the clipboard", async (t) => {
  const written: string[] = [];
  const dom = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async (value: string) => void written.push(value) } }, configurable: true });
  try {
    await withScreen(host({ "/state": onState() }), async ({ press, text }) => {
      await press(/^Copy address$/);
      assert.deepEqual(written, ["https://one.example.invalid"]);
      assert.match(text(), /Copied/);
    }, t);
  } finally {
    if (dom) Object.defineProperty(globalThis, "navigator", dom);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
});

// ---------- the automatic re-check ----------

test("the proof is re-checked before its window ends; the status stays On and 'checked' refreshes", async (t) => {
  let phase = "verified";
  let route = routeAt();
  let finish: (() => void) | null = null;
  const handler = host({
    "/state": () => onState(route, phase),
    "/routes/route-1/check": () => {
      phase = "checking";
      return new Promise<Result>((resolve) => {
        finish = () => {
          phase = "verified";
          route = routeAt({ observedAt: Date.now(), validUntil: Date.now() + 30_000 });
          resolve(ok(route));
        };
      });
    },
  });
  await withScreen(handler, async ({ calls, tick, text }) => {
    assert.equal(checks(calls).length, 0, "not before it is due");
    await tick(19_000);
    assert.equal(checks(calls).length, 0, "the window is 30 s and a third of it is the margin: due at 20 s");
    await tick(1_500);
    assert.equal(checks(calls).length, 1);
    assert.deepEqual(checks(calls)[0]!.body, { generation: 1 });
    // While the check runs the host reports "checking" and a poll lands: the owner still reads On.
    await tick(3_000);
    assert.match(text(), /On/);
    assert.match(text(), /Next: connect ChatGPT or Claude/);
    assert.doesNotMatch(text(), /Turning on|Needs you|stale/i);
    await act(async () => finish?.());
    assert.match(text(), /On/);
    assert.match(text(), /Works from the internet · checked just now/);
    // The next window is renewed the same way.
    await tick(21_000);
    assert.equal(checks(calls).length, 2);
    await act(async () => finish?.());
    assert.doesNotMatch(text(), /Needs you|stale/i);
  }, t);
});

test("a proof the host already calls stale is re-checked after a bounded delay and never shown as stale", async (t) => {
  let phase = "stale";
  const handler = host({
    "/state": () => onState(routeAt({ observedAt: T0 - 60_000, validUntil: T0 - 30_000 }), phase),
    "/routes/route-1/check": () => {
      phase = "verified";
      return ok(routeAt());
    },
  });
  await withScreen(handler, async ({ calls, tick, text }) => {
    await tick(1_999);
    assert.equal(checks(calls).length, 0);
    await tick(1);
    assert.equal(checks(calls).length, 1, "minimum positive delay");
    assert.doesNotMatch(text(), /Needs you|stale/i);
  }, t);
});

test("a re-check that fails becomes Needs you with Turn on again", async (t) => {
  const handler = host({
    "/state": () => onState(),
    "/routes/route-1/check": () => fail("verification_failed"),
  });
  await withScreen(handler, async ({ calls, tick, text, container }) => {
    await tick(21_000);
    assert.equal(checks(calls).length, 1);
    assert.doesNotMatch(text(), /Needs you/, "one failed check is tried again first");
    await tick(4_000);
    assert.equal(checks(calls).length, 2);
    assert.match(text(), /Needs you/);
    assert.match(text(), /We can't confirm the address still works\. Turn it on again to get a fresh one\./);
    assert.ok([...container.querySelectorAll("button")].some((node) => node.textContent === "Turn on again"));
    assert.doesNotMatch(text(), /Turns off at|Next: connect/);
    await tick(60_000);
    assert.equal(checks(calls).length, 2, "a failed route is not re-checked in a loop");
  }, t);
});

test("a re-check that returns an unverified route is a failure too", async (t) => {
  const handler = host({
    "/state": () => onState(),
    "/routes/route-1/check": () => ok({ ...routeAt(), published: null, verification: { ...routeAt().verification, status: "unverified" } }),
  });
  await withScreen(handler, async ({ tick, text }) => {
    await tick(21_000);
    await tick(4_000);
    assert.match(text(), /Needs you/);
  }, t);
});

// The packaged-app walk: two checks moved the proof window, the third came back verified with the
// old window, and the page sent no more checks while the address still answered.
test("checks go on while the address answers, even when a check does not move the proof window", async (t) => {
  let route = routeAt();
  let answered = 0;
  const phaseNow = () => {
    const until = route.verification.validUntil;
    return "value" in until && Date.parse(until.value as string) > Date.now() ? "verified" : "stale";
  };
  const handler = host({
    "/state": () => onState(route, phaseNow()),
    "/routes/route-1/check": () => {
      answered += 1;
      if (answered <= 2) route = routeAt({ observedAt: Date.now(), validUntil: Date.now() + 30_000 });
      return ok(route);
    },
  });
  await withScreen(handler, async ({ calls, tick, text, container }) => {
    for (let second = 0; second < 150; second += 1) await tick(1_000);
    assert.ok(checks(calls).length >= 6, `checks kept going: ${checks(calls).length} in 150 s`);
    assert.ok(checks(calls).length <= 15, `and not in a tight loop: ${checks(calls).length} in 150 s`);
    assert.equal(container.querySelector('section[aria-label="On"]'), null, "an unchanged expired proof cannot keep On");
    assert.match(text(), /Needs you|Turning on/);
  }, t);
});

test("one failed check does not end the checking: the next one answers and the card stays On", async (t) => {
  let n = 0;
  let route = routeAt();
  const handler = host({
    "/state": () => onState(route),
    "/routes/route-1/check": () => {
      n += 1;
      if (n === 2) return fail("verification_failed");
      route = routeAt({ observedAt: Date.now(), validUntil: Date.now() + 30_000 });
      return ok(route);
    },
  });
  await withScreen(handler, async ({ calls, tick, text }) => {
    for (let second = 0; second < 120; second += 1) await tick(1_000);
    assert.ok(checks(calls).length >= 4, `${checks(calls).length} checks in 120 s`);
    assert.doesNotMatch(text(), /Needs you|can't confirm/i);
  }, t);
});

test("a give-up after failed checks clears when the host reports a newer proof", async (t) => {
  let down = true;
  let route = routeAt();
  const handler = host({
    "/state": () => onState(route),
    "/routes/route-1/check": () => (down ? fail("verification_failed") : ok(route)),
  });
  await withScreen(handler, async ({ calls, tick, text }) => {
    await tick(21_000);
    await tick(4_000);
    assert.match(text(), /Needs you/);
    const sent = checks(calls).length;
    // The host's own watcher renews the proof.
    down = false;
    route = routeAt({ observedAt: Date.now(), validUntil: Date.now() + 30_000 });
    await tick(3_000);
    assert.doesNotMatch(text(), /Needs you/);
    await tick(25_000);
    assert.ok(checks(calls).length > sent, "checking resumed");
  }, t);
});

// Real shape seen after a tunnel process was killed: route released and inactive, cleanup confirmed,
// lifecycle inactive, and no stop the owner asked for (the host's /state adds stopRequested: false).
const diedState = (stopRequested: boolean) =>
  ok({
    routes: [{ ...routeAt({ state: "released" }), routeState: "inactive", cleanup: { state: "confirmed", nextAction: null }, stopRequested }],
    reasons: {},
    starting: false,
    services: [],
    lifecycle: lifecycle("inactive"),
    operations: [],
  });

test("a tunnel that died with no owner stop shows Needs you with Turn on again, not Off", async (t) => {
  await withScreen(host({ "/state": () => diedState(false) }), async ({ text, container }) => {
    assert.match(text(), /Needs you/);
    assert.ok([...container.querySelectorAll("button")].some((node) => node.textContent === "Turn on again"));
  }, t);
});

test("a route the owner stopped, with the stop confirmed, is Off", async (t) => {
  await withScreen(host({ "/state": () => diedState(true) }), async ({ text }) => {
    assert.doesNotMatch(text(), /Needs you/);
  }, t);
});

test("after a reload, a route whose owner stop was confirmed has no card, only Off and the start card", async (t) => {
  await withScreen(host({ "/state": () => diedState(true) }), async ({ text, container }) => {
    assert.doesNotMatch(text(), /Your address no longer works|Not confirmed yet|one\.example\.invalid/);
    assert.match(text(), /Off · Only this computer can open DataConnect\./);
    assert.equal(container.querySelectorAll('section[aria-label="Your address"] > *').length, 0, "no route card");
  }, t);
});

test("a route the host lost is Needs you within one poll, with Turn on again", async (t) => {
  let lost = false;
  const handler = host({
    "/state": () =>
      lost
        ? ok({
            routes: [{ ...routeAt({ state: "released" }), cleanup: { state: "confirmed", nextAction: null }, verification: { ...routeAt().verification, status: "unverified" } }],
            reasons: {},
            starting: false,
            services: [],
            lifecycle: lifecycle("stopping", { reason: "agent-exited" }),
            operations: [],
          })
        : onState(),
  });
  await withScreen(handler, async ({ tick, text, container }) => {
    assert.match(text(), /Next: connect ChatGPT or Claude/);
    lost = true;
    await tick(3_000);
    assert.match(text(), /Needs you/);
    assert.match(text(), /Your address stopped working\. The temporary address closed the connection\./);
    assert.match(text(), /update it wherever you pasted the old one/);
    assert.doesNotMatch(text(), /Next: connect|Turns off at/);
    assert.ok([...container.querySelectorAll("button")].some((node) => node.textContent === "Turn on again"));
  }, t);
});

// A browser clock that differs from the server's must not change when proofs
// are renewed: the schedule uses the window length the server reports.
for (const skew of [120_000, -120_000]) {
  test(`with the browser clock ${skew > 0 ? "ahead" : "behind"} by 120 s, each proof window is re-checked once, even with slow responses`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: T0 + skew });
    const serverNow = () => Date.now() - skew;
    let route = routeAt({ observedAt: serverNow(), validUntil: serverNow() + 30_000 });
    let release: (() => void) | null = null;
    const handler = host({
      "/state": () => onState(route),
      "/routes/route-1/check": () =>
        new Promise<Result>((resolve) => {
          release = () => {
            route = routeAt({ observedAt: serverNow(), validUntil: serverNow() + 30_000 });
            resolve(ok(route));
          };
        }),
    });
    await withScreen(handler, async ({ calls, tick, text }) => {
      for (let second = 0; second < 100; second += 1) {
        await tick(1_000);
        // Every response takes 2 s.
        if (release && second % 2 === 1) {
          await act(async () => release?.());
          release = null;
        }
      }
      const count = checks(calls).length;
      assert.ok(count >= 3 && count <= 6, `one check per window, not a loop: ${count} checks in 100 s`);
      assert.doesNotMatch(text(), /Needs you/);
    }, t);
  });

  test(`with the browser clock ${skew > 0 ? "ahead" : "behind"} by 120 s, a host report of stale is checked with a bounded delay and a failure needs the owner within one poll`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: T0 + skew });
    let phase = "verified";
    const route = routeAt({ observedAt: Date.now() - skew, validUntil: Date.now() - skew + 30_000 });
    const handler = host({
      "/state": () => onState(route, phase),
      "/routes/route-1/check": () => fail("verification_failed"),
    });
    await withScreen(handler, async ({ calls, tick, text }) => {
      phase = "stale";
      await tick(3_000);
      await tick(2_000);
      assert.equal(checks(calls).length, 1, "a stale report is checked promptly, whatever the browser clock says");
      await tick(4_000);
      assert.equal(checks(calls).length, 2, "a failed check is tried once more");
      assert.match(text(), /Needs you/);
    }, t);
  });
}

test("a delayed state read after a re-check cannot bring back a route that was turned off", async (t) => {
  let stage: "on" | "off" = "on";
  let holdNext = false;
  const late = deferred<Result>();
  const releasedRoute = { ...routeAt({ state: "released" }), cleanup: { state: "confirmed", nextAction: null }, verification: { ...routeAt().verification, status: "unverified" } };
  const handler = host({
    "/state": () => {
      if (holdNext) {
        holdNext = false;
        return late.promise;
      }
      return stage === "on" ? onState() : ok({ routes: [releasedRoute], reasons: {}, starting: false, services: [], operations: [] });
    },
    "/routes/route-1/check": () => {
      holdNext = true;
      return ok(routeAt());
    },
    "/routes/route-1/stop": () => {
      stage = "off";
      return ok({ operationId: "op-2" });
    },
    "/operations/op-2": ok({ operationId: "op-2", stage: "settled", kind: "stop", failureCode: null, recovery: null }),
  });
  await withScreen(handler, async ({ calls, press, tick, text }) => {
    await tick(20_500);
    assert.equal(checks(calls).length, 1);
    await press(/^Turn off$/);
    await tick(3_000);
    assert.match(text(), /Your address no longer works\./);
    await act(async () => late.resolve(onState()));
    await tick(1);
    assert.match(text(), /Your address no longer works\./, "the late reply is dropped");
    assert.doesNotMatch(text(), /Next: connect|Turns off at|Works from the internet/);
  }, t);
});

// A stop the host refuses must leave the card where it was, with the error shown
// and automatic re-checks still running.
for (const label of ["Turn on again", "Turn off"]) {
  test(`${label}: a refused stop keeps Needs you, shows the error and keeps re-checking`, async (t) => {
    let phase = "stale";
    let stopAccepted = false;
    let stops = 0;
    let route = routeAt({ observedAt: T0 - 60_000, validUntil: T0 - 30_000 });
    const handler = host({
      "/state": () => stopAccepted ? offState : onState(route, phase),
      "/routes/route-1/check": () => fail("verification_failed"),
      "/routes/route-1/stop": () => {
        if (++stops === 1) return fail("service_unreachable");
        stopAccepted = true;
        return ok({ operationId: "op-stop" });
      },
      "/operations/op-stop": ok({ operationId: "op-stop", kind: "stop", stage: "settled", recovery: null }),
    });
    await withScreen(handler, async ({ calls, press, tick, text, container }) => {
      await tick(3_000);
      await tick(4_000);
      assert.equal(checks(calls).length, 2);
      assert.match(text(), /Needs you/, "both checks failed");
      await press(new RegExp(`^${label}$`));
      assert.ok(calls.some((call) => call.url === "/routes/route-1/stop"));
      assert.match(text(), /Needs you/);
      assert.ok(container.querySelector('[role="alert"]'), "the error is shown");
      // The host renews the proof; the next window must be re-checked.
      phase = "verified";
      route = routeAt({ observedAt: Date.now(), validUntil: Date.now() + 30_000 });
      await tick(3_000);
      const before = checks(calls).length;
      await tick(30_000);
      assert.ok(checks(calls).length > before, "re-checks continue after the refused stop");
      phase = "failed";
      await tick(3_000);
      await press(new RegExp(`^${label}$`));
      await tick(3_000);
      assert.equal(stops, 2, "the second click reaches the host");
      assert.equal(stopAccepted, true);
      // The fixture's unknown host settings print the same sentence as a status line, so the error itself is the alert.
      assert.equal(container.querySelector('[role="alert"]'), null, "the error is gone once the stop is accepted");
      assert.doesNotMatch(text(), /Needs you/);
    }, t);
  });
}

// ---------- Turn on again and the new address ----------

const ADDRESS_CHANGED_NOTICE = /Your address changed\. Update it wherever you pasted the old one, like ChatGPT\./;

test("an On card reports a changed address from polling without any action", async (t) => {
  let route = routeAt();
  await withScreen(host({ "/state": () => onState(route) }), async ({ text, tick, container, calls }) => {
    assert.match(text(), /Your address/);
    assert.ok(text().includes("https://one.example.invalid"));
    assert.doesNotMatch(text(), ADDRESS_CHANGED_NOTICE);
    await tick(3_000);
    assert.doesNotMatch(text(), ADDRESS_CHANGED_NOTICE, "unchanged addresses do not show a change notice");

    const origin = "https://two.example.invalid";
    route = { ...routeAt({ origin }), published: origin };
    await tick(3_000);
    assert.ok(container.querySelector('section[aria-label="On"]'));
    assert.ok(text().includes("https://two.example.invalid"));
    assert.match(text(), ADDRESS_CHANGED_NOTICE);

    await tick(3_000);
    assert.match(text(), ADDRESS_CHANGED_NOTICE, "an unchanged follow-up poll does not hide an unread notice");
    assert.ok(!calls.some((call) => call.url === "/operations" || call.url.endsWith("/stop")));
  }, t);
});

test("Turn on again turns off, turns on with the facts already approved, and says the address changed", async (t) => {
  // Off -> the owner turns on -> On (address one) -> the host loses it -> Turn on again -> On (address two).
  let stage: "off" | "on1" | "lost" | "off2" | "on2" = "off";
  const lostRoute = { ...routeAt({ state: "released" }), cleanup: { state: "confirmed", nextAction: null }, verification: { ...routeAt().verification, status: "unverified" } };
  const world = (): Result => {
    if (stage === "off") return offState;
    if (stage === "on1") return onState(routeAt());
    if (stage === "lost") return ok({ routes: [lostRoute], reasons: {}, starting: false, services: [], lifecycle: lifecycle("stopping", { reason: "agent-exited" }), operations: [] });
    if (stage === "off2") return ok({ routes: [lostRoute], reasons: {}, starting: false, services: [], operations: [] });
    return ok({ routes: [lostRoute, routeAt({ id: "route-2", origin: "https://two.example.invalid", observedAt: Date.now(), validUntil: Date.now() + 30_000 })], reasons: {}, starting: false, services: [], lifecycle: lifecycle("verified", { handle: { id: "route-2", generation: 1, kind: "session" } }), operations: [] });
  };
  const handler = host({
    "/state": () => world(),
    "/operations": () => {
      stage = stage === "off" ? "on1" : "on2";
      return ok({ operationId: stage === "on1" ? "op-1" : "op-3" });
    },
    "/operations/op-1": ok({ operationId: "op-1", stage: "settled", kind: "start", failureCode: null, recovery: null }),
    "/operations/op-3": ok({ operationId: "op-3", stage: "settled", kind: "start", failureCode: null, recovery: null }),
    "/routes/route-1/stop": () => {
      stage = "off2";
      return ok({ operationId: "op-2" });
    },
    "/operations/op-2": ok({ operationId: "op-2", stage: "settled", kind: "stop", failureCode: null, recovery: null }),
  });
  await withScreen(handler, async ({ calls, confirmed, press, tick, text }) => {
    await press(/^Turn on remote access$/);
    await tick(3_000);
    assert.ok(text().includes("https://one.example.invalid"));
    assert.doesNotMatch(text(), /Your address changed/);
    stage = "lost";
    await tick(3_000);
    assert.match(text(), /Needs you/);
    const before = confirmed.length;
    await press(/^Turn on again$/);
    await tick(3_000);
    // Remote-access brief, decision 2: the stop asks once; the turn-on on approved facts asks nothing more.
    assert.deepEqual(confirmed.slice(before), ["Turn off and on"]);
    const approvals = calls.filter((call) => call.url === "/operations");
    assert.equal(approvals.length, 2, "Turn on again approves once, with no second click");
    assert.equal(approvals[1]!.body?.consentFactsDigest, "digest-1", "on the facts the owner already approved");
    assert.ok(calls.some((call) => call.url === "/routes/route-1/stop"));
    await tick(3_000);
    assert.ok(text().includes("https://two.example.invalid"));
    assert.match(text(), /Your address changed\. Update it wherever you pasted the old one, like ChatGPT\./);
    const copy = [...document.querySelectorAll("button")].find((node) => node.textContent === "Copy address");
    assert.ok(copy, "Copy is offered for the new address");
    assert.doesNotMatch(text(), /https:\/\/one\.example\.invalid/, "the replaced route is not a second card");
  }, t);
});

// The page opens on a route the host lost without an owner stop: nothing was approved in this page's lifetime.
// The route carries the digest the host recorded for it; the next review shows `nextDigest`.
function pageLoadWalk(approved: string | null, nextDigest: string) {
  let stage: "lost" | "off2" | "on2" = "lost";
  const lostRoute = { ...routeAt({ state: "released", approvedConsentFactsDigest: approved }), cleanup: { state: "confirmed", nextAction: null }, verification: { ...routeAt().verification, status: "unverified" } };
  const world = (): Result => {
    if (stage === "lost") return ok({ routes: [lostRoute], reasons: {}, starting: false, services: [], lifecycle: lifecycle("stopping", { reason: "agent-exited" }), operations: [] });
    if (stage === "off2") return ok({ routes: [lostRoute], reasons: {}, starting: false, services: [], operations: [] });
    return ok({ routes: [lostRoute, routeAt({ id: "route-2", origin: "https://two.example.invalid", observedAt: Date.now(), validUntil: Date.now() + 30_000 })], reasons: {}, starting: false, services: [], lifecycle: lifecycle("verified", { handle: { id: "route-2", generation: 1, kind: "session" } }), operations: [] });
  };
  return host({
    "/state": () => world(),
    "/drafts/d-1/review": () => ok(review(`rev-${nextDigest}`, nextDigest)),
    "/operations": () => {
      stage = "on2";
      return ok({ operationId: "op-3" });
    },
    "/operations/op-3": ok({ operationId: "op-3", stage: "settled", kind: "start", failureCode: null, recovery: null }),
    "/routes/route-1/stop": () => {
      stage = "off2";
      return ok({ operationId: "op-2" });
    },
    "/operations/op-2": ok({ operationId: "op-2", stage: "settled", kind: "stop", failureCode: null, recovery: null }),
  });
}

test("Turn on again reaches On in one click when this page never saw the owner approve (route already on at page load)", async (t) => {
  await withScreen(pageLoadWalk("digest-1", "digest-1"), async ({ calls, press, tick, text }) => {
    assert.match(text(), /Needs you/);
    await press(/^Turn on again$/);
    await tick(3_000);
    await tick(3_000);
    const approvals = calls.filter((call) => call.url === "/operations");
    assert.equal(approvals.length, 1, "the turn-on request is sent exactly once, with no second click");
    assert.equal(approvals[0]!.body?.consentFactsDigest, "digest-1", "on the facts the host recorded as approved");
    assert.ok(text().includes("https://two.example.invalid"));
    assert.doesNotMatch(text(), /Turn on remote access/, "the card does not fall back to the chooser");
  }, t);
});

test("Turn on again at page load shows what changed and waits when the next review differs from the recorded approval", async (t) => {
  await withScreen(pageLoadWalk("digest-1", "digest-2"), async ({ calls, press, tick, text }) => {
    await press(/^Turn on again$/);
    await tick(3_000);
    await tick(3_000);
    assert.equal(calls.filter((call) => call.url === "/operations").length, 0, "facts the owner did not approve are not turned on");
    assert.match(text(), /Details of this connection changed/);
    assert.match(text(), /Turn on remote access/);
  }, t);
});

test("Turn on again at page load does not approve unseen facts when the host has no approval on record", async (t) => {
  await withScreen(pageLoadWalk(null, "digest-1"), async ({ calls, press, tick, text }) => {
    await press(/^Turn on again$/);
    await tick(3_000);
    await tick(3_000);
    assert.equal(calls.filter((call) => call.url === "/operations").length, 0, "no turn-on without a click");
    assert.match(text(), /Turn on remote access/, "the owner reviews on the Turn on card");
  }, t);
});

test("Turn on again waits for a click when the facts changed since the owner approved", async (t) => {
  let stage: "off" | "on1" | "lost" | "off2" = "off";
  const lostRoute = { ...routeAt({ state: "released" }), cleanup: { state: "confirmed", nextAction: null }, verification: { ...routeAt().verification, status: "unverified" } };
  let digest = "digest-1";
  const handler = host({
    "/state": () =>
      stage === "off"
        ? offState
        : stage === "on1"
          ? onState()
          : stage === "lost"
            ? ok({ routes: [lostRoute], reasons: {}, starting: false, services: [], lifecycle: lifecycle("stopping", { reason: "agent-exited" }), operations: [] })
            : ok({ routes: [lostRoute], reasons: {}, starting: false, services: [], operations: [] }),
    "/drafts/d-1/review": () => ok(review(`rev-${digest}`, digest)),
    "/operations": () => {
      stage = "on1";
      return ok({ operationId: "op-1" });
    },
    "/operations/op-1": ok({ operationId: "op-1", stage: "settled", kind: "start", failureCode: null, recovery: null }),
    "/routes/route-1/stop": () => {
      stage = "off2";
      digest = "digest-2";
      return ok({ operationId: "op-2" });
    },
    "/operations/op-2": ok({ operationId: "op-2", stage: "settled", kind: "stop", failureCode: null, recovery: null }),
  });
  await withScreen(handler, async ({ calls, press, tick, text }) => {
    await press(/^Turn on remote access$/);
    await tick(3_000);
    stage = "lost";
    await tick(3_000);
    await press(/^Turn on again$/);
    await tick(3_000);
    assert.equal(calls.filter((call) => call.url === "/operations").length, 1, "nothing is approved on changed facts");
    assert.match(text(), /Details of this connection changed/);
    assert.match(text(), /Turn on remote access/);
  }, t);
});

// ---------- Details ----------

test("route facts are copied for support without exposing the raw report on the card", async (t) => {
  const facts = [fact("Cost", "free"), fact("Account", null), fact("Region", null, false)];
  await withScreen(host({ "/state": onState(routeAt({ facts })) }), async ({ container }) => {
    const report = await copySupport(container);
    assert.match(report, /Cost/); assert.match(report, /free/); assert.match(report, /"count":1/);
    assert.equal([...container.querySelectorAll("details")].filter((node) => node.querySelector("summary")?.textContent !== "Use a different way").length, 0, "no fold for the raw report");
  }, t);
});

test("the Turn on card lists known-empty facts as None and counts only unknown ones", async () => {
  const withFacts = review("rev-1");
  const facts = [fact("Cost", "free"), fact("Account", null), fact("Region", null, false)];
  withFacts.candidate.consent.facts = facts;
  await withScreen(host({ "/drafts/d-1/review": ok(withFacts) }), async ({ allText }) => {
    assert.match(allText(), /Account\s*None/);
    assert.match(allText(), /1 fact the temporary address doesn't publish\./);
    assert.doesNotMatch(allText(), /Region/);
  });
});

for (const source of ["facts", "disclosures"] as const) {
test(`time-stating conditions from ${source} alone stay visible in Turn on approval`, async () => {
  const withConditions = review("rev-1");
  // Not the real temporary address, whose condition about a session limit the owner has decided is false.
  withConditions.candidate.providerId = "some-other-way";
  const conditions = ["Logs retained for 30 days", "Free for 7 days, then costs $10", "the plan limits a session to 15 minutes"];
  const facts = conditions.map((value, index) => ({ ...fact(`address-conditions-${index}`, value), group: "address", label: "address conditions" }));
  withConditions.candidate.consent.facts = source === "facts" ? facts : [];
  (withConditions.candidate.consent.disclosures as Record<string, unknown>).address = { stability: "ephemeral", ...(source === "disclosures" ? { conditions } : {}) };
  await withScreen(host({ "/drafts/d-1/review": ok(withConditions) }), async ({ allText }) => {
    for (const text of conditions) {
      assert.ok(allText().includes(text), `"${text}" is shown`);
    }
  });
});
}

// ---------- Try again ----------

const failedOp = (recovery: unknown, over: Record<string, unknown> = {}) => ({
  operationId: "op-1",
  stage: "settled",
  kind: "start",
  failureCode: "verification_failed",
  handle: { id: "route-1" },
  recovery,
  ...over,
});
const withOperation = (operation: unknown) => ok({ routes: [], reasons: {}, starting: false, services: [], operations: [operation] });

test("where the host says recovery is available, Try again resumes the same operation and starts no new one", async () => {
  const handler = host({
    "/state": withOperation(failedOp({ available: true, reason: "route_reconciliation_required" })),
    "/operations/op-1/reconcile": ok({ cleanup: { state: "none" } }),
    "/operations/op-1": ok(failedOp(null)),
  });
  await withScreen(handler, async ({ calls, press, text }) => {
    assert.match(text(), /Needs you/);
    await press(/^Try again$/);
    const resumed = calls.filter((call) => call.url === "/operations/op-1/reconcile");
    assert.deepEqual(resumed.map((call) => call.body), [{ action: "check", acknowledgeDisconnect: true }]);
    assert.ok(!calls.some((call) => call.url === "/operations"), "no second operation id");
    assert.ok(!calls.some((call) => call.url.endsWith("/stop")));
  });
});

test("where the host does not say a retry is safe, only Check and turn off is offered", async () => {
  for (const operation of [failedOp(null), failedOp({ available: false, reason: "public_operation_recovery_unavailable" })]) {
    await withScreen(host({ "/state": withOperation(operation) }), async ({ container }) => {
      const labels = [...container.querySelectorAll("button")].map((node) => node.textContent);
      assert.ok(labels.includes("Check and turn off"), labels.join(","));
      assert.ok(!labels.includes("Try again"), labels.join(","));
    });
  }
});

// ---------- no fixed lifetime in any user string ----------

test("no source string the owner can read states a fixed lifetime", () => {
  const dir = new URL(".", import.meta.url);
  const files = ["remote-access-setting.tsx", "on-card.tsx", "turn-on.tsx", "route-display.ts", "prepare-remote-access.ts", "reachability-consent.tsx"];
  const claim = /\b\d+\s*(?:seconds?|minutes?|hours?|days?)\b|\b(?:an?|one) (?:hour|minute)\b|\blifetime\b/i;
  const found: string[] = [];
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(new URL(file, dir), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node) => {
      const text = ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) ? node.text : ts.isJsxText(node) ? node.text : "";
      if (text && !/ ago$/.test(text) && claim.test(text)) found.push(`${file}: ${text}`);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.deepEqual(found, []);
});

test("distinct one-second proof windows stay rate bounded over thirty seconds", async (t) => {
  let route = routeAt({ observedAt: T0, validUntil: T0 + 1_000 });
  const pending: Array<() => void> = [];
  const handler = host({
    "/state": () => onState(route),
    "/routes/route-1/check": () => new Promise<Result>((resolve) => {
      pending.push(() => {
        route = routeAt({ observedAt: Date.now(), validUntil: Date.now() + 1_000 });
        resolve(ok(route));
      });
    }),
  });
  await withScreen(handler, async ({ calls, tick }) => {
    for (let elapsed = 1_000; elapsed <= 30_000; elapsed += 1_000) {
      await tick(1_000);
      assert.ok(checks(calls).length <= Math.floor(elapsed / 2_000), "no faster than one check per two seconds");
      await act(async () => {
        for (const finish of pending.splice(0)) finish();
      });
    }
    assert.ok(checks(calls).length >= 5, "renewal actually continues across distinct windows");
  }, t);
});

// An unidentified route must never borrow identity from the catalog selection.
for (const providerId of ["localhost-run", "cloudflare-named"]) {
  test(`live-route facts remain unfiltered when the catalog selects ${providerId}`, async (t) => {
    const line = "the plan limits a session to 15 minutes";
    const live = routeAt({
      providerId: null,
      facts: [{ ...fact("address conditions", line), group: "address", affectsConsent: false }],
    });
    const selectedCatalog = {
      ...catalog,
      providers: [{ ...provider, providerId }],
    };
    await withScreen(host({
      "/catalog": ok(selectedCatalog),
      "/state": onState(live),
    }), async ({ container, calls }) => {
      assert.ok(calls.some((call) => call.url.startsWith("/catalog")));
      const address = container.querySelector("[aria-label='Your address']");
      assert.ok(address, "the live route is mounted");
      assert.ok(
        (await copySupport(address)).includes(line),
        "an unidentified route keeps its own condition, regardless of the selected way"
      );
    }, t);
  });
}

test("live localhost.run facts use the creating provider, not the selected way", async (t) => {
  const line = "the plan limits a session to 15 minutes";
  const retained = "Another provider condition";
  const live = routeAt({
    providerId: "localhost-run",
    facts: [line, retained].map((value, index) => ({
      ...fact("address condition " + index, value), group: "address", affectsConsent: false,
    })),
  });
  await withScreen(host({
    "/catalog": ok({ ...catalog, providers: [{ ...provider, providerId: "cloudflare-named" }] }),
    "/state": onState(live),
  }), async ({ container }) => {
    const address = container.querySelector("[aria-label='Your address']");
    assert.ok(address, "the live route is mounted");
    const values = await copySupport(address);
    assert.doesNotMatch(address.textContent ?? "", new RegExp(line), "the condition stays out of the plain card");
    assert.ok(values.includes(retained), "other route facts remain visible");
  }, t);
});


test("an expired proof is not On while an unrelated stop prevents its recheck", async (t) => {
  const expired = routeAt({ observedAt: T0 - 60_000, validUntil: T0 - 30_000 });
  const other = routeAt({ id: "route-other", origin: "https://other.example.invalid" });
  const held = deferred<Result>();
  const handler = host({
    "/state": ok({ routes: [other, expired], reasons: {}, starting: false, services: [], lifecycle: lifecycle("stale"), operations: [] }),
    "/routes/route-other/stop": () => held.promise,
    "/routes/route-1/check": () => ok(expired),
  });
  await withScreen(handler, async ({ container, calls, press, tick }) => {
    await press(/^Turn off$/);
    assert.ok(calls.some(call => call.url === "/routes/route-other/stop"));
    await tick(3_000);
    assert.equal(checks(calls).length, 0, "another action holds off the check");
    const card = container.querySelector('section[aria-label="Your address"]')?.children[1];
    assert.ok(card);
    assert.equal(card.matches('section[aria-label="On"]'), false);
    held.resolve(fail("service_unreachable"));
    await act(async () => {});
  }, t);
})

// What the relay library wrote for a temporary address it still holds but cannot prove (rehearsal picture 50).
const libraryText = "Verify the public HTTPS trial. Gozar requires an independent challenge over TLS; the SSH process and known-hosts are fine.";
const stuckState = (remedyId: string, providerId: string | null = null) => {
  const route = routeAt({ providerId });
  return ok({
    routes: [{
      ...route,
      presentation: { label: "Unpublished", actions: [], reason: null },
      binding: { ...route.binding, remedy: { id: remedyId, label: "Verify trial", instructions: libraryText, disclosure: { text: "" } } },
      verification: { ...route.verification, status: "unverified" },
    }],
    reasons: {},
    starting: false,
    services: [],
    lifecycle: lifecycle("unknown"),
    operations: [],
  });
};

test("a temporary address that stopped says so in our words, and the main button turns it on again", async (t) => {
  const temporary = { ...provider, providerId: "future-way", addressStability: { known: true, value: "ephemeral" } };
  await withScreen(host({
    "/catalog": ok(projectCatalogFixture({ ...catalog, providers: [temporary] })),
    "/state": () => stuckState("some-future-remedy", temporary.providerId),
  }), async ({ text, container }) => {
    assert.match(text(), /Needs you/);
    assert.match(text(), /This temporary address stopped working\. Turn it on again to get a new address\. Apps you connected through the old address need the new one\./);
    assert.doesNotMatch(text(), /Not confirmed yet|Gozar|TLS|SSH|known-hosts|Verify the public HTTPS trial/);
    assert.ok([...container.querySelectorAll("button")].some((node) => node.textContent === "Turn on again"));
    assert.ok(![...container.querySelectorAll("button")].some((node) => node.textContent === "Check again"), "a check of the same address cannot help");
    const copies = [...container.querySelectorAll("button")].filter((node) => node.textContent === "Copy details for support");
    assert.equal(copies.length, 1, "the library's text goes only to the card's one support copy");
    assert.ok((await copySupport(container)).includes(libraryText));
  }, t);
});

test("a cause we have no sentence for reads the plain sentence, never the library's text", async (t) => {
  const lasting = { ...provider, addressStability: { known: true, value: "stable" } };
  await withScreen(host({
    "/catalog": ok(projectCatalogFixture({ ...catalog, providers: [lasting] })),
    "/state": () => stuckState("verify-trial", lasting.providerId),
  }), async ({ text, container }) => {
    assert.match(text(), /Needs you/);
    assert.match(text(), /This address stopped working\. Turn it on again\./);
    assert.doesNotMatch(text(), /temporary address stopped|Not confirmed yet|Gozar|TLS|known-hosts/);
    assert.ok([...container.querySelectorAll("button")].some((node) => node.textContent === "Turn on again"));
  }, t);
});

test("a stopped address with unknown stability retains the ordinary stopped-address sentence", async (t) => {
  const uncertain = { ...provider, providerId: "future-way", addressStability: { known: false, reason: "not-observed" } };
  await withScreen(host({
    "/catalog": ok(projectCatalogFixture({ ...catalog, providers: [uncertain] })),
    "/state": () => stuckState("some-future-remedy", uncertain.providerId),
  }), async ({ text }) => {
    assert.match(text(), /Needs you/);
    assert.match(text(), /This address stopped working\. Turn it on again\./);
    assert.match(text(), /Turn on again/);
  }, t);
});

// R23: a way whose port is chosen as it starts says nothing before it is on; once on, its route says.
test("an address that is on shows the way's port note only when the address has a port", async (t) => {
  const note = "Made-up note the way wrote about its port.";
  const decidedAtStart = { ...provider, portInAddress: { known: false, reason: "decided-at-start" }, portNote: note };
  const withPort = { ...provider, portInAddress: { known: true, value: true }, portNote: note };
  const cases = [
    { row: decidedAtStart, address: { portInAddress: true, portNote: note }, shown: true },
    { row: decidedAtStart, address: { portInAddress: false, portNote: null }, shown: false },
    { row: withPort, address: { portInAddress: false, portNote: null }, shown: false },
    { row: withPort, address: undefined, shown: true },
    { row: decidedAtStart, address: undefined, shown: false },
  ];
  for (const { row, address, shown } of cases) {
    const route = projectRouteFixture(address, row.providerId);
    let state = row === decidedAtStart ? offState : onState(route);
    await withScreen(host({
      "/catalog": ok(projectCatalogFixture({ ...catalog, providers: [row] })),
      "/state": () => state,
    }), async ({ text, tick, container }) => {
      if (row === decidedAtStart) {
        assert.ok(container.querySelector("input[type=radio]"), "the address is offered before it is on");
        assert.ok(!text().includes(note));
        state = onState(route);
        await tick(3_000);
      }
      assert.match(text(), /Through /);
      assert.equal(text().includes(note), shown);
    }, t);
  }
});

test("an On route shows its own port note when its way is absent from the catalog", async (t) => {
  const note = "Made-up note from an active route.";
  const route = projectRouteFixture({ portInAddress: true, portNote: note }, "missing-way");
  await withScreen(host({
    "/catalog": ok(projectCatalogFixture({ ...catalog, providers: [] })),
    "/state": () => onState(route),
  }), async ({ container }) => {
    const card = container.querySelector('section[aria-label="On"]');
    assert.ok(card);
    assert.ok(card.textContent?.includes(note));
  }, t);
});

test("the cleanup advice is in the support details, not on the card", async (t) => {
  const route = {
    ...routeAt({ state: "released", expiresAt: null }),
    routeState: "inactive",
    cleanup: { state: "unconfirmed", nextAction: { id: "retry-route-cleanup", label: "Made-up cleanup advice", supportCode: "made-up-close" } },
    verification: { ...routeAt().verification, status: "unverified" },
  };
  const state = ok({ routes: [route], reasons: {}, starting: false, services: [], lifecycle: lifecycle("unknown"), operations: [] });
  await withScreen(host({ "/state": () => state }), async ({ text, container }) => {
    assert.match(text(), /Needs you/);
    const card = container.cloneNode(true) as Element;
    for (const node of card.querySelectorAll("[data-diagnostics]")) node.remove();
    assert.doesNotMatch(card.textContent ?? "", /Made-up cleanup advice|made-up-close/);
    assert.ok((await copySupport(container)).includes("Cleanup advice: Made-up cleanup advice (support code: made-up-close)"));
  }, t);
});

test("while the first check after turning on runs, the card says Turning on and that it is checking", async (t) => {
  const route = routeAt();
  const checking = ok({
    // The server's presentation calls a route that has not passed its check unpublished.
    routes: [{ ...route, routeState: "detected", presentation: { label: "Unpublished", actions: [], reason: null }, verification: { ...route.verification, status: "unverified", observedAt: null } }],
    reasons: {}, starting: false, services: [], lifecycle: lifecycle("checking"), operations: [],
  });
  await withScreen(host({ "/state": () => checking }), async ({ text }) => {
    assert.match(text(), /Turning on/);
    assert.match(text(), /Checking that the address works…/);
    assert.doesNotMatch(text(), /Not confirmed yet|Needs you/);
  }, t);
});

test("a kept route that waits for approval again says so, offers Review changes, and the approval opens with why", async (t) => {
  const route = {
    ...routeAt(),
    routeState: "usable",
    verification: { ...routeAt().verification, status: "unverified" },
  };
  const waiting = ok({ routes: [route], reasons: {}, starting: false, services: [], lifecycle: lifecycle("review", { reason: "fresh-review-required" }), operations: [] });
  const snapshot = {
    facts: [],
    disclosures: { requiresPrivilege: false },
    consentFactsDigest: "digest-1",
    scope: { kind: "route", query: { target: "127.0.0.1:37807", expectedOrigin: "https://one.example.invalid" } },
    expiresAt: "2999-01-01T00:00:00.000Z",
  };
  const handler = host({ "/state": () => waiting, "/routes/route-1/review": () => ok(snapshot) });
  const line = "DataConnect asks you to approve this connection again. Nothing about it has changed unless it says so below.";
  await withScreen(handler, async ({ press, text, container }) => {
    assert.match(text(), /Needs you/);
    assert.match(text(), /Review this connection and approve it again to keep using it\./);
    assert.doesNotMatch(text(), /stopped working|Turn on again|Check again/, "nothing stopped, so no stopped sentence and no button that restarts it");
    assert.doesNotMatch(text(), /DataConnect was updated/, "the reason sits above the approval, not on the card");
    await press(/^Review changes$/);
    const approval = container.querySelector('section[aria-label="Approval again"]');
    assert.ok(approval, "the approval opens");
    const first = [...approval.children].map((node) => node.textContent);
    assert.deepEqual(first.slice(0, 2), ["Approve this connection again", line], "the line is the first thing above the approval");
    assert.match(approval.textContent ?? "", /Connects to: 127\.0\.0\.1:37807/, "the approval still shows its facts");
    assert.doesNotMatch(approval.textContent ?? "", /changed details|new details/, "nothing says the details changed when they may not have");
    const box = approval.querySelector<HTMLInputElement>('input[type="checkbox"]');
    assert.equal(box?.closest("label")?.textContent?.trim(), "I approve this connection again.");
    const button = [...approval.querySelectorAll("button")].find((node) => node.textContent === "Approve again");
    assert.ok(button, "the button says Approve again");
    assert.equal(button.disabled, true, "it stays off until the box is ticked");
  }, t);
});
