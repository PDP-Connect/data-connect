// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import { JSDOM } from "jsdom";
import React, { act } from "react";

// The page links to Remote access; the router behind a real link is not part of what these tests read.
mock.module("next/link", { defaultExport: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> });

const settingsPath = "/settings/how-people-sign-in";
const configPath = "/owner/provider/config";
const callback = "https://console.example.test/owner/provider/callback";
const active = {
  issuer: "https://id.example.test",
  clientId: "dataconnect",
  label: "Pocket ID",
  hasClientSecret: false,
  revision: "active",
  tested: false,
};

const testPassed = /Test sign-in passed/;
const dependentPerson = /Jo Rivera signs in only with Pocket ID/;
const dependencyRefusal = /needs to add a password or be removed/;
/** What is said when a change may or may not have been saved: no instruction to reload the page. */
const unconfirmed = "Couldn’t confirm the change. It may have been saved.";
const discoveryFailure = /address didn’t answer/;
/** "Who can join" (R26) has its own tests (who-can-join.behavior.test.tsx); here its read stays unanswered, so it shows only this. */
const whoCanJoinLoading = /Loading who can join…/;
/** A request that never answers: it ends only when the page gives up on it. */
const stalled = Symbol("stalled");
/** A request whose headers arrive (as a failure) but whose body never does, and which ignores being aborted. */
const stalledBody = Symbol("stalled body");
/** A connection that breaks before any answer: fetch itself rejects. */
const broken = Symbol("broken");
type Answer = Response | typeof stalled | typeof stalledBody | typeof broken;

async function withSettings(
  respond: (path: string, request: RequestInit) => Answer | Promise<Response>,
  check: (root: HTMLElement, dom: JSDOM) => void | Promise<void>,
  query = "",
  hasPassword = true,
  deadlineMs?: number
) {
  const dom = new JSDOM('<div id="root"></div>', { url: `https://console.example.test${settingsPath}${query}` });
  const globals = {
    React,
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (path: string, init: RequestInit) => {
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.cache, "no-store");
      if (path.startsWith("/owner/provider/admission")) return new Promise<Response>(() => {});
      const answer = respond(path, init);
      if (answer === stalledBody) {
        return Promise.resolve(new Response(new ReadableStream({ start() {} }), { status: 500 }));
      }
      if (answer === broken) {
        return Promise.reject(new TypeError("Failed to fetch (secret internal detail)"));
      }
      if (answer === stalled) {
        return new Promise((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
        );
      }
      return Promise.resolve(answer);
    },
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const container = dom.window.document.querySelector<HTMLElement>("#root");
  assert.ok(container);
  // Loaded after the page globals exist, or React decides this environment cannot deliver typing events.
  const { createRoot } = await import("react-dom/client");
  const { ProviderSettings } = await import("./provider-settings.tsx");
  const root = createRoot(container);
  try {
    const testResult = new URL(dom.window.location.href).searchParams.get("test") ?? undefined;
    await act(async () => root.render(<ProviderSettings deadlineMs={deadlineMs} hasPassword={hasPassword} testResult={testResult} />));
    await check(container, dom);
  } finally {
    await act(async () => root.unmount());
    for (const key of Object.keys(globals)) {
      if (previous[key]) {
        Object.defineProperty(globalThis, key, previous[key]);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
    dom.window.close();
  }
}

function password(container: HTMLElement) {
  const input = container.querySelector<HTMLInputElement>("#provider-off-password");
  assert.ok(input, "Expected the password field");
  return input;
}

function button(container: HTMLElement, label: string) {
  const element = Array.from(container.querySelectorAll("button")).find((candidate) => candidate.textContent === label);
  assert.ok(element, `Expected the ${label} button`);
  return element;
}

test("offers the configured address when the sign-in settings are open at a different address", async () => {
  const configuredOrigin = "https://home.example.test:8443";
  await withSettings(
    (path) => {
      assert.equal(path, configPath);
      return Response.json(
        { error: { code: "provider_origin_mismatch", configured_origin: configuredOrigin } },
        { status: 400 }
      );
    },
    (container) => {
      const alert = container.querySelector('[role="alert"]');
      assert.equal(alert?.textContent, `Open DataConnect at ${configuredOrigin} to manage the sign-in service.`);
      const link = alert?.querySelector("a");
      assert.equal(link?.textContent, configuredOrigin);
      assert.equal(link?.getAttribute("href"), `${configuredOrigin}${settingsPath}`);
    }
  );
});

test("before the administrator names a sign-in service, the page names none", async () => {
  await withSettings(
    () => Response.json({ active: null, callback, csrfToken: "csrf", draft: null }),
    (container) => {
      const words = container.textContent ?? "";
      assert.match(words, /copy this into your sign-in service/);
      assert.equal(button(container, "Turn on your sign-in service").disabled, true);
      assert.equal(container.querySelector<HTMLInputElement>("#provider-label")?.value, "");
      // Product names the page used to offer, as an address hint and as the pre-filled button name.
      assert.doesNotMatch(words, /Pocket ID|Authentik|Authelia|Keycloak/);
    }
  );
});

test("stages the draft and uses a new browser CSRF token in the native test form", async () => {
  let draft: typeof active | null = null;
  const actions: string[] = [];
  await withSettings(
    (path, init) => {
      actions.push(`${init.method ?? "GET"} ${path}`);
      assert.equal(path, configPath);
      if (init.method === "POST") {
        assert.deepEqual(JSON.parse(String(init.body)), {
          issuer: active.issuer,
          clientId: active.clientId,
          label: active.label,
          clientSecret: "synthetic app secret",
        });
        draft = { ...active, revision: "saved-draft", hasClientSecret: true };
        return Response.json({ revision: draft.revision }, { status: 201 });
      }
      return Response.json({
        active,
        callback,
        csrfToken: draft ? "fresh-csrf" : "initial-csrf",
        draft,
        canConfirmWithProvider: true,
      });
    },
    async (container, dom) => {
      assert.equal(button(container, "Save").disabled, true);
      const appSecret = container.querySelector<HTMLInputElement>('input[name="clientSecret"]');
      assert.ok(appSecret);
      appSecret.value = "synthetic app secret";
      await act(async () => button(container, "Test sign-in").click());
      assert.deepEqual(actions, [`GET ${configPath}`, `POST ${configPath}`, `GET ${configPath}`]);
      const proof = container.querySelector("form");
      assert.ok(proof);
      assert.equal(proof.getAttribute("action"), "/owner/provider/test");
      assert.equal(proof.method, "post");
      assert.equal(container.querySelector("details"), null, "confirmation replaces the settings disclosure");
      assert.ok(!Array.from(container.querySelectorAll("button")).some(candidate => candidate.textContent === "Save"));
      assert.deepEqual(
        Array.from(proof.querySelectorAll("option"), (option) => option.value),
        ["password", "provider"]
      );
      assert.deepEqual(Object.fromEntries(new dom.window.FormData(proof)), {
        revision: "saved-draft",
        _csrf: "fresh-csrf",
        currentPassword: "",
      });
    }
  );
});

test("a browser success hint cannot enable a draft the server has not verified", async () => {
  await withSettings(
    () => Response.json({ active: null, callback, csrfToken: "csrf", draft: active }),
    (container) => {
      assert.equal(button(container, "Turn on Pocket ID").disabled, true);
      assert.doesNotMatch(container.textContent ?? "", testPassed);
    },
    "?test=success"
  );
});

test("blocks Save when a changed registration has known dependent people", async () => {
  const tested = { ...active, issuer: "https://new-id.example.test", revision: "tested-draft", tested: true };
  await withSettings(
    (path, init) => {
      assert.equal(path, configPath);
      assert.equal(init.method, undefined);
      return Response.json({ active, callback, csrfToken: "csrf", draft: tested, providerOnlyPeople: ["Jo Rivera"] });
    },
    (container) => {
      assert.match(container.textContent ?? "", dependentPerson);
      assert.match(container.querySelector('[role="status"]')?.textContent ?? "", testPassed);
      assert.equal(button(container, "Save").disabled, true);
    },
    "?test=success"
  );
});

test("allows a label-only change when people depend on this provider", async () => {
  const tested = { ...active, label: "Home ID", revision: "tested-draft", tested: true };
  await withSettings(
    () => Response.json({ active, callback, csrfToken: "csrf", draft: tested, providerOnlyPeople: ["Jo Rivera"] }),
    (container) => {
      assert.equal(button(container, "Save").disabled, false);
      assert.doesNotMatch(container.textContent ?? "", dependentPerson);
    }
  );
});

test("handles a provider-only dependency added after the settings loaded", async () => {
  const tested = { ...active, clientId: "new-app", revision: "tested-draft", tested: true };
  await withSettings(
    (path, init) => {
      if (path === configPath) {
        return Response.json({ active, callback, csrfToken: "csrf", draft: tested, providerOnlyPeople: [] });
      }
      assert.equal(path, "/owner/provider/enable");
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(String(init.body)), { revision: tested.revision });
      return Response.json({ error: { code: "provider_only_people" } }, { status: 409 });
    },
    async (container) => {
      assert.equal(button(container, "Save").disabled, false);
      await act(async () => button(container, "Save").click());
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", dependencyRefusal);
    },
    "?test=success"
  );
});

test("preserves the saved draft after a callback failure and clears the outcome when trying again", async () => {
  await withSettings(
    () => Response.json({ active: null, callback, csrfToken: "csrf", draft: active }),
    async (container, dom) => {
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", discoveryFailure);
      assert.equal(whyDisabled(container, dom, "Turn on Pocket ID"), "Test sign-in must pass before you can save.");
      assert.equal(container.querySelector<HTMLInputElement>("#provider-issuer")?.value, active.issuer);
      assert.equal(container.querySelector<HTMLInputElement>("#provider-client-id")?.value, active.clientId);
      assert.equal(container.querySelector<HTMLInputElement>("#provider-client-secret")?.value, "");
      await act(async () => button(container, "Test sign-in").click());
      assert.equal(dom.window.location.search, "?keep=1");
      assert.equal(container.querySelector("form")?.getAttribute("action"), "/owner/provider/test");
    },
    "?test=provider_discovery_failed&keep=1"
  );
});

test("a failed test with no way to test again shows the password prerequisite once", async () => {
  await withSettings(
    () => Response.json({ active: null, callback, csrfToken: "csrf", draft: active }),
    (container) => {
      assert.equal(button(container, "Test sign-in").disabled, true);
      assert.match(container.textContent ?? "", /Set a password before testing these sign-in settings\./);
      assert.equal(button(container, "Turn on Pocket ID").getAttribute("aria-describedby"), null);
    },
    "?test=provider_discovery_failed",
    false
  );
});

test("confirms with the current provider for an admin without a password", async () => {
  const draft = { ...active, revision: "draft" };
  await withSettings(
    (path, init) => {
      assert.equal(path, configPath);
      assert.equal(init.method, undefined);
      return Response.json({ active, callback, csrfToken: "csrf", draft, canConfirmWithProvider: true });
    },
    async (container, dom) => {
      await act(async () => button(container, "Test sign-in").click());
      const form = container.querySelector("form");
      assert.ok(form);
      assert.equal(form.getAttribute("action"), "/owner/provider/test");
      assert.deepEqual(Object.fromEntries(new dom.window.FormData(form)), {
        revision: "draft",
        _csrf: "csrf",
        proofMethod: "provider",
      });
      assert.equal(button(container, "Continue").disabled, false);
    },
    "",
    false
  );
});

for (const canConfirmWithProvider of [false, undefined]) {
  test(`offers only password proof when provider confirmation is ${canConfirmWithProvider === false ? "denied" : "unknown"}`, async () => {
    const draft = { ...active, revision: "draft" };
    await withSettings(
      () => Response.json({ active, callback, csrfToken: "csrf", draft, canConfirmWithProvider }),
      async (container, dom) => {
        await act(async () => button(container, "Test sign-in").click());
        const form = container.querySelector("form");
        assert.ok(form);
        assert.equal(form.getAttribute("action"), "/owner/provider/test");
        assert.equal(form.querySelector("select"), null);
        assert.deepEqual(Object.fromEntries(new dom.window.FormData(form)), {
          revision: "draft",
          _csrf: "csrf",
          currentPassword: "",
        });
      }
    );
  });
}

test("does not offer testing to an admin with neither current confirmation method", async () => {
  await withSettings(
    () => Response.json({ active, callback, csrfToken: "csrf", draft: null, canConfirmWithProvider: false }),
    (container) => {
      assert.equal(button(container, "Test sign-in").disabled, true);
    },
    "",
    false
  );
});

for (const scenario of [
  { name: "turning on a verified draft here", action: "Turn on Pocket ID", open: false },
  { name: "testing a draft that another tab already turned on", action: "Test sign-in", open: true },
]) {
  test(`the settings fold is ${scenario.open ? "open" : "closed"} after ${scenario.name}`, async () => {
    const draft = { ...active, revision: "draft", tested: true };
    let enabled = false;
    let reads = 0;
    let writes = 0;
    await withSettings(
      (path, init) => {
        if (init.method !== "POST") {
          assert.equal(path, configPath);
          reads += 1;
          return Response.json({
            active: enabled ? draft : null,
            callback,
            csrfToken: "csrf",
            draft: enabled ? null : draft,
          });
        }
        assert.equal(path, "/owner/provider/enable");
        assert.deepEqual(JSON.parse(String(init.body)), { revision: draft.revision });
        writes += 1;
        enabled = true;
        return new Response(null, { status: 204 });
      },
      async (container) => {
        assert.equal(container.querySelector("details"), null);
        if (scenario.action === "Test sign-in") enabled = true;
        await act(async () => button(container, scenario.action).click());
        assert.equal(reads, 2);
        assert.equal(writes, scenario.action === "Test sign-in" ? 0 : 1);
        assert.match(container.textContent ?? "", /Pocket ID is on\./);
        assert.match(container.textContent ?? "", whoCanJoinLoading);
        const fold = container.querySelector("details");
        assert.ok(fold);
        assert.equal(fold.open, scenario.open);
        if (scenario.open) {
          assert.match(
            fold.querySelector('[role="alert"]')?.textContent ?? "",
            /The sign-in service settings changed/
          );
        }
      }
    );
  });
}

test("an enabled service shows its settings in a closed, named fold with no Check button", async () => {
  await withSettings(
    (path, init) => {
      assert.equal(path, configPath);
      assert.equal(init.method ?? "GET", "GET");
      return Response.json({ active, callback, csrfToken: "fixture", draft: null });
    },
    async (container) => {
      assert.match(container.textContent ?? "", /Pocket ID is on\./);
      assert.match(container.textContent ?? "", whoCanJoinLoading);
      const fold = container.querySelector("details");
      assert.ok(fold);
      assert.equal(fold.open, false);
      assert.equal(fold.querySelector("summary")?.textContent, "Change Pocket ID settings");
      assert.ok(fold.querySelector("#provider-issuer"));
      const labels = Array.from(container.querySelectorAll("button")).map((candidate) => candidate.textContent);
      assert.ok(!labels.includes("Check"));
      assert.ok(!labels.includes("Continue"), "the confirmation action is not on the settings screen");
      assert.doesNotMatch(container.textContent ?? "", /Reload/);
    }
  );
});

test("an unconfirmed turn-on offers only Check, which reads the saved settings again", async () => {
  const draft = { ...active, revision: "draft", tested: true };
  let reads = 0;
  await withSettings(
    (path) => {
      if (path === configPath) {
        reads += 1;
        return Response.json(
          reads === 1
            ? { active: null, callback, csrfToken: "csrf", draft }
            : { active: draft, callback, csrfToken: "csrf", draft: null }
        );
      }
      assert.equal(path, "/owner/provider/enable");
      throw new TypeError("network down");
    },
    async (container) => {
      await act(async () => button(container, "Turn on Pocket ID").click());
      assert.match(container.textContent ?? "", /Couldn’t confirm the change\. It may have been saved\./);
      assert.equal(container.querySelector("form"), null);
      assert.deepEqual(
        Array.from(container.querySelectorAll("button")).map((candidate) => candidate.textContent),
        ["Check"]
      );
      assert.doesNotMatch(container.textContent ?? "", /Reload/);
      await act(async () => button(container, "Check").click());
      assert.equal(reads, 2);
      assert.match(container.textContent ?? "", /Pocket ID is on\./);
      assert.equal(container.querySelector("details")?.open, false);
      assert.doesNotMatch(container.textContent ?? "", /Reload|It may have been saved/);
    }
  );
});

test("an enabled service opens its fold when a passed test returns, with the result and Save inside", async () => {
  const tested = { ...active, label: "Home ID", revision: "tested-draft", tested: true };
  await withSettings(
    () => Response.json({ active, callback, csrfToken: "csrf", draft: tested }),
    (container) => {
      const fold = container.querySelector("details");
      assert.ok(fold);
      assert.equal(fold.open, true);
      assert.match(fold.querySelector('[role="status"]')?.textContent ?? "", testPassed);
      assert.equal(button(container, "Save").disabled, false);
    },
    "?test=success"
  );
});

for (const [result, reason] of [
  ["provider_discovery_failed", discoveryFailure],
  ["stale_provider_config", /The sign-in service settings changed since this page opened\. Open them again, then test\./],
] as const) {
  test(`an enabled service opens its fold and explains a returned ${result} test`, async () => {
    await withSettings(
      () => Response.json({ active, callback, csrfToken: "csrf", draft: null }),
      (container) => {
        const fold = container.querySelector("details");
        assert.ok(fold);
        assert.equal(fold.open, true);
        assert.match(fold.querySelector('[role="alert"]')?.textContent ?? "", reason);
      },
      `?test=${result}`
    );
  });
}

test("a draft save that gets no answer offers only Check, which reads the saved settings again", async () => {
  let reads = 0;
  await withSettings(
    (path, init) => {
      assert.equal(path, configPath);
      if (init.method === "POST") {
        throw new TypeError("network down");
      }
      reads += 1;
      if (reads === 2) {
        throw new TypeError("still unreachable");
      }
      return Response.json({ active, callback, csrfToken: "csrf", draft: null });
    },
    async (container) => {
      await act(async () => button(container, "Test sign-in").click());
      assert.match(container.textContent ?? "", /Couldn’t confirm the change\. It may have been saved\./);
      assert.deepEqual(
        Array.from(container.querySelectorAll("button")).map((candidate) => candidate.textContent),
        ["Check"]
      );
      await act(async () => button(container, "Check").click());
      assert.equal(reads, 2);
      assert.match(container.textContent ?? "", /It may have been saved/, "a Check that gets no answer keeps the message");
      assert.deepEqual(
        Array.from(container.querySelectorAll("button")).map((candidate) => candidate.textContent),
        ["Check"]
      );
      await act(async () => button(container, "Check").click());
      assert.equal(reads, 3);
      assert.doesNotMatch(container.textContent ?? "", /It may have been saved/);
    }
  );
});

test("a saved draft whose read-back gets no answer offers only Check, which reads without saving again", async () => {
  const saved = { ...active, label: "Home ID", revision: "saved-draft" };
  let reads = 0;
  let writes = 0;
  await withSettings(
    (path, init) => {
      assert.equal(path, configPath);
      if (init.method === "POST") {
        writes += 1;
        return Response.json({ revision: saved.revision }, { status: 201 });
      }
      reads += 1;
      if (reads === 2) {
        throw new TypeError("network down");
      }
      return Response.json({ active, callback, csrfToken: "csrf", draft: reads === 1 ? null : saved });
    },
    async (container) => {
      await act(async () => button(container, "Test sign-in").click());
      assert.equal(writes, 1);
      assert.match(container.textContent ?? "", /It may have been saved/);
      assert.deepEqual(
        Array.from(container.querySelectorAll("button")).map((candidate) => candidate.textContent),
        ["Check"]
      );
      await act(async () => button(container, "Check").click());
      assert.equal(writes, 1, "Check only reads");
      assert.equal(reads, 3);
    }
  );
});

async function setValue(dom: JSDOM, input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
  assert.ok(setter);
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  await settle();
}

// The browser reports a fold toggle in a later task.
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

async function toggleFold(container: HTMLElement) {
  const summary = container.querySelector("summary");
  assert.ok(summary);
  await act(async () => summary.click());
  await settle();
}

test("an enabled service's fold stays open when an edit is undone", async () => {
  const warning = /Changing the sign-in service address or Client ID can affect how people sign in/;
  await withSettings(
    () => Response.json({ active, callback, csrfToken: "csrf", draft: null }),
    async (container, dom) => {
      const fold = container.querySelector("details");
      assert.ok(fold);
      assert.equal(fold.open, false);
      await toggleFold(container);
      assert.equal(fold.open, true);
      const input = container.querySelector<HTMLInputElement>("#provider-issuer");
      assert.ok(input);
      await setValue(dom, input, "https://new-id.example.test");
      assert.match(fold.textContent ?? "", warning);
      assert.equal(fold.open, true);
      await setValue(dom, input, active.issuer);
      assert.doesNotMatch(fold.textContent ?? "", warning);
      assert.equal(fold.open, true, "undoing the edit does not close the form the person is using");
    }
  );
});

test("an enabled service's fold stays open after the confirmation screen is cancelled", async () => {
  const draft = { ...active, revision: "draft" };
  await withSettings(
    () => Response.json({ active, callback, csrfToken: "csrf", draft }),
    async (container) => {
      await toggleFold(container);
      await act(async () => button(container, "Test sign-in").click());
      assert.equal(container.querySelector("details"), null);
      await act(async () => button(container, "Cancel").click());
      assert.equal(container.querySelector("details")?.open, true);
    }
  );
});

for (const toggleOrder of ["before refusal", "before refusal commits", "after refusal"] as const) {
  test(`a refusal opens the closed fold when the toggle notification arrives ${toggleOrder}`, async () => {
    let refuse: (response: Response) => void = () => undefined;
    let writes = 0;
    await withSettings(
      (path, init) =>
        init.method === "POST"
          ? new Promise<Response>((resolve) => {
              writes += 1;
              refuse = resolve;
            })
          : Response.json({ active, callback, csrfToken: "csrf", draft: null }),
      async (container, dom) => {
        const fold = container.querySelector("details");
        assert.ok(fold);
        await toggleFold(container);
        const startTest = button(container, "Test sign-in");
        await act(async () => startTest.click());
        assert.equal(startTest.disabled, true);
        await act(async () => startTest.click());
        assert.equal(writes, 1, "a second click while saving does not send another write");
        const close = () => {
          fold.open = false;
          fold.dispatchEvent(new dom.window.Event("toggle"));
        };
        if (toggleOrder === "before refusal") {
          await act(async () => close());
          assert.equal(fold.open, false);
        }
        await act(async () => {
          if (toggleOrder === "after refusal") fold.open = false;
          refuse(ownerError("invalid_provider_config", 400));
          if (toggleOrder === "before refusal commits") {
            // The write continuation queues the refusal while this act holds the React commit.
            await setImmediate();
            assert.equal(fold.querySelector('[role="alert"]'), null);
            close();
          }
        });
        assert.equal(fold.open, true);
        if (toggleOrder === "after refusal") {
          await act(async () => fold.dispatchEvent(new dom.window.Event("toggle")));
        }
        await settle();
        assert.equal(fold.open, true);
        assert.match(fold.querySelector('[role="alert"]')?.textContent ?? "", /Check the sign-in service address/);
        await toggleFold(container);
        assert.equal(fold.open, false, "a new user toggle can close the refusal");
      }
    );
  });
}

const checkOnly = (container: HTMLElement) => {
  assert.match(container.textContent ?? "", /Couldn’t confirm the change\. It may have been saved\./);
  assert.equal(container.querySelector("form"), null);
  assert.deepEqual(
    Array.from(container.querySelectorAll("button")).map((candidate) => candidate.textContent),
    ["Check"]
  );
};

const testedDraft = { ...active, revision: "draft", tested: true };
const ownerError = (code: string, status: number) => Response.json({ error: { code } }, { status });
const writeCases = [
  { name: "acknowledged", response: acknowledged },
  {
    name: "refused",
    response: (enable: boolean) =>
      enable ? ownerError("provider_only_people", 409) : ownerError("invalid_provider_config", 400),
  },
  {
    name: "refusal from the other write route",
    response: (enable: boolean) =>
      enable ? ownerError("invalid_provider_config", 400) : ownerError("provider_only_people", 409),
  },
  { name: "network rejection", response: () => Promise.reject(new TypeError("network down")) },
  { name: "empty 502", response: () => new Response(null, { status: 502 }) },
  { name: "proxy 502 envelope", response: () => ownerError("reference_unreachable", 502) },
  { name: "HTML 504", response: () => new Response("<html>bad gateway</html>", { status: 504 }) },
  { name: "500 with an owner refusal code", response: () => ownerError("provider_origin_mismatch", 500) },
  { name: "uncoded 400", response: () => Response.json({ error: {} }, { status: 400 }) },
  { name: "unrecognized 400 envelope", response: () => ownerError("unexpected_error", 400) },
  { name: "empty 201", response: () => new Response(null, { status: 201 }) },
  { name: "HTML 201", response: () => new Response("<html>error</html>", { status: 201 }) },
  { name: "unreadable JSON 201", response: () => new Response("{", { status: 201 }) },
  { name: "201 without a revision", response: () => Response.json({}, { status: 201 }) },
  { name: "wrong success status", response: (enable: boolean) => acknowledged(!enable) },
  { name: "failed read-back", response: acknowledged, failRead: true },
] as const;

function acknowledged(enable: boolean) {
  return enable
    ? new Response(null, { status: 204 })
    : Response.json({ revision: testedDraft.revision }, { status: 201 });
}

for (const enable of [false, true]) {
  const writePath = enable ? "/owner/provider/enable" : configPath;
  for (const writeCase of writeCases) {
    test(`${writePath} handles ${writeCase.name}`, async () => {
      let reads = 0;
      let writes = 0;
      await withSettings(
        (path, init) => {
          if (init.method === "POST") {
            assert.equal(path, writePath);
            writes += 1;
            return writeCase.response(enable);
          }
          assert.equal(path, configPath);
          reads += 1;
          if (reads > 1 && "failRead" in writeCase) throw new TypeError("read-back failed");
          return Response.json({
            active: enable ? (reads > 1 ? { ...testedDraft, tested: false } : null) : active,
            callback,
            csrfToken: "csrf",
            draft: enable === (reads === 1) ? testedDraft : null,
          });
        },
        async (container) => {
          if (!enable) await toggleFold(container);
          await act(async () => button(container, enable ? "Turn on Pocket ID" : "Test sign-in").click());
          assert.equal(writes, 1);
          if (writeCase.name === "acknowledged") {
            assert.equal(reads, 2);
            if (enable) {
              assert.match(container.textContent ?? "", /Pocket ID is on\./);
              assert.equal(container.querySelector("details")?.open, false);
            } else {
              assert.equal(container.querySelector("form")?.getAttribute("action"), "/owner/provider/test");
            }
          } else if (writeCase.name === "refused") {
            assert.equal(reads, 1);
            assert.match(
              container.querySelector('[role="alert"]')?.textContent ?? "",
              enable ? dependencyRefusal : /Check the sign-in service address/
            );
            assert.ok(container.querySelector("form"));
          } else {
            assert.equal(reads, "failRead" in writeCase ? 2 : 1);
            checkOnly(container);
          }
        }
      );
    });
  }
}

for (const status of [409, 400]) {
  test(`saving active service settings handles a ${status} stale reply`, async () => {
    const draft = { ...testedDraft, label: "Home ID" };
    let reads = 0;
    let writes = 0;
    await withSettings(
      (path, init) => {
        if (init.method === "POST") {
          assert.equal(path, "/owner/provider/enable");
          assert.deepEqual(JSON.parse(String(init.body)), { revision: draft.revision });
          writes += 1;
          return ownerError("stale", status);
        }
        assert.equal(path, configPath);
        reads += 1;
        return Response.json({
          active: reads === 1 ? active : draft,
          callback,
          csrfToken: "csrf",
          draft: reads === 1 ? draft : null,
        });
      },
      async (container) => {
        const save = button(container, "Save");
        assert.equal(save.disabled, false);
        await act(async () => save.click());
        assert.equal(writes, 1);
        assert.equal(reads, 1);
        if (status === 409) {
          assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /Test sign-in has expired/);
          assert.equal(button(container, "Save").disabled, true);
        } else {
          checkOnly(container);
          await act(async () => button(container, "Check").click());
          assert.equal(reads, 2);
          assert.equal(writes, 1, "Check only reads");
          assert.match(container.textContent ?? "", /Home ID is on\./);
          assert.doesNotMatch(container.textContent ?? "", /It may have been saved/);
        }
      }
    );
  });
}

test("a turn-on that succeeded but whose read-back fails offers only Check, which shows the service is on", async () => {
  const draft = { ...active, revision: "draft", tested: true };
  let reads = 0;
  await withSettings(
    (path) => {
      if (path !== configPath) {
        return new Response(null, { status: 204 });
      }
      reads += 1;
      if (reads === 2) {
        throw new TypeError("network down");
      }
      return Response.json(
        reads === 1
          ? { active: null, callback, csrfToken: "csrf", draft }
          : { active: draft, callback, csrfToken: "csrf", draft: null }
      );
    },
    async (container) => {
      await act(async () => button(container, "Turn on Pocket ID").click());
      checkOnly(container);
      await act(async () => button(container, "Check").click());
      assert.match(container.textContent ?? "", /Pocket ID is on\./);
      assert.equal(container.querySelector("details")?.open, false);
    }
  );
});

test("uses the provider's own words for its fields, and names the provider only once it has a name", async () => {
  await withSettings(
    () => Response.json({ active: null, callback, csrfToken: "csrf", draft: null }),
    async (container) => {
      const text = container.textContent ?? "";
      assert.match(text, /Client ID/);
      assert.match(text, /Client secret/);
      assert.doesNotMatch(text, /App ID|App secret|app secret/);
      assert.match(text, /Return address · copy this into your sign-in service/);
      const name = container.querySelector<HTMLInputElement>("#provider-label");
      assert.ok(name);
      assert.equal(name.value, "", "the name is typed, not pre-filled");
      assert.equal(name.hasAttribute("placeholder"), false);
      // No raw placeholder and no straight quotes: before a name is typed it says "the name you type" (sweep row 13).
      assert.match(text, /People see this on the sign-in page, as “Continue with the name you type”\./, "the help quotes the sign-in page's button");
      assert.doesNotMatch(text, /<name>|"Continue with/);
      assert.doesNotMatch(text, /Pocket ID|Authentik|Authelia|Keycloak/, "no product is named until the administrator names one");
      assert.ok(button(container, "Turn on your sign-in service"));
    }
  );
  // Once the provider has a name, the instruction uses it.
  await withSettings(
    () => Response.json({ active: null, callback, csrfToken: "csrf", draft: { ...active, label: "Keycloak" } }),
    (container) => {
      assert.match(container.textContent ?? "", /Return address · copy this into Keycloak/);
      assert.match(container.textContent ?? "", /as “Continue with Keycloak”\./, "once a name is typed the help shows it");
      assert.ok(button(container, "Turn on Keycloak"));
    }
  );
});

test("never shows a loopback address as the return address", async () => {
  await withSettings(
    () =>
      Response.json({ active: null, callback: "http://127.0.0.1:4000/owner/provider/callback", csrfToken: "csrf", draft: null }),
    (container) => {
      const text = container.textContent ?? "";
      assert.doesNotMatch(text, /127\.0\.0\.1/);
      assert.match(text, /no address people can reach it at/);
      assert.equal(container.querySelector('a[href="/settings/remote-access"]')?.textContent, "Set one in Remote access.");
      assert.equal(container.querySelector('[aria-label="Return address"], input[readonly]'), null);
    }
  );
});

test("turning the provider off names anyone left with no way in and keeps the button off", async () => {
  let posted = false;
  await withSettings(
    (path) => {
      if (path === configPath) return Response.json({ active, callback, csrfToken: "csrf", draft: null, providerOnlyPeople: ["Jo Rivera"] });
      posted = true;
      return new Response(null, { status: 204 });
    },
    async (container) => {
      await act(async () => button(container, "Turn off Pocket ID").click());
      assert.match(container.textContent ?? "", dependentPerson);
      assert.match(container.textContent ?? "", /each of these people needs to add a password or be removed/);
      const where = [...container.querySelectorAll("a")].find((link) => link.textContent === "My sign-in");
      assert.equal(where?.getAttribute("href"), "/settings/password-and-sign-in#owner-password", "the page says where a password is added");
      assert.equal(container.querySelector("#provider-off-password"), null, "nothing to confirm while it cannot go ahead");
      assert.equal(button(container, "Turn off Pocket ID").disabled, true);
      await act(async () => button(container, "Turn off Pocket ID").click());
      assert.equal(posted, false);
    }
  );
});

test("turns the provider off once nobody is left with no way in", async () => {
  let off = false;
  await withSettings(
    (path, init) => {
      if (path === configPath) return Response.json({ active: off ? null : active, callback, csrfToken: "csrf", draft: null, providerOnlyPeople: [] });
      assert.equal(path, "/owner/provider/disable");
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(String(init.body)), { revision: active.revision, currentPassword: "the admin password" });
      off = true;
      return new Response(null, { status: 204 });
    },
    async (container) => {
      await act(async () => button(container, "Turn off Pocket ID").click());
      assert.match(container.textContent ?? "", /People who use it will sign in with their passwords/);
      await act(async () => button(container, "Turn off Pocket ID").click());
      assert.equal(off, false, "an empty password sends nothing");
      password(container).value = "the admin password";
      await act(async () => button(container, "Turn off Pocket ID").click());
      assert.equal(off, true);
      assert.equal(container.querySelector('[aria-label="Turn off"]'), null, "the page shows it as off");
    }
  );
});

test("a person who joined while the page was open still blocks turning it off", async () => {
  let loads = 0;
  await withSettings(
    (path) => {
      if (path === configPath) {
        loads += 1;
        return Response.json({ active, callback, csrfToken: "csrf", draft: null, providerOnlyPeople: loads === 1 ? [] : ["Jo Rivera"] });
      }
      return Response.json({ error: { code: "provider_only_people" } }, { status: 409 });
    },
    async (container) => {
      await act(async () => button(container, "Turn off Pocket ID").click());
      password(container).value = "the admin password";
      await act(async () => button(container, "Turn off Pocket ID").click());
      assert.match(container.textContent ?? "", dependentPerson);
      assert.match(container.textContent ?? "", /Each of them needs to add a password or be removed first/);
      assert.equal(button(container, "Turn off Pocket ID").disabled, true);
    }
  );
});

test("a wrong password leaves the provider on and says so", async () => {
  await withSettings(
    (path) =>
      path === configPath
        ? Response.json({ active, callback, csrfToken: "csrf", draft: null, providerOnlyPeople: [] })
        : Response.json({ error: { code: "provider_link_password_required" } }, { status: 401 }),
    async (container) => {
      await act(async () => button(container, "Turn off Pocket ID").click());
      password(container).value = "a guess";
      await act(async () => button(container, "Turn off Pocket ID").click());
      assert.match(container.textContent ?? "", /That password didn’t match/);
      assert.ok(container.querySelector('[aria-label="Turn off"]'), "still on");
    }
  );
});

test("a first load that never answers ends in an error with Try again, and Try again works", async () => {
  let loads = 0;
  await withSettings(
    () => {
      loads += 1;
      return loads === 1 ? stalled : Response.json({ active: null, callback, csrfToken: "csrf", draft: null });
    },
    async (container) => {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 120)));
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /Couldn’t load the sign-in settings/);
      await act(async () => button(container, "Try again").click());
      assert.equal(container.querySelector('[role="alert"]'), null);
      assert.match(container.textContent ?? "", /Return address|Sign-in service address|Set up/i);
    },
    "",
    true,
    40
  );
});

test("a first load whose body never arrives also ends in an error with Try again", async () => {
  await withSettings(
    () => stalledBody,
    async (container) => {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 120)));
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /Couldn’t load the sign-in settings/);
      assert.ok(button(container, "Try again"));
    },
    "",
    true,
    40
  );
});

test("turning the service on, with no answer, ends in a reload-first state instead of a stuck page", async () => {
  await withSettings(
    (path) =>
      path === "/owner/provider/enable"
        ? stalled
        : Response.json({ active: null, callback, csrfToken: "csrf", draft: { ...active, tested: true } }),
    async (container) => {
      await act(async () => button(container, "Turn on Pocket ID").click());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 120)));
      assert.equal(container.querySelector('[role="alert"]')?.textContent, unconfirmed);
      assert.ok(button(container, "Check"), "reading the saved settings again is one press away");
    },
    "?test=success",
    true,
    40
  );
});

test("turning the service off, with a body that never arrives, ends in a reload-first state", async () => {
  await withSettings(
    (path) =>
      path === "/owner/provider/disable"
        ? stalledBody
        : Response.json({ active, callback, csrfToken: "csrf", draft: null, providerOnlyPeople: [] }),
    async (container) => {
      await act(async () => button(container, "Turn off Pocket ID").click());
      password(container).value = "the admin password";
      await act(async () => button(container, "Turn off Pocket ID").click());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 120)));
      assert.equal(container.querySelector('[role="alert"]')?.textContent, unconfirmed);
      assert.ok(button(container, "Check"));
    },
    "",
    true,
    40
  );
});

test("an unreachable return address is not offered, whatever form it is written in", async () => {
  for (const address of [
    "http://0.0.0.0:4000/owner/provider/callback",
    "http://[::ffff:127.0.0.1]:4000/owner/provider/callback",
    "http://[::1]:4000/owner/provider/callback",
    "http://[::]:4000/owner/provider/callback",
    "http://dataconnect.localhost:4000/owner/provider/callback",
    "http://localhost.:4000/owner/provider/callback",
    "http://127.1.2.3:4000/owner/provider/callback",
  ]) {
    await withSettings(
      () => Response.json({ active: null, callback: address, csrfToken: "csrf", draft: null }),
      (container) => {
        assert.match(container.textContent ?? "", /no address people can reach it at/, address);
        assert.equal(container.querySelector("input[readonly]"), null, address);
      }
    );
  }
  // A real address is still offered.
  await withSettings(
    () => Response.json({ active: null, callback: "https://dc.example.test/owner/provider/callback", csrfToken: "csrf", draft: null }),
    (container) => assert.doesNotMatch(container.textContent ?? "", /no address people can reach it at/)
  );
});

/** The page the admin starts from when setting up: saved settings, no draft yet, a secret typed in. */
async function startTest(container: HTMLElement) {
  const appSecret = container.querySelector<HTMLInputElement>('input[name="clientSecret"]');
  assert.ok(appSecret);
  appSecret.value = "synthetic app secret";
  await act(async () => button(container, "Test sign-in").click());
}

const setupPage = { active: null, callback, csrfToken: "csrf", draft: { ...active, hasClientSecret: false, tested: false } };

test("a draft save whose connection breaks may have been saved: no raw error, no more writes, Try again reads it", async () => {
  const writes: string[] = [];
  let reads = 0;
  await withSettings(
    (path, init) => {
      if (init.method === "POST") {
        writes.push(path);
        return broken;
      }
      reads += 1;
      return Response.json(reads === 1 ? { ...setupPage, draft: null, active } : { ...setupPage, draft: { ...active, revision: "saved-draft" } });
    },
    async (container) => {
      await startTest(container);
      const text = container.textContent ?? "";
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /may have been saved/);
      assert.doesNotMatch(text, /Failed to fetch|secret internal detail/, "the raw exception is not shown");
      assert.equal(container.querySelector("form"), null, "nothing can be written until the settings are read again");
      assert.deepEqual(writes, ["/owner/provider/config"]);
      assert.equal(container.querySelector('[role="alert"]')?.textContent, unconfirmed);
      assert.doesNotMatch(container.textContent ?? "", /reload/i, "it does not send the person off to reload the page");
      await act(async () => button(container, "Check").click());
      assert.ok(button(container, "Test sign-in"), "after a fresh read the form is back");
      assert.deepEqual(writes, ["/owner/provider/config"], "reading is not writing");
    }
  );
});

test("a draft that was saved, then could not be read back, leaves no stale draft to act on", async () => {
  const writes: string[] = [];
  let reads = 0;
  await withSettings(
    (path, init) => {
      if (init.method === "POST") {
        writes.push(path);
        return Response.json({ revision: "saved-draft" }, { status: 201 });
      }
      reads += 1;
      return reads === 1 ? Response.json({ ...setupPage, draft: null, active }) : stalled;
    },
    async (container) => {
      await startTest(container);
      await act(async () => new Promise((resolve) => setTimeout(resolve, 120)));
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /may have been saved/);
      assert.equal(container.querySelector("form"), null, "the old page, with its stale draft, is gone");
      assert.equal(container.querySelectorAll("button").length, 1, "only Check");
      assert.ok(button(container, "Check"));
      assert.deepEqual(writes, ["/owner/provider/config"]);
    },
    "",
    true,
    40
  );
});

test("a draft save the server refuses shows the refusal and leaves the form to fix", async () => {
  await withSettings(
    (path, init) =>
      init.method === "POST"
        ? Response.json({ error: { code: "invalid_provider_config" } }, { status: 400 })
        : Response.json({ ...setupPage, draft: null, active }),
    async (container) => {
      await startTest(container);
      assert.match(container.textContent ?? "", /Check the sign-in service address, Client ID and name on the button/);
      assert.ok(button(container, "Test sign-in"), "the form is still there");
    }
  );
});

test("turning the service on over a broken connection may have worked: reload first, no form", async () => {
  await withSettings(
    (path) =>
      path === "/owner/provider/enable"
        ? broken
        : Response.json({ active: null, callback, csrfToken: "csrf", draft: { ...active, tested: true } }),
    async (container) => {
      await act(async () => button(container, "Turn on Pocket ID").click());
      assert.equal(container.querySelector('[role="alert"]')?.textContent, unconfirmed);
      assert.doesNotMatch(container.textContent ?? "", /Failed to fetch/);
      assert.equal(container.querySelector("form"), null);
    },
    "?test=success"
  );
});

test("a turn-off whose read-back never answers offers only Check, which shows the service is off", async () => {
  let reads = 0;
  await withSettings(
    (path) => {
      if (path === "/owner/provider/disable") return new Response(null, { status: 204 });
      reads += 1;
      if (reads === 1) return Response.json({ active, callback, csrfToken: "csrf", draft: null, providerOnlyPeople: [] });
      return reads === 2 ? stalled : Response.json({ active: null, callback, csrfToken: "csrf", draft: null });
    },
    async (container) => {
      await act(async () => button(container, "Turn off Pocket ID").click());
      password(container).value = "the admin password";
      await act(async () => button(container, "Turn off Pocket ID").click());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 120)));
      checkOnly(container);
      await act(async () => button(container, "Check").click());
      assert.equal(container.querySelector('[role="alert"]'), null);
      assert.equal(container.querySelector('[aria-label="Turn off"]'), null, "the page shows it as off");
    },
    "",
    true,
    40
  );
});

test("Check re-reads the saved state in place: a failed check keeps the note, a good one shows the page as it is", async () => {
  let reads = 0;
  await withSettings(
    (path) => {
      if (path === "/owner/provider/enable") return broken;
      reads += 1;
      if (reads === 1) return Response.json({ active: null, callback, csrfToken: "csrf", draft: { ...active, tested: true } });
      // The change was in fact saved: the second good read shows the service on.
      return reads === 2 ? new Response("down", { status: 503 }) : Response.json({ active, callback, csrfToken: "csrf", draft: null });
    },
    async (container, dom) => {
      const before = dom.window.document;
      await act(async () => button(container, "Turn on Pocket ID").click());
      const note = () => container.querySelector('[role="alert"]')?.textContent;
      assert.equal(note(), unconfirmed);
      await act(async () => button(container, "Check").click());
      assert.equal(note(), unconfirmed, "a check that cannot read leaves what is known, and Check to press again");
      assert.ok(button(container, "Check"));
      await act(async () => button(container, "Check").click());
      assert.equal(container.querySelector('[role="alert"]'), null);
      assert.ok(container.querySelector('[aria-label="Turn off"]'), "the page now shows the service on");
      assert.equal(dom.window.document, before, "the page was not reloaded");
    },
    "?test=success"
  );
});

test("a Check that never answers ends at Check again, and the next Check works", async () => {
  let reads = 0;
  await withSettings(
    (path) => {
      if (path === "/owner/provider/enable") return broken;
      reads += 1;
      if (reads === 1) return Response.json({ active: null, callback, csrfToken: "csrf", draft: { ...active, tested: true } });
      return reads === 2 ? stalled : Response.json({ active, callback, csrfToken: "csrf", draft: null });
    },
    async (container) => {
      await act(async () => button(container, "Turn on Pocket ID").click());
      checkOnly(container);
      await act(async () => button(container, "Check").click());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 40)));
      checkOnly(container);
      await act(async () => button(container, "Check").click());
      assert.ok(container.querySelector('[aria-label="Turn off"]'), "a read that works shows the service on");
    },
    "?test=success",
    true,
    10
  );
});

test("while the service is on, the return address and the whole form are inside the fold, under no second heading", async () => {
  await withSettings(
    () => Response.json({ active, callback, csrfToken: "csrf", draft: null, providerOnlyPeople: [] }),
    (container) => {
      const fold = container.querySelector("details");
      assert.ok(fold);
      assert.match(fold.textContent ?? "", /Return address/);
      assert.equal(container.querySelector("h2"), null, "no second heading over the form");
      const outside = (container.textContent ?? "").replace(fold.textContent ?? "", "");
      assert.doesNotMatch(outside, /Return address|Sign-in service address|Client ID/);
    }
  );
});

test("a service that is on, on a server with no address people can reach, does not just say it is on", async () => {
  await withSettings(
    () => Response.json({ active, callback: "http://127.0.0.1:4000/owner/provider/callback", csrfToken: "csrf", draft: null, providerOnlyPeople: [] }),
    (container) => {
      const text = container.textContent ?? "";
      assert.doesNotMatch(text, /Pocket ID is on\./, "it is not left saying only that it is on, beside a missing address");
      assert.match(text, /Pocket ID is on, but this server has no address people can reach it at yet, so no one can sign in with it from another device\. Set one in Remote access\./);
      assert.equal(container.querySelectorAll('a[href="/settings/remote-access"]').length, 1, "the way to fix it is said once");
    }
  );
  // With an address people can reach, it is simply on.
  await withSettings(
    () => Response.json({ active, callback, csrfToken: "csrf", draft: null, providerOnlyPeople: [] }),
    (container) => assert.doesNotMatch(container.textContent ?? "", /no address people can reach/)
  );
});

test("before the service is on, the setup form is open, with the return address at the top", async () => {
  await withSettings(
    () => Response.json({ active: null, callback, csrfToken: "csrf", draft: null }),
    (container) => {
      assert.equal(container.querySelector("details"), null, "no fold before the service is on");
      assert.match(container.textContent ?? "", /Return address/);
      assert.ok(container.querySelector("#provider-issuer"));
    }
  );
});

// Sweep D row 154: a greyed save button says, beside it, what turns it on.
function whyDisabled(container: HTMLElement, dom: JSDOM, label: string) {
  const target = button(container, label);
  assert.equal(target.disabled, true, `${label} is greyed`);
  const id = target.getAttribute("aria-describedby");
  assert.ok(id, `${label} points at its reason`);
  const reason = dom.window.document.getElementById(id);
  assert.ok(reason, "the reason is on the page");
  assert.equal(reason.children.length, 0, "one plain line");
  return reason.textContent;
}

test("a greyed Turn on names the empty boxes, then asks for the test, then goes quiet", async () => {
  await withSettings(
    () => Response.json({ active: null, callback, csrfToken: "csrf", draft: null }),
    async (container, dom) => {
      assert.equal(whyDisabled(container, dom, "Test sign-in"), "Fill in the address, the client ID and the name first.");
      assert.equal(whyDisabled(container, dom, "Turn on your sign-in service"), "Fill in the address, the client ID and the name first.");
      await setValue(dom, container.querySelector<HTMLInputElement>("#provider-label")!, "Pocket ID");
      assert.equal(whyDisabled(container, dom, "Turn on Pocket ID"), "Fill in the sign-in service address and the client ID first.");
      await setValue(dom, container.querySelector<HTMLInputElement>("#provider-issuer")!, "https://id.example.test");
      assert.equal(whyDisabled(container, dom, "Turn on Pocket ID"), "Fill in the client ID first.");
      await setValue(dom, container.querySelector<HTMLInputElement>("#provider-label")!, "  ");
      assert.equal(whyDisabled(container, dom, "Turn on your sign-in service"), "Fill in the client ID and the name on the button first.");
      await setValue(dom, container.querySelector<HTMLInputElement>("#provider-issuer")!, "");
      await setValue(dom, container.querySelector<HTMLInputElement>("#provider-label")!, "");
      assert.equal(whyDisabled(container, dom, "Turn on your sign-in service"), "Fill in the address, the client ID and the name first.");
      await setValue(dom, container.querySelector<HTMLInputElement>("#provider-issuer")!, "https://id.example.test");
      await setValue(dom, container.querySelector<HTMLInputElement>("#provider-client-id")!, "dataconnect");
      await setValue(dom, container.querySelector<HTMLInputElement>("#provider-label")!, "Pocket ID");
      assert.equal(button(container, "Test sign-in").disabled, false);
      assert.equal(whyDisabled(container, dom, "Turn on Pocket ID"), "Run Test sign-in first.");
    }
  );
});

test("a greyed Save for a changed registration says who has to be dealt with first", async () => {
  const tested = { ...active, issuer: "https://new-id.example.test", revision: "tested-draft", tested: true };
  await withSettings(
    () => Response.json({ active, callback, csrfToken: "csrf", draft: tested, providerOnlyPeople: ["Jo Rivera"] }),
    (container, dom) => {
      assert.equal(whyDisabled(container, dom, "Save"), "Give these people a password, or remove them, first.");
    },
    "?test=success"
  );
});

test("a usable Turn on has no reason beside it", async () => {
  const tested = { ...active, revision: "tested-draft", tested: true };
  await withSettings(
    () => Response.json({ active: null, callback, csrfToken: "csrf", draft: tested }),
    (container) => {
      assert.equal(button(container, "Turn on Pocket ID").disabled, false);
      assert.equal(button(container, "Turn on Pocket ID").getAttribute("aria-describedby"), null);
    },
    "?test=success"
  );
});
