// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The Remote access page against the relay library's status object: it reads /state (and /ways while Off),
// sends only what the owner clicks, and draws each status and step. The transport is a table of answers.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { buttonClass } from "../components/button.tsx";
import type { requestReachability } from "./reachability-client.ts";
import { publicError } from "./reachability-errors.ts";
import { buildSettingsPractice } from "./settings-practice.ts";
import { needsYou, onAt, snapshot, way } from "./remote-access-snapshots.fixture.ts";

const passwordWindowAvailable = true;
const windowCalls: string[] = [];
mock.module(new URL("./owner-password-first-setup-actions.ts", import.meta.url).href, {
  namedExports: {
    canOpenOwnerPasswordWindowAction: async () => passwordWindowAvailable,
    requestOwnerPasswordWindowAction: async () => {
      windowCalls.push(globalThis.window?.location.hash ?? "");
      return { ok: true };
    },
  },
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
type Entry = Result | ((call: Call) => Result | Promise<Result>);
const stateOf = (route: unknown, extra: Record<string, unknown> = {}) => ok({ passwordSet: true, route, stayOn: null, ...extra });
const waysOf = (...ways: ReturnType<typeof way>[]) => ok({ ways, absent: [] });
const defaults: Record<string, Entry> = {
  "/ways": waysOf(way("localhost-run:session", "Temporary address"), way("tailscale:attached", "Tailscale", { need: "tailnet", addressMayChange: false })),
  "/host-settings": ok({ known: false, reason: "host-supervisor-unavailable" }),
  "/host-capabilities": ok({ "host.platform": { known: true, value: "linux" } }),
};

async function withScreen<T>(
  table: Record<string, Entry>,
  run: (screen: {
    calls: Call[];
    count: (url: string) => number;
    press: (label: RegExp | string) => Promise<void>;
    type: (label: RegExp, value: string) => Promise<void>;
    choose: (label: string) => Promise<void>;
    text: () => string;
    has: (label: RegExp | string) => boolean;
    settle: () => Promise<void>;
    container: Element;
  }) => Promise<T>,
  props: Record<string, unknown> = {},
  pageUrl = "http://127.0.0.1:37807/settings/remote-access"
): Promise<T> {
  const dom = new JSDOM('<div id="root"></div>', { url: pageUrl });
  Object.assign(globalThis, {
    React,
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLInputElement: dom.window.HTMLInputElement,
  });
  const { createRoot } = await import("react-dom/client");
  const { RemoteAccessSetting } = await import("./remote-access-setting.tsx");
  const container = dom.window.document.querySelector("#root")!;
  const root = createRoot(container);
  const calls: Call[] = [];
  const all = { ...defaults, ...table };
  const request = (async (url: string, body?: Record<string, unknown>) => {
    const call = { url, ...(body ? { body } : {}) };
    calls.push(call);
    const hit = all[url.split("?")[0]!];
    if (!hit) return fail("route_not_found");
    return typeof hit === "function" ? hit(call) : hit;
  }) as typeof requestReachability;
  const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const match = (label: RegExp | string, node: Element) => (typeof label === "string" ? node.textContent === label : label.test(node.textContent ?? ""));
  try {
    await act(async () => root.render(createElement(RemoteAccessSetting, { request, appVersion: "0.0.0-test", ...props })));
    await settle();
    const buttons = () => [...container.querySelectorAll("button")];
    return await run({
      calls,
      container,
      count: (url) => calls.filter((call) => call.url.split("?")[0] === url).length,
      text: () => container.textContent ?? "",
      settle,
      has: (label) => buttons().some((node) => match(label, node)),
      press: async (label) => {
        const button = buttons().find((node) => match(label, node));
        assert.ok(button, `no button matching ${label}`);
        await act(async () => button.click());
        await settle();
      },
      type: async (label, value) => {
        const input = [...container.querySelectorAll("input")].find((node) => label.test(node.labels?.[0]?.textContent ?? ""));
        assert.ok(input, `no input labelled ${label}`);
        const set = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
        await act(async () => {
          set.call(input, value);
          input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
        });
      },
      choose: async (label) => {
        const radio = [...container.querySelectorAll("label")].find((node) => node.textContent?.trim() === label)?.querySelector("input");
        assert.ok(radio, `no choice ${label}`);
        await act(async () => radio.click());
      },
    });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
}

// --- Off ------------------------------------------------------------------------------------------------

test("Off lists the ways as the server gave them, and Turn on sends the chosen way and its reach", async () => {
  let route: unknown = null;
  await withScreen(
    { "/state": () => stateOf(route), "/start": () => { route = snapshot({ intent: "on", status: "starting", revision: 2, progress: { stage: "opening", words: "Opening the address" } }); return ok(route); } },
    async ({ text, calls, press, count }) => {
      assert.match(text(), /Choose a way/u);
      assert.ok(text().indexOf("Temporary address") < text().indexOf("Tailscale"));
      assert.match(text(), /Works from the internet/u);
      assert.match(text(), /Works on devices in your Tailscale network/u);
      assert.equal(count("/start"), 0, "nothing starts without a click");
      const tailscale = [...document.querySelectorAll("button")].find((node) => node.getAttribute("aria-label") === "Turn on Tailscale");
      assert.ok(tailscale);
      await act(async () => tailscale.click());
      await act(async () => {});
      assert.deepEqual(calls.find((call) => call.url === "/start")?.body, { way: "tailscale:attached", need: "tailnet" });
      assert.match(text(), /Turning on/u);
      assert.match(text(), /Opening the address/u);
      void press;
    }
  );
});

test("each way says, before the owner turns it on, what it gives, what it costs, what it needs and who can read it", async () => {
  const words = (name: string) => ({
    name,
    address: `${name} gives an address that changes.`,
    cost: `${name} is free and needs no account.`,
    needs: `${name} needs nothing more.`,
    readers: `${name} can read what passes through.`,
    confirm: null,
    support: `${name} technical details`,
  });
  await withScreen({
    "/state": stateOf(null),
    "/ways": waysOf(way("first:session", "First", { words: words("First") }), way("second:session", "Second", { words: words("Second") })),
  }, async ({ container, count }) => {
    const rows = [...container.querySelectorAll("fieldset [aria-label^='Turn on']")].map((button) => button.parentElement?.textContent ?? "");
    assert.ok(rows[0]!.includes("First gives an address that changes. First is free and needs no account. First needs nothing more. First can read what passes through."));
    assert.ok(rows[1]!.includes("Second can read what passes through."));
    assert.ok(!container.textContent!.includes("technical details"), "the technical text is only copied, never shown");
    assert.equal(count("/start"), 0);
  });
});

test("an Off page that may still be reachable says so and offers Turn off; a safely Off page does not", async () => {
  let exposure = "unknown";
  await withScreen({
    "/state": () => stateOf(null, { exposure }),
    "/stop": () => {
      exposure = "none";
      return ok(snapshot());
    },
  }, async ({ text, has, press, count, settle }) => {
    assert.match(text(), /Unknown, possibly live/u);
    assert.equal(/Only this computer can open DataConnect/u.test(text()), false);
    assert.ok(has("Turn off"));
    await press("Turn off");
    await settle();
    assert.equal(count("/stop"), 1);
    assert.match(text(), /Only this computer can open DataConnect/u);
    assert.equal(has("Turn off"), false);
  });
});

test("a failed ways check in app setup stops loading and can be retried", async () => {
  let reads = 0;
  await withScreen({
    "/state": stateOf(null),
    "/ways": () => ++reads === 1 ? fail("route_not_found") : waysOf(way("localhost-run:session", "Temporary address")),
  }, async ({ has, press, text }) => {
    assert.match(text(), /Couldn’t check how to turn on remote access/u);
    assert.doesNotMatch(text(), /Checking this computer/u);
    assert.ok(has("Check again"));
    await press("Check again");
    assert.match(text(), /Temporary address/u);
    assert.doesNotMatch(text(), /Couldn’t check how to turn on remote access/u);
  }, { assistantName: "ChatGPT" });
});

test("while the ways are looked for, the page for an assistant says so", async () => {
  let answer: (value: Result) => void = () => undefined;
  await withScreen({ "/state": stateOf(null), "/ways": () => new Promise<Result>((resolve) => { answer = resolve; }) }, async ({ settle, text }) => {
    assert.match(text(), /Checking this computer/u);
    answer(waysOf(way("localhost-run:session", "Temporary address")));
    await settle();
    await settle();
    assert.match(text(), /Temporary address/u);
    assert.doesNotMatch(text(), /Checking this computer/u);
  }, { assistantName: "Claude", assistantReach: "internet" });
});

test("Off reads the ways once, not on the poll, and again only when the owner asks", async () => {
  await withScreen({ "/state": stateOf(null) }, async ({ count, press }) => {
    assert.equal(count("/ways"), 1);
    assert.equal(count("/state"), 1);
    await press("Check again");
    assert.equal(count("/ways"), 2);
  });
});

test("the page polls /state every 5 s while Off, 2 s while the route moves, and never reads /ways again by itself", async () => {
  let route: unknown = null;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await withScreen({ "/state": () => stateOf(route) }, async ({ count }) => {
      await act(async () => mock.timers.tick(5000));
      await act(async () => {});
      await act(async () => mock.timers.tick(5000));
      await act(async () => {});
      assert.equal(count("/state"), 3, "one read at the start and one each 5 s");
      assert.equal(count("/ways"), 1);
      route = snapshot({ intent: "on", status: "starting", revision: 2, progress: { stage: "opening", words: "Opening" } });
      await act(async () => mock.timers.tick(5000));
      for (let i = 0; i < 5; i++) await act(async () => {});
      const moving = count("/state");
      await act(async () => mock.timers.tick(2000));
      await act(async () => {});
      assert.equal(count("/state"), moving + 1, "2 s while the route moves");
      assert.equal(count("/ways"), 1);
    });
  } finally {
    mock.timers.reset();
  }
});

test("a start that ended says why in plain words and offers Turn on again", async () => {
  const route = snapshot({ intent: "on", error: { code: "requirements_unsatisfied", message: "requirements_unsatisfied raw" } });
  await withScreen({ "/state": stateOf(route) }, async ({ text, has }) => {
    assert.match(text(), /This computer is missing something this way needs/u);
    assert.doesNotMatch(text(), /requirements_unsatisfied|raw/u);
    assert.ok(has("Turn on again"));
  });
});

test("an assistant on the internet sees only internet ways", async () => {
  await withScreen({ "/state": stateOf(null) }, async ({ calls, text }) => {
    assert.deepEqual(calls.filter((call) => call.url.startsWith("/ways")).map((call) => call.url), ["/ways?for=assistant"], "the server is asked for an assistant's order");
    assert.match(text(), /Temporary address/u);
    assert.doesNotMatch(text(), /Tailscale/u);
    assert.match(text(), /You then have to add the new address to ChatGPT\./u);
  }, { assistantName: "ChatGPT", assistantReach: "internet" });
});

test("one way is recommended first for an assistant, the others follow under Other ways, and each still says who can read it", async () => {
  const practice = buildSettingsPractice("ways", "test")!;
  const ways = () => practice.request("/ways") as Promise<Result>;
  await withScreen({ "/state": stateOf(null), "/ways": ways }, async ({ text, container }) => {
    const order = ["Recommended", "Tailscale · public address", "cannot read it", "Other ways", "Temporary address", "can read it."].map((words) => text().indexOf(words));
    assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1]!)), `${order}: ${text()}`);
    assert.equal(container.querySelectorAll("fieldset button[aria-label^='Turn on']").length, 2);
  }, { assistantName: "Claude", assistantReach: "internet" });
  await withScreen({ "/state": stateOf(null), "/ways": ways }, async ({ text }) => {
    assert.doesNotMatch(text(), /Recommended|Other ways/u, "the settings page chooses for no assistant");
  });
});

test("a computer that cannot run remote access says so and lists no ways", async () => {
  await withScreen({ "/state": stateOf(null), "/host-capabilities": ok({ "host.platform": { known: true, value: "win32" } }) }, async ({ text }) => {
    assert.match(text(), /Remote access isn’t available on Windows yet\./u);
    assert.doesNotMatch(text(), /Choose a way/u);
  });
});

// --- Steps ----------------------------------------------------------------------------------------------

async function answered(route: unknown, drive: (screen: Parameters<Parameters<typeof withScreen>[1]>[0]) => Promise<void>) {
  const answers: Call[] = [];
  await withScreen(
    { "/state": stateOf(route), "/answer": (call) => { answers.push(call); return ok(snapshot({ intent: "on", status: "starting", revision: 5 })); } },
    async (screen) => {
      await drive(screen);
    }
  );
  return answers;
}

const SSH_PROSE = "Allow this computer to connect to the relay on outbound TCP port 22. OpenSSH uses accept-new with a private session known-hosts file.";

test("an approval shows what it covers, and only Allow answers approve true", async () => {
  const route = needsYou({
    kind: "approve",
    reason: "first-time",
    words: { title: "Publish dataconnect at a public HTTPS address", body: SSH_PROSE, help: null },
    facts: [{ id: "cost", label: "Cost", value: "Free", group: "g", affectsConsent: true, source: "s", asOf: null, known: true }],
    target: "127.0.0.1:37807",
    reach: "internet",
    check: { vantage: "public" },
  });
  const answers = await answered(route, async ({ text, press, count, container, has }) => {
    const closed = (content: string) => {
      const fold = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === "Connection details");
      assert.ok(fold, "the technical details are behind a Connection details control");
      assert.equal(fold.getAttribute("aria-expanded"), "false");
      const folded = container.querySelector(`[id="${fold.getAttribute("aria-controls")}"]`);
      assert.ok(folded, "the control names what it opens");
      assert.equal((folded as HTMLElement).hidden, true);
      assert.ok(folded.textContent?.includes(content), `${content} is inside the closed control`);
      return folded;
    };
    assert.match(text(), /Publish dataconnect at a public HTTPS address/u);
    assert.match(text(), /Cost: Free/u);
    const folded = closed("Sends to: 127.0.0.1:37807");
    closed("outbound TCP port 22");
    for (const word of [/port 22/u, /known-hosts/u, /accept-new/u]) {
      const visible = [...container.querySelectorAll("p, dd, dt, h3")].filter((node) => !folded.contains(node)).map((node) => node.textContent).join(" ");
      assert.doesNotMatch(visible, word, "the relay's connection prose is not above the buttons");
    }
    const reach = [...container.querySelectorAll("dt")].find((label) => label.textContent?.includes("Reachable from"));
    assert.ok(reach && !folded.contains(reach), "the address’s audience is visible before approval");
    assert.match(text(), /Reachable from: The internet/u);
    assert.ok(has("Allow") && has("Don’t allow"));
    assert.equal(count("/answer"), 0, "nothing is approved without a click");
    await press("Allow");
  });
  assert.deepEqual(answers.map((call) => call.body), [{ stepId: "step_1", stepRevision: "rev_1", generation: 3, approve: true }]);
  const declined = await answered(route, async ({ press }) => press("Don’t allow"));
  assert.deepEqual(declined.map((call) => call.body), [{ stepId: "step_1", stepRevision: "rev_1", generation: 3, approve: false }]);
});

const changedDisclosures = (over: Record<string, unknown> = {}) =>
  ({
    reach: "internet",
    transport: "https",
    tlsEndsAt: "provider",
    readers: { provider: true, others: [], metadata: [] },
    cost: { kind: "paid", summary: "$8 a month", amount: 8, currency: "USD", period: "month" },
    address: { canChange: true, stability: "session", scope: "account", conditions: [], ports: null },
    ...over,
  }) as never;

test("an approval asked again because the way changed says what it now states in plain words, and does not list the local address", async () => {
  const route = needsYou({
    kind: "approve",
    reason: "changed",
    words: { title: "This way changed", body: null, help: null, support: "Sends to: 127.0.0.1:37807\nTransport: https" },
    disclosures: changedDisclosures(),
    facts: [{ id: "transport", label: "Transport", value: "https", group: "g", affectsConsent: true, source: "s", asOf: null, known: true }],
    target: "127.0.0.1:37807",
    reach: "internet",
    check: { vantage: "public" },
  });
  await answered(route, async ({ text, count, has }) => {
    assert.match(text(), /It now costs \$8 a month\./u);
    assert.match(text(), /Who can read what passes through: the service that gives you the address\./u);
    assert.match(text(), /Its address can change\./u);
    assert.doesNotMatch(text(), /The way this address is set up has changed/u, "the fallback is for a change with nothing to say in plain words");
    const dom = document.querySelector("[data-testid=way-changes]");
    assert.ok(dom, "the plain list is drawn");
    assert.doesNotMatch(text(), /127\.0\.0\.1|Sends to|Transport/u, "no value without meaning to a person is on the page");
    assert.equal(document.querySelector("details"), null, "nothing is folded");
    assert.ok(has("Copy details for support"), "the technical text stays behind Copy details for support");
    assert.equal(count("/answer"), 0);
  });
});

test("an approval asked again because the way changed, with nothing the page can say in plain words, says so in the one sentence", async () => {
  const route = needsYou({ kind: "approve", reason: "changed", words: { title: "This way changed", body: null, help: null }, disclosures: null, target: "127.0.0.1:37807" });
  await answered(route, async ({ text }) => {
    assert.match(text(), /The way this address is set up has changed\. What it costs and who can read it have not\./u);
    assert.doesNotMatch(text(), /127\.0\.0\.1|Sends to/u);
  });
});

test("a first turn-on asks its own question, and Turn on or Cancel answers it", async () => {
  const route = needsYou({
    kind: "approve",
    reason: "first-time",
    disclosures: {} as never,
    words: { title: "Turn on a temporary address?", body: "DataConnect will get a public web address.", help: null, support: "Sends to the local app" },
    facts: [{ id: "cost", label: "Cost", value: "Free", group: "g", affectsConsent: true, source: "s", asOf: null, known: true }],
    target: "127.0.0.1:37807",
    reach: "internet",
    check: { vantage: "public" },
  });
  const answers = await answered(route, async ({ text, press, has, count }) => {
    assert.match(text(), /Turn on a temporary address\?/u);
    assert.match(text(), /DataConnect will get a public web address\./u);
    assert.doesNotMatch(text(), /Cost: Free|Sends to|127\.0\.0\.1|Needs you|again/u);
    assert.ok(has("Copy details for support") && !has("Allow"));
    assert.equal(count("/answer"), 0, "nothing is approved without a click");
    await press("Turn on");
  });
  assert.deepEqual(answers.map((call) => call.body), [{ stepId: "step_1", stepRevision: "rev_1", generation: 3, approve: true }]);
  const declined = await answered(route, async ({ press }) => press("Cancel"));
  assert.deepEqual(declined.map((call) => call.body), [{ stepId: "step_1", stepRevision: "rev_1", generation: 3, approve: false }]);
});

test("Turn on in the list also answers the way's own first question when it states the same facts, and only then", async () => {
  const confirm = { title: "Turn on a temporary address?", body: "DataConnect will get a public web address. It is free." };
  const facts = changedDisclosures({ cost: { kind: "free", summary: "Free" } });
  const listed = way("temporary:session", "Temporary address", { disclosures: facts, words: { ...way("x", "Temporary address").words, confirm } });
  const run = async (asked: Parameters<typeof needsYou>[0], answer: () => unknown = () => ok(snapshot({ intent: "on", status: "starting", revision: 5 })), wayId = "temporary:session", startFails = false) => {
    let route: unknown = null;
    let result: { answers: unknown[]; text: string; asks: boolean } | null = null;
    await withScreen({
      "/state": () => stateOf(route),
      "/ways": waysOf(listed),
      "/start": () => {
        route = { ...needsYou(asked), way: { id: wayId, kind: "session", lifetime: "session", words: { name: "Temporary address" }, provider: {} } };
        return startFails ? fail("internal_error") : ok(route);
      },
      "/answer": () => { const given = answer() as { ok: boolean; data?: unknown }; if (given.ok) route = given.data; return given as never; },
    }, async ({ calls, text, has, press, settle, container }) => {
      const button = container.querySelector<HTMLButtonElement>("button[aria-label='Turn on Temporary address']");
      assert.ok(button);
      await act(async () => button.click());
      await settle();
      if (startFails) await press("Check again");
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
      await settle();
      result = { answers: calls.filter((call) => call.url === "/answer").map((call) => call.body), text: text(), asks: has("Cancel") || has("Don’t allow") };
    });
    return result!;
  };
  const first = { kind: "approve" as const, reason: "first-time" as const, disclosures: facts, words: { ...confirm, help: null } };
  const yes = { stepId: "step_1", stepRevision: "rev_1", generation: 3, approve: true };
  const same = await run(first);
  assert.deepEqual(same.answers, [yes], "one press, one answer");
  assert.match(same.text, /Turning on/u);
  assert.equal(same.asks, false);

  const dearer = await run({ ...first, disclosures: changedDisclosures() });
  assert.deepEqual(dearer.answers, [], "a cost the list did not state is asked");
  assert.equal(dearer.asks, true);
  const reworded = await run({ ...first, words: { ...first.words, body: "Someone else can read it." } });
  assert.deepEqual(reworded.answers, []);
  const changed = await run({ ...first, reason: "changed" });
  assert.deepEqual(changed.answers, [], "a way that changed since it was approved is asked");
  const unstated = await run({ ...first, disclosures: null });
  assert.deepEqual(unstated.answers, []);

  const another = await run(first, undefined, "other:session");
  assert.deepEqual(another.answers, [], "another way is asked, even with the same words and facts");
  const notStarted = await run(first, undefined, undefined, true);
  assert.deepEqual(notStarted.answers, [], "a start that failed answers nothing that is started later");
  assert.equal(notStarted.asks, true);

  const failed = await run(first, () => fail("internal_error"));
  assert.deepEqual(failed.answers, [yes], "a failed answer is not sent again by itself");
  assert.equal(failed.asks, true, "the person can answer it");
});

test("a value step asks for its field, checks its format and answers value", async () => {
  const route = needsYou({ kind: "value", format: "domain", words: { title: "Name it", body: null, help: null, field: "Domain" }, link: "https://example.test/get" });
  const answers = await answered(route, async ({ type, press, has, text }) => {
    assert.match(text(), /Domain/u);
    assert.ok(document.querySelector('a[href="https://example.test/get"]'));
    assert.equal(has("Continue") && [...document.querySelectorAll("button")].find((node) => node.textContent === "Continue")?.hasAttribute("disabled"), true);
    await type(/Domain/u, "not a domain");
    assert.match(text(), /Something you entered isn’t valid/u);
    await type(/Domain/u, "my.example.test");
    await press("Continue");
  });
  assert.deepEqual(answers.map((call) => call.body), [{ stepId: "step_1", stepRevision: "rev_1", generation: 3, value: "my.example.test" }]);
});

test("a secret step takes a password field and answers secret; a blocked one says the store was unavailable", async () => {
  const route = needsYou({ kind: "secret", words: { title: "Token", body: null, help: null, field: "Agent token" }, blocked: "secret-store-unavailable" });
  const answers = await answered(route, async ({ type, press, text, container }) => {
    assert.match(text(), /password store/u);
    assert.equal(container.querySelector("input")?.getAttribute("type"), "password");
    await type(/Agent token/u, "x");
    await press("Save");
  });
  assert.deepEqual(answers.map((call) => call.body), [{ stepId: "step_1", stepRevision: "rev_1", generation: 3, secret: "x" }]);
});

test("a choice step answers the chosen value", async () => {
  const route = needsYou({ kind: "choice", words: { title: "Pick one", body: null, help: null }, options: [{ value: "a", label: "Option A" }, { value: "b", label: "Option B" }] });
  const answers = await answered(route, async ({ choose, press }) => {
    await choose("Option B");
    await press("Continue");
  });
  assert.deepEqual(answers.map((call) => call.body), [{ stepId: "step_1", stepRevision: "rev_1", generation: 3, choice: "b" }]);
});

test("an open step links out and is answered by Done", async () => {
  const route = needsYou({ kind: "open", words: { title: "Sign in", body: null, help: null }, link: "https://login.example.test/x" });
  const answers = await answered(route, async ({ press, text }) => {
    const page = document.querySelector('a[href="https://login.example.test/x"]');
    const done = [...document.querySelectorAll("button")].find((node) => node.textContent === "Done");
    assert.equal(page?.className, buttonClass({ tone: "filled" }), "opening the page comes first, so it is the main button");
    assert.equal(done?.dataset.tone, "outlined");
    assert.match(text(), /Open the page/u);
    await press("Done");
  });
  assert.deepEqual(answers.map((call) => call.body), [{ stepId: "step_1", stepRevision: "rev_1", generation: 3, approve: true }]);
});

test("an open step without a safe link explains the problem instead of offering Done", async () => {
  for (const link of [undefined, null, "http://example.test", "javascript:alert(1)", "https://name:pass@example.test"]) {
    const route = needsYou({ kind: "open", words: { title: "Sign in", body: null, help: null }, link: link as string | undefined });
    await withScreen({ "/state": stateOf(route) }, async ({ text, has, count }) => {
      assert.match(text(), /The page for this step is unavailable. Turn off remote access and try again./u);
      assert.equal(has("Done"), false);
      assert.ok(has("Turn off"));
      assert.equal(count("/answer"), 0);
    });
  }
});

const ownStep = (revision = 2) => needsYou({
  kind: "approve",
  words: { title: "Start the program", body: "Open it on this computer.", help: "When it is done, the next step comes by itself.", support: "Start it" },
  facts: [{ id: "action.command", label: "Command", value: "start --now", group: "g", affectsConsent: true, source: "action", asOf: null, known: true }],
}, revision);

test("a step the person does on their own shows its command to copy and is answered by Done", async () => {
  const answers = await answered(ownStep(), async ({ press, has, container }) => {
    const command = container.querySelector("[data-command]");
    assert.equal(command?.textContent, "start --now");
    assert.equal(command?.closest("[hidden]"), null, "the command is not folded away");
    assert.ok(container.querySelector("button[aria-label='Copy command']"));
    assert.ok(has("Turn off") && !has("Allow") && !has("Don’t allow"));
    await press("Done");
  });
  assert.deepEqual(answers.map((call) => call.body), [{ stepId: "step_1", stepRevision: "rev_1", generation: 3, approve: true }]);
});

test("Done too early says so when the same step is asked again; Done on a step that is over just shows the next one", async () => {
  let route: unknown = ownStep();
  let over = false;
  await withScreen({
    "/state": () => stateOf(route),
    "/answer": () => {
      if (over) return fail("step_changed");
      route = ownStep(4);
      return ok(snapshot({ intent: "on", status: "starting", revision: 3 }));
    },
  }, async ({ press, text }) => {
    assert.doesNotMatch(text(), /done yet/u);
    await press("Done");
    assert.match(text(), /Start the program/u);
    assert.match(text(), /DataConnect can’t see that this is done yet\./u);
    // It went on by itself just before the next press.
    over = true;
    route = needsYou({ kind: "open", id: "step_2", revision: "rev_2", words: { title: "Sign in", body: null, help: null }, link: "https://login.example.test/x" }, 6);
    await press("Done");
    assert.match(text(), /Sign in/u);
    assert.doesNotMatch(text(), /done yet|server words|Copy details for support/u);
  });
});

test("an address closed outside DataConnect asks again on the page, says why, and Turn on answers it", async () => {
  const route = needsYou({
    kind: "approve",
    reason: "approval-ended",
    disclosures: changedDisclosures(),
    words: { title: "Turn on a public address?", body: "DataConnect will get a public web address.", help: null, support: "Details" },
  });
  const answers: Call[] = [];
  await withScreen({
    "/state": stateOf(route, { stayOn: { state: "needs-you", reason: "approval-ended", routeId: null } }),
    "/answer": (call) => { answers.push(call); return ok(snapshot({ intent: "on", status: "starting", revision: 5 })); },
  }, async ({ text, press, has }) => {
    assert.match(text(), /Needs you/u);
    assert.equal(text().split("closed outside DataConnect").length, 2, "said once");
    assert.match(text(), /Turn on a public address\?/u);
    assert.ok(has("Cancel"));
    await press("Turn on");
  });
  assert.equal(answers[0]?.body?.approve, true);
});

test("with a setup before it, the way's own question is asked: the press in the list does not answer it", async () => {
  const confirm = { title: "Turn on a public address?", body: "DataConnect will get a public web address." };
  const facts = changedDisclosures();
  const listed = way("lasting:durable", "Lasting address", { steps: 3, disclosures: facts, words: { ...way("x", "Lasting address").words, confirm } });
  let route: unknown = null;
  await withScreen({
    "/state": () => stateOf(route),
    "/ways": waysOf(listed),
    "/start": () => { route = needsYou({ kind: "approve", reason: "first-time", disclosures: facts, words: { ...confirm, help: null } }); return ok(route); },
  }, async ({ container, count, has, settle }) => {
    await act(async () => container.querySelector<HTMLButtonElement>("button[aria-label='Turn on Lasting address']")!.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    await settle();
    assert.equal(count("/answer"), 0);
    assert.ok(has("Cancel"));
  });
});

test("a setup step that appears after the press ends it: the way's own question is asked later", async () => {
  const confirm = { title: "Turn on a public address?", body: "DataConnect will get a public web address." };
  const facts = changedDisclosures();
  // Listed as ready, so the press alone would answer the question.
  const listed = way("lasting:durable", "Lasting address", { steps: 1, disclosures: facts, words: { ...way("x", "Lasting address").words, confirm } });
  let route: unknown = null;
  await withScreen({
    "/state": () => stateOf(route),
    "/ways": waysOf(listed),
    "/start": () => { route = needsYou({ kind: "open", words: { title: "Sign in", body: null, help: null }, link: "https://login.example.test/" }); return ok(route); },
    "/answer": () => { route = needsYou({ kind: "approve", reason: "first-time", disclosures: facts, words: { ...confirm, help: null } }, 3); return ok(route); },
  }, async ({ container, count, has, press, settle, text }) => {
    await act(async () => container.querySelector<HTMLButtonElement>("button[aria-label='Turn on Lasting address']")!.click());
    assert.match(text(), /Sign in/u);
    await press("Done");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    await settle();
    assert.equal(count("/answer"), 1, "only Done was sent");
    assert.match(text(), /Turn on a public address\?/u);
    assert.ok(has("Cancel"));
  });
});

test("a wait step shows its words and takes no input", async () => {
  const route = needsYou({ kind: "wait", words: { title: "Checking", body: "Checking whether the last step finished.", help: null } });
  await withScreen({ "/state": stateOf(route) }, async ({ text, container, has }) => {
    assert.match(text(), /Checking whether the last step finished\./u);
    assert.equal(container.querySelector("input"), null);
    assert.ok(has("Turn off"));
    assert.ok(!has("Allow") && !has("Done") && !has("Continue"));
  });
});

test("an answer for a step that moved on is dropped and the page reads the state again, with no error", async () => {
  const route = needsYou({ kind: "approve", words: { title: "Old step", body: null, help: null } });
  let current: unknown = route;
  await withScreen(
    { "/state": () => stateOf(current), "/answer": () => { current = needsYou({ kind: "approve", words: { title: "New step", body: null, help: null } }, 3); return fail("step_changed"); } },
    async ({ press, text, count }) => {
      const before = count("/state");
      await press("Allow");
      assert.ok(count("/state") > before, "the state is read again");
      assert.match(text(), /New step/u);
      assert.doesNotMatch(text(), /Old step|server words|Copy details/u);
    }
  );
});

// --- On, down, stopping ---------------------------------------------------------------------------------

test("On shows the address with Copy, where it works from and when it was checked; Turn off sends one stop", async () => {
  let route: unknown = onAt("https://maple.example.test");
  const written: string[] = [];
  await withScreen(
    { "/state": () => stateOf(route), "/stop": () => { route = snapshot({ revision: 12 }); return ok(route); } },
    async ({ text, press, count, has }) => {
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async (value: string) => { written.push(value); } } } });
      assert.match(text(), /On · Works from the internet · checked/u);
      assert.ok(text().includes("https://maple.example.test"));
      assert.ok(document.querySelector(".rr-g-copy"));
      assert.match(text(), /On your phone, open this address in the browser and sign in with your DataConnect password\./u);
      assert.doesNotMatch(text(), /Choose a way/u);
      await press("Copy");
      assert.deepEqual(written, ["https://maple.example.test"]);
      assert.match(text(), /Copied/u);
      await press("Turn off");
      assert.equal(count("/stop"), 1);
      assert.match(text(), /Choose a way/u, "after the stop the page is Off and lists the ways again");
      assert.ok(has("Turn on"));
    }
  );
});

test("Turn off from the address this page was opened through asks first, and Cancel sends nothing", async () => {
  const route = onAt("https://maple.example.test");
  await withScreen({ "/state": stateOf(route), "/stop": ok(snapshot()) }, async ({ press, text, count }) => {
    await press("Turn off");
    assert.match(text(), /You’re using this address now\. Turning it off will close this page\./u);
    assert.equal(count("/stop"), 0);
    await press("Cancel");
    assert.equal(count("/stop"), 0);
    await press("Turn off");
    const confirm = [...document.querySelectorAll("[role=alertdialog] button")].find((node) => node.textContent === "Turn off") as HTMLElement | undefined;
    assert.ok(confirm);
    await act(async () => confirm.click());
    await act(async () => {});
    assert.equal(count("/stop"), 1);
  }, {}, "https://maple.example.test/settings/remote-access");
});

test("two fast clicks on Turn off send one stop", async () => {
  await withScreen({ "/state": stateOf(onAt("https://maple.example.test")), "/stop": () => new Promise<Result>(() => {}) }, async ({ count }) => {
    const button = [...document.querySelectorAll("button")].find((node) => node.textContent === "Turn off")!;
    await act(async () => { button.click(); button.click(); });
    assert.equal(count("/stop"), 1);
  });
});

test("down shows the library’s words and keeps Turn off", async () => {
  const route = snapshot({ intent: "on", status: "down", down: { since: null, cause: "sleep", retrying: true, words: "The computer slept. DataConnect is turning the address back on." } });
  await withScreen({ "/state": stateOf(route) }, async ({ text, has }) => {
    assert.match(text(), /The computer slept\. DataConnect is turning the address back on\./u);
    assert.ok(has("Turn off"));
    assert.equal(has("Turn on again"), false);
  });
});

test("when retries stop, Turn on again uses the current choice without turning it off first", async () => {
  let route = snapshot({
    down: { cause: "provider", retrying: false, since: null, words: "The service did not respond." },
    intent: "on", revision: 4, status: "down",
  });
  await withScreen({
    "/state": () => stateOf(route),
    "/start": () => { route = onAt("https://restored.example.test"); return ok(route); },
  }, async ({ calls, count, has, press, text }) => {
    assert.ok(has("Turn off"));
    await press("Turn on again");
    assert.deepEqual(calls.find((call) => call.url === "/start")?.body, { retryRevision: 4 });
    assert.equal(count("/stop"), 0);
    assert.match(text(), /restored\.example\.test/u);
  });
});

test("an unconfirmed cleanup keeps Turn off, says so once, and a refused stop keeps it", async () => {
  const route = snapshot({ status: "cleanup-unconfirmed", exposure: "unknown", cleanup: { state: "unconfirmed", next: null } });
  await withScreen({ "/state": stateOf(route), "/stop": fail("cleanup_debt") }, async ({ text, press, has }) => {
    assert.equal(text().split("We couldn’t confirm your address closed.").length - 1, 1);
    assert.ok(has("Turn off"));
    await press("Turn off");
    assert.ok(has("Turn off"), "the retry is still there after a refusal");
    assert.match(text(), /Needs you/u);
  });
});

test("stopping says Turning off and keeps Turn off", async () => {
  await withScreen({ "/state": stateOf(snapshot({ status: "stopping" })) }, async ({ text, has }) => {
    assert.match(text(), /Turning off/u);
    assert.ok(has("Turn off"));
  });
});

// --- Failures -------------------------------------------------------------------------------------------

test("a server that is still settling after start-up is a wait, not an error card", async () => {
  await withScreen({ "/state": stateOf(null), "/start": fail("busy") }, async ({ press, text }) => {
    const turnOn = [...document.querySelectorAll("button")].find((node) => node.textContent === "Turn on")!;
    await act(async () => turnOn.click());
    await act(async () => {});
    assert.match(text(), /DataConnect is still getting ready\. Try again in a moment\./u);
    assert.equal(document.querySelector("[role=alert]"), null);
    void press;
  });
});

test("a service that does not answer pauses the page without an error card; one that answers an error shows its words", async () => {
  await withScreen({ "/state": fail("service_unreachable") }, async ({ text }) => {
    assert.match(text(), /DataConnect can’t check remote access right now\. Quit DataConnect and open it again\. Changes are paused\./u);
  });
  await withScreen({ "/state": fail("host_policy_denied") }, async ({ text }) => {
    assert.match(text(), /This computer’s settings don’t allow remote access\./u);
  });
});

test("Troubleshooting reports an unavailable remote access check and labels the details", async () => {
  const statuses: string[] = [];
  await withScreen({
    "/state": fail("service_unreachable"),
    "/host-capabilities": ok({
      "host.platform": { known: true, value: "linux" },
      "runtime.session": { known: true, value: true },
      "unknown.capability": { known: true, value: true },
    }),
  }, async ({ text }) => {
    assert.deepEqual(statuses, ["checking", "unavailable"]);
    assert.match(text(), /DataConnect can’t check remote access right now/u);
    assert.match(text(), /Operating system: linux/u);
    assert.match(text(), /Can keep a temporary address while DataConnect runs: Yes/u);
    assert.match(text(), /Remote access host settings: Not known on this install/u);
    assert.doesNotMatch(text(), /host\.platform|unknown\.capability/u);
  }, { technical: true, onCheckStatus: (status: string) => statuses.push(status) });
});

test("Troubleshooting reports a failed details read even when the remote access state answers", async () => {
  const statuses: string[] = [];
  await withScreen({
    "/state": stateOf(null, { exposure: "unknown" }),
    "/host-settings": fail("service_unreachable"),
  }, async ({ text }) => {
    assert.deepEqual(statuses, ["checking", "unavailable"]);
    assert.match(text(), /DataConnect couldn’t read remote access details/u);
    assert.match(text(), /couldn’t confirm whether a remote access address is open/u);
    assert.match(text(), /Remote access host settings: Could not read/u);
    assert.match(text(), /Operating system: linux/u);
  }, { technical: true, onCheckStatus: (status: string) => statuses.push(status) });
});

test("Troubleshooting waits for the saved remote access address check and keeps polling after a failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const statuses: string[] = [];
  let response = stateOf(null, { stayOn: { state: "checking", routeId: null } });
  await withScreen({ "/state": () => response }, async ({ container, settle, text }) => {
    assert.deepEqual(statuses, ["checking"]);
    assert.match(text(), /Checking remote access/u);
    response = stateOf(null, { exposure: "unknown", exposurePending: true, stayOn: { state: "off", routeId: null } });
    await act(async () => t.mock.timers.tick(5000));
    await settle();
    assert.deepEqual(statuses, ["checking"]);
    assert.doesNotMatch(text(), /couldn’t confirm/u);
    response = stateOf(snapshot({ intent: "on", status: "starting" }), {
      exposure: "unknown", stayOn: { state: "returning", routeId: null },
    });
    await act(async () => t.mock.timers.tick(5000));
    await settle();
    assert.deepEqual(statuses, ["checking"]);
    response = fail("service_unreachable");
    await act(async () => t.mock.timers.tick(2000));
    await settle();
    assert.deepEqual(statuses, ["checking", "unavailable"]);
    response = stateOf(null, { exposure: "unknown", stayOn: { state: "off", routeId: null } });
    await act(async () => t.mock.timers.tick(2000));
    await settle();
    assert.deepEqual(statuses, ["checking", "unavailable"]);
    assert.match(text(), /couldn’t confirm whether a remote access address is open/u);
    assert.equal(container.querySelector('a[href="/settings/remote-access"]')?.textContent, "Open Remote access");
    response = stateOf(null, { exposure: "none" });
    await act(async () => t.mock.timers.tick(5000));
    await settle();
    assert.deepEqual(statuses, ["checking", "unavailable", "complete"]);
    assert.doesNotMatch(text(), /Checking remote access|can’t check remote access/u);
  }, { technical: true, onCheckStatus: (status: string) => statuses.push(status) });
});

test("Troubleshooting waits while an earlier remote address is being removed", async () => {
  const statuses: string[] = [];
  const interrupted = snapshot({
    intent: "on", status: "down",
    down: { cause: "network", retrying: true, since: null, words: "The previous address stopped working." },
    cleanup: { state: "unconfirmed", next: { retrying: true, words: "Checking again." } },
  });
  await withScreen({
    "/state": stateOf(interrupted, { exposure: "published", stayOn: { state: "returning", routeId: null } }),
  }, async ({ text }) => {
    assert.deepEqual(statuses, ["checking"]);
    assert.match(text(), /Checking remote access/u);
  }, { technical: true, onCheckStatus: (status: string) => statuses.push(status) });
});

test("a start the server refuses shows its words and the page stays Off", async () => {
  await withScreen({ "/state": stateOf(null), "/start": fail("owner_password_required") }, async ({ text }) => {
    const turnOn = [...document.querySelectorAll("button")].find((node) => node.textContent === "Turn on")!;
    await act(async () => turnOn.click());
    await act(async () => {});
    assert.match(text(), /Choose a password first so only you can sign in\./u);
    assert.match(text(), /Choose a way/u);
  });
});

// --- Same-Wi-Fi pause, host settings, files -------------------------------------------------------------

test("a paused same-Wi-Fi setting says so and Turn off writes the revision-checked off setting", async () => {
  const host = { known: true, value: { revision: "r1", mode: "lan", lanPaused: { reason: "no_network" }, password: { known: true, value: true }, port: { known: true, value: null }, target: { known: true, value: "x" } } };
  await withScreen({ "/state": stateOf(null), "/host-settings": (call) => (call.body ? ok({ ...host.value, mode: "off", lanPaused: undefined }) : ok(host)) }, async ({ calls, press, text }) => {
    assert.match(text(), /Paused/u);
    await press("Turn off");
    assert.deepEqual(calls.find((call) => call.url === "/host-settings" && call.body)?.body, { expectedRevision: "r1", mode: "off", port: null, acknowledgeDisconnect: true });
  });
});

test("a saved same-Wi-Fi setting that is no longer offered says so, and Turn off removes it", async () => {
  let saved: Record<string, unknown> = { revision: "r1", mode: "lan", lanPaused: "retired", password: { known: true, value: true }, port: { known: true, value: null }, target: { known: true, value: "x" } };
  const answer = (call: { body?: unknown }) => {
    if (!call.body) return ok({ known: true, value: saved });
    saved = { ...saved, mode: "off", lanPaused: undefined };
    return ok(saved);
  };
  await withScreen({ "/state": stateOf(null), "/host-settings": answer }, async ({ press, text }) => {
    assert.match(text(), /“Same Wi-Fi only” is no longer available/u);
    assert.doesNotMatch(text(), /Paused|turns back on by itself/u);
    await press("Turn off");
    assert.doesNotMatch(text(), /Same Wi-Fi only/u);
  });
});

test("remote access settings that can't be read say so, and Turn off replaces them", async () => {
  let saved: Record<string, unknown> = { revision: "r1", mode: "route", unreadable: true, password: { known: true, value: true }, port: { known: true, value: null }, target: { known: true, value: "x" } };
  const answer = (call: { body?: unknown }) => {
    if (!call.body) return ok({ known: true, value: saved });
    saved = { ...saved, mode: "off", unreadable: undefined };
    return ok(saved);
  };
  await withScreen({ "/state": stateOf(null), "/host-settings": answer }, async ({ calls, press, text }) => {
    assert.match(text(), /DataConnect couldn’t read its remote access settings\s*An address you set up earlier may still be on\./u);
    assert.doesNotMatch(text(), /\bOff\b/u, "an older tunnel can run on settings only this page can't read");
    await press("Turn off");
    assert.deepEqual(calls.find((call) => call.url === "/host-settings" && call.body)?.body, { expectedRevision: "r1", mode: "off", port: null, acknowledgeDisconnect: true });
    assert.doesNotMatch(text(), /couldn’t read its remote access settings/u);
    assert.match(text(), /\bOff\b/u);
  });
});

test("the technical page saves a port after asking, and shows the remote access folder", async () => {
  const host = { known: true, value: { revision: "r1", mode: "lan", password: { known: true, value: true }, port: { known: true, value: 7662 }, target: { known: true, value: "10.0.0.2:7662" } } };
  await withScreen(
    { "/state": stateOf(null), "/host-settings": (call) => (call.body ? ok({ ...host.value, port: { known: true, value: 7700 } }) : ok(host)), "/state-paths": ok({ home: "/home/me/.remote-access", conflict: null }) },
    async ({ calls, press, type, text, container }) => {
      assert.match(text(), /Remote access files:/u);
      container.querySelector("details")?.setAttribute("open", "");
      await type(/Port/u, "7700");
      await press("Save port");
      assert.match(text(), /will stop existing remote access addresses/u);
      assert.equal(calls.filter((call) => call.url === "/host-settings" && call.body).length, 0);
      await press("Save port");
      assert.deepEqual(calls.find((call) => call.url === "/host-settings" && call.body)?.body, { expectedRevision: "r1", mode: "lan", port: 7700, acknowledgeDisconnect: true });
    },
    { technical: true }
  );
});

test("an unsafe folder error offers the permissions repair", async () => {
  await withScreen({ "/state": fail("unsafe_state_path") }, async ({ text }) => {
    assert.match(text(), /A DataConnect folder can be changed by other accounts on this computer\./u);
  });
});
