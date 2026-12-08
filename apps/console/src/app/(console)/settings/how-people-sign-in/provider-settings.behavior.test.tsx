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
const discoveryFailure = /address didn’t answer/;
const inviteOnly = /Only people you invite can join/;
async function withSettings(
  respond: (path: string, request: RequestInit) => Response,
  check: (root: HTMLElement, dom: JSDOM) => void | Promise<void>,
  query = "",
  hasPassword = true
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
      return Promise.resolve(respond(path, init));
    },
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const container = dom.window.document.querySelector<HTMLElement>("#root");
  assert.ok(container);
  const root = createRoot(container);
  try {
    const testResult = new URL(dom.window.location.href).searchParams.get("test") ?? undefined;
    await act(async () => root.render(<ProviderSettings hasPassword={hasPassword} testResult={testResult} />));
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

test("turns on a verified draft and reloads the invite-only status", async () => {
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
      assert.match(container.querySelector('[aria-label="Who gets in"]')?.textContent ?? "", inviteOnly);
    }
  );
});

test("an enabled service keeps its settings behind a named button, with no Check button", async () => {
  await withSettings(
    (path, init) => {
      assert.equal(path, configPath);
      assert.equal(init.method ?? "GET", "GET");
      return Response.json({ active, callback, csrfToken: "fixture", draft: null });
    },
    async (container) => {
      assert.match(container.textContent ?? "", /Pocket ID is on\./);
      assert.match(container.textContent ?? "", inviteOnly);
      const change = button(container, "Change Pocket ID settings");
      assert.equal(change.getAttribute("aria-expanded"), "false");
      const settings = container.querySelector("#provider-issuer")?.closest("[hidden]");
      assert.ok(settings, "the settings are in the page but hidden");
      await act(async () => change.click());
      assert.equal(change.getAttribute("aria-expanded"), "true");
      assert.equal(settings.hasAttribute("hidden"), false);
      const labels = Array.from(container.querySelectorAll("button")).map((candidate) => candidate.textContent);
      assert.ok(!labels.includes("Check"));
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
      assert.match(container.querySelector('[aria-label="Who gets in"]')?.textContent ?? "", /Pocket ID is on\./);
      assert.doesNotMatch(container.textContent ?? "", /Reload|It may have been saved/);
    }
  );
});

test("turning the provider off names anyone left with no way in and keeps the button off", async () => {
  let posted = false;
  await withSettings(
    (path) => {
      if (path === configPath) {
        return Response.json({ active, callback, csrfToken: "csrf", draft: null, providerOnlyPeople: ["Jo Rivera"] });
      }
      posted = true;
      return new Response(null, { status: 204 });
    },
    async (container) => {
      await act(async () => button(container, "Turn off Pocket ID").click());
      assert.match(container.textContent ?? "", dependentPerson);
      assert.match(container.textContent ?? "", /each of these people needs to add a password or be removed/);
      assert.equal(container.querySelector("#provider-off-password"), null, "nothing to confirm while it cannot go ahead");
      assert.equal(button(container, "Turn off Pocket ID").disabled, true);
      await act(async () => button(container, "Turn off Pocket ID").click());
      assert.equal(posted, false);
    }
  );
});

test("turns the provider off after the confirm, with the admin's password", async () => {
  let off = false;
  await withSettings(
    (path, init) => {
      if (path === configPath) {
        return Response.json({
          active: off ? null : active,
          callback,
          csrfToken: "csrf",
          draft: null,
          providerOnlyPeople: [],
        });
      }
      assert.equal(path, "/owner/provider/disable");
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(String(init.body)), { revision: active.revision, currentPassword: "the admin password" });
      off = true;
      return new Response(null, { status: 204 });
    },
    async (container) => {
      await act(async () => button(container, "Turn off Pocket ID").click());
      assert.match(container.textContent ?? "", /Turn off Pocket ID\? People who use it will sign in with their passwords\./);
      await act(async () => button(container, "Turn off Pocket ID").click());
      assert.equal(off, false, "an empty password sends nothing");
      password(container).value = "the admin password";
      await act(async () => button(container, "Turn off Pocket ID").click());
      assert.equal(off, true);
      assert.equal(container.querySelector('[aria-label="Who gets in"]'), null, "the page shows it as off");
    }
  );
});

test("cancelling the confirm sends nothing and keeps the provider on", async () => {
  let posted = false;
  await withSettings(
    (path) => {
      if (path === configPath) {
        return Response.json({ active, callback, csrfToken: "csrf", draft: null, providerOnlyPeople: [] });
      }
      posted = true;
      return new Response(null, { status: 204 });
    },
    async (container) => {
      await act(async () => button(container, "Turn off Pocket ID").click());
      await act(async () => button(container, "Cancel").click());
      assert.equal(posted, false);
      assert.equal(container.querySelector("#provider-off-password"), null);
      assert.ok(container.querySelector('[aria-label="Who gets in"]'), "still on");
    }
  );
});

test("a person who joined while the page was open still blocks turning it off", async () => {
  let loads = 0;
  await withSettings(
    (path) => {
      if (path === configPath) {
        loads += 1;
        return Response.json({
          active,
          callback,
          csrfToken: "csrf",
          draft: null,
          providerOnlyPeople: loads === 1 ? [] : ["Jo Rivera"],
        });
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
      assert.ok(container.querySelector('[aria-label="Who gets in"]'), "still on");
    }
  );
});
