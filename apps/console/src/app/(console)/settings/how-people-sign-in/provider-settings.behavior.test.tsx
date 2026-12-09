// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ProviderSettings } from "./provider-settings.tsx";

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
function whoCanJoinAnswer() {
  return Response.json({
    revision: "active", label: "Pocket ID", rule: { kind: "invite" }, groupsClaim: "groups", groupsSent: "unknown",
    seenGroups: [], turnedAway: [], notLetBack: [],
  });
}
/** A request that never answers: it ends only when the page gives up on it. */
const stalled = Symbol("stalled");
/** A request whose headers arrive (as a failure) but whose body never does, and which ignores being aborted. */
const stalledBody = Symbol("stalled body");
/** A connection that breaks before any answer: fetch itself rejects. */
const broken = Symbol("broken");
type Answer = Response | typeof stalled | typeof stalledBody | typeof broken;

async function withSettings(
  respond: (path: string, request: RequestInit) => Answer,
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
      // "Who can join" reads its own route; it has its own tests (who-can-join.behavior.test.tsx).
      const answer = path.startsWith("/owner/provider/admission") ? whoCanJoinAnswer() : respond(path, init);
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

/** A button of the sign-in settings themselves; "Who can join" has its own Save and its own tests. */
function button(container: HTMLElement, label: string) {
  const element = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === label && !candidate.closest('[aria-label="Who can join"]')
  );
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

test("turns on a verified draft and shows who can join", async () => {
  const draft = { ...active, revision: "draft", tested: true };
  let enabled = false;
  await withSettings(
    (path, init) => {
      if (path === configPath) {
        return Response.json({
          active: enabled ? draft : null,
          callback,
          csrfToken: "csrf",
          draft: enabled ? null : draft,
        });
      }
      assert.equal(path, "/owner/provider/enable");
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(String(init.body)), { revision: draft.revision });
      enabled = true;
      return new Response(null, { status: 204 });
    },
    async (container) => {
      await act(async () => button(container, "Turn on Pocket ID").click());
      assert.equal(enabled, true);
      assert.match(container.textContent ?? "", /Pocket ID is on\./);
      assert.ok(container.querySelector('[aria-label="Who can join"]'), "who can join is shown once the service is on");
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
    }
  );
  // Once the provider has a name, the instruction uses it.
  await withSettings(
    () => Response.json({ active: null, callback, csrfToken: "csrf", draft: { ...active, label: "Keycloak" } }),
    (container) => {
      assert.match(container.textContent ?? "", /Return address · copy this into Keycloak/);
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
      const where = [...container.querySelectorAll("a")].find((link) => link.textContent === "Password and sign-in");
      assert.equal(where?.getAttribute("href"), "/settings/sign-in#owner-password", "the page says where a password is added");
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
      assert.match(container.textContent ?? "", /Return address|Provider address|Set up/i);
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
      assert.match(container.textContent ?? "", /Check the provider address, Client ID and name on the button/);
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

test("turned on, but the settings could not be read back: it still says it is on, through a second failure, until a read works", async () => {
  let reads = 0;
  await withSettings(
    (path) => {
      if (path === "/owner/provider/enable") return new Response(null, { status: 204 });
      reads += 1;
      if (reads === 1) return Response.json({ active: null, callback, csrfToken: "csrf", draft: { ...active, tested: true } });
      return reads <= 3 ? new Response("down", { status: 503 }) : Response.json({ active, callback, csrfToken: "csrf", draft: null });
    },
    async (container) => {
      await act(async () => button(container, "Turn on Pocket ID").click());
      const note = () => container.querySelector('[role="alert"]')?.textContent ?? "";
      assert.match(note(), /is on, but the settings couldn’t be reloaded/);
      assert.equal(container.querySelectorAll("button").length, 1, "only Try again, no form");
      await act(async () => button(container, "Try again").click());
      assert.match(note(), /is on, but the settings couldn’t be reloaded/, "a second failed read keeps what is known");
      assert.doesNotMatch(note(), /Couldn’t load the sign-in settings/);
      await act(async () => button(container, "Try again").click());
      assert.equal(container.querySelector('[role="alert"]'), null);
      assert.ok(container.querySelector('[aria-label="Turn off"]'), "a read that works shows the settings");
    },
    "?test=success"
  );
});

test("turned off, but the settings could not be read back: it still says it is off until a read works", async () => {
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
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /is off, but the settings couldn’t be reloaded/);
      await act(async () => button(container, "Try again").click());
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

/** The folded setup form: the Change button that names it, and the part of the page it shows or hides. */
function setupFold(container: HTMLElement) {
  const change = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === "Change Pocket ID settings");
  const fold = change?.getAttribute("aria-controls") ? container.querySelector(`[id="${change.getAttribute("aria-controls")}"]`) : null;
  return { change, fold };
}

test("while the service is on, the setup form is one folded line; the return address is inside the fold", async () => {
  await withSettings(
    () => Response.json({ active, callback, csrfToken: "csrf", draft: null, providerOnlyPeople: [] }),
    async (container) => {
      const { change, fold } = setupFold(container);
      assert.ok(change, "one button, named for the service");
      assert.ok(fold);
      assert.equal(change.getAttribute("aria-expanded"), "false", "closed until opened");
      assert.equal(fold.hasAttribute("hidden"), true);
      assert.ok(fold.querySelector("#provider-issuer"), "the form is inside it");
      assert.match(fold.textContent ?? "", /Return address/, "the return address is inside it");
      assert.equal(container.querySelector("h2"), null, "no second heading over the form");
      const outside = (container.textContent ?? "").replace(fold.textContent ?? "", "");
      assert.doesNotMatch(outside, /Return address|Provider address|Client ID/);
      await act(async () => change.click());
      assert.equal(change.getAttribute("aria-expanded"), "true");
      assert.equal(fold.hasAttribute("hidden"), false, "pressing the button opens it");
    }
  );
});

test("before the service is on, the setup form is open, with the return address at the top", async () => {
  await withSettings(
    () => Response.json({ active: null, callback, csrfToken: "csrf", draft: null }),
    (container) => {
      assert.equal([...container.querySelectorAll("button")].some((candidate) => candidate.textContent?.startsWith("Change")), false);
      assert.match(container.textContent ?? "", /Return address/);
      assert.ok(container.querySelector("#provider-issuer"));
    }
  );
});

test("the fold opens by itself when there is a test result to act on", async () => {
  await withSettings(
    () => Response.json({ active, callback, csrfToken: "csrf", draft: { ...active, revision: "r2", tested: true }, providerOnlyPeople: [] }),
    (container) => {
      const { change, fold } = setupFold(container);
      assert.ok(change);
      assert.ok(fold);
      assert.equal(change.getAttribute("aria-expanded"), "true");
      assert.equal(fold.hasAttribute("hidden"), false);
    },
    "?test=success"
  );
});
