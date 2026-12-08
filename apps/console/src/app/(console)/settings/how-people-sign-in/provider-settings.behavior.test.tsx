// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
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
  respond: (path: string, request: RequestInit) => Response | Promise<Response>,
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
  // Loaded after the page globals exist, or React decides this environment cannot deliver typing events.
  const { createRoot } = await import("react-dom/client");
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

test("an enabled service shows its settings in a closed, named fold with no Check button", async () => {
  await withSettings(
    (path, init) => {
      assert.equal(path, configPath);
      assert.equal(init.method ?? "GET", "GET");
      return Response.json({ active, callback, csrfToken: "fixture", draft: null });
    },
    async (container) => {
      assert.match(container.textContent ?? "", /Pocket ID is on\./);
      assert.match(container.textContent ?? "", inviteOnly);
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
      assert.match(container.querySelector('[aria-label="Who gets in"]')?.textContent ?? "", /Pocket ID is on\./);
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

test("an enabled service opens its fold when a failed test returns, with the reason inside", async () => {
  await withSettings(
    () => Response.json({ active, callback, csrfToken: "csrf", draft: null }),
    (container) => {
      const fold = container.querySelector("details");
      assert.ok(fold);
      assert.equal(fold.open, true);
      assert.match(fold.querySelector('[role="alert"]')?.textContent ?? "", discoveryFailure);
    },
    "?test=provider_discovery_failed"
  );
});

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
        return Response.json({ revision: saved.revision });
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

test("an enabled service's fold stays open when an edit is undone or a confirmation is cancelled", async () => {
  const draft = { ...active, label: "Home ID", revision: "draft" };
  await withSettings(
    (path, init) =>
      path === configPath && init.method === undefined
        ? Response.json({ active, callback, csrfToken: "csrf", draft: null })
        : Response.json({ revision: draft.revision }, { status: 201 }),
    async (container, dom) => {
      const fold = container.querySelector("details");
      assert.ok(fold);
      assert.equal(fold.open, false);
      await toggleFold(container);
      assert.equal(fold.open, true);
      const input = container.querySelector<HTMLInputElement>("#provider-label");
      assert.ok(input);
      await setValue(dom, input, "Home ID");
      assert.equal(fold.open, true);
      await setValue(dom, input, "Pocket ID");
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

test("a refusal that arrives after the fold was closed opens it with the reason inside", async () => {
  let refuse: (response: Response) => void = () => undefined;
  await withSettings(
    (path, init) =>
      init.method === "POST"
        ? new Promise<Response>((resolve) => {
            refuse = resolve;
          })
        : Response.json({ active, callback, csrfToken: "csrf", draft: null }),
    async (container, dom) => {
      const fold = container.querySelector("details");
      assert.ok(fold);
      await toggleFold(container);
      const issuer = container.querySelector<HTMLInputElement>("#provider-issuer");
      assert.ok(issuer);
      await setValue(dom, issuer, "http://new-id.example.test");
      const secret = container.querySelector<HTMLInputElement>('input[name="clientSecret"]');
      assert.ok(secret);
      await act(async () => button(container, "Test sign-in").click());
      await toggleFold(container);
      assert.equal(fold.open, false, "the person closed the fold while the test was running");
      await act(async () => refuse(Response.json({ error: { code: "invalid_provider_config" } }, { status: 400 })));
      await settle();
      assert.equal(fold.open, true);
      assert.match(fold.querySelector('[role="alert"]')?.textContent ?? "", /Check the provider address/);
    }
  );
});

const unreachable = () => Response.json({ error: { code: "reference_unreachable" } }, { status: 502 });
const checkOnly = (container: HTMLElement) => {
  assert.match(container.textContent ?? "", /Couldn’t confirm the change\. It may have been saved\./);
  assert.equal(container.querySelector("form"), null);
  assert.deepEqual(
    Array.from(container.querySelectorAll("button")).map((candidate) => candidate.textContent),
    ["Check"]
  );
};

test("a draft save the proxy could not deliver offers only Check", async () => {
  let reads = 0;
  await withSettings(
    (path, init) => {
      if (init.method === "POST") {
        return unreachable();
      }
      reads += 1;
      return Response.json({ active, callback, csrfToken: "csrf", draft: null });
    },
    async (container) => {
      await act(async () => button(container, "Test sign-in").click());
      checkOnly(container);
      await act(async () => button(container, "Check").click());
      assert.equal(reads, 2);
      assert.equal(container.querySelectorAll("form").length, 1);
    }
  );
});

test("a draft save whose answer is unreadable offers only Check", async () => {
  await withSettings(
    (path, init) =>
      init.method === "POST"
        ? new Response("<html>bad gateway</html>", { status: 201 })
        : Response.json({ active, callback, csrfToken: "csrf", draft: null }),
    async (container) => {
      await act(async () => button(container, "Test sign-in").click());
      checkOnly(container);
    }
  );
});

test("turning on a service the proxy could not deliver to offers only Check", async () => {
  const draft = { ...active, revision: "draft", tested: true };
  await withSettings(
    (path) =>
      path === configPath
        ? Response.json({ active: null, callback, csrfToken: "csrf", draft })
        : unreachable(),
    async (container) => {
      await act(async () => button(container, "Turn on Pocket ID").click());
      checkOnly(container);
    }
  );
});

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
      assert.match(container.querySelector('[aria-label="Who gets in"]')?.textContent ?? "", /Pocket ID is on\./);
    }
  );
});
