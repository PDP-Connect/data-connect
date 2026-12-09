// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { STILL_LOADING_DELAY_MS } from "../(console)/components/bounded-loading.tsx";
import { InviteFlow } from "./invite-flow.tsx";

const preview = { name: "Maya", invitedBy: "Sam", expiresAt: Date.parse("2000-01-20T12:00:00Z") / 1000 };
const token = "synthetic-invitation-token";
const expectedCopy1 = /Sam invited you/;
const expectedCopy2 = /Your name and password/;
const expectedCopy3 = /already signed in/;
const expectedCopy4 = /can’t be used/;
const expectedCopy5 = /reopen the original link/;
const expectedCopy6 = /Couldn’t check/;
const expectedCopy7 = /name is taken/;
const previewPath = "/owner/invite/preview";
const acceptPath = "/owner/invite/accept";

async function withInvite(
  respond: (path: string, body: unknown, signal: AbortSignal | null | undefined) => Response | Promise<Response>,
  check: (container: HTMLElement, dom: JSDOM) => Promise<void> | void,
  hash = `#token=${token}`,
  provider:
    | { provider: { label: string }; csrfToken: string }
    | { provider: null }
    | (() => Response | Promise<Response>) = { provider: null },
  strict = false
) {
  const dom = new JSDOM('<div id="root"></div>', {
    url: `https://console.test/invite${hash}`,
  });
  const globals = {
    React,
    window: dom.window,
    self: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals, {
    fetch: (input: string, init: RequestInit) => {
      if (init.method === "GET") {
        assert.equal(input, "/owner/provider");
        assert.equal(init.credentials, "same-origin");
        assert.equal(init.cache, "no-store");
        return Promise.resolve(typeof provider === "function" ? provider() : Response.json(provider));
      }
      assert.equal(init.method, "POST");
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.cache, "no-store");
      assert.equal(init.redirect, "error");
      assert.deepEqual(init.headers, {
        Accept: "application/json",
        "Content-Type": "application/json",
      });
      return Promise.resolve(respond(input, JSON.parse(String(init.body)), init.signal));
    },
  });
  const container = dom.window.document.querySelector<HTMLElement>("#root");
  assert.ok(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(strict ? <StrictMode><InviteFlow /></StrictMode> : <InviteFlow />));
    await check(container, dom);
  } finally {
    await act(async () => root.unmount());
    for (const key of [...Object.keys(globals), "fetch"]) {
      if (previous[key]) {
        Object.defineProperty(globalThis, key, previous[key]);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
    dom.window.close();
  }
}

function button(container: HTMLElement, text: string) {
  const match = Array.from(container.querySelectorAll("button")).find((candidate) => candidate.textContent === text);
  assert.ok(match, `Expected the ${text} button`);
  return match;
}

test("accepts a fragment invite and waits for recovery acknowledgement before continuing", async () => {
  const password = "a synthetic password for the invite";
  const recoveryCode = "SYNTHETIC-RECOVERY-CODE";
  const calls: string[] = [];
  await withInvite(
    (path, body) => {
      calls.push(path);
      if (path === previewPath) {
        assert.deepEqual(body, { token });
        return Response.json(preview);
      }
      assert.equal(path, acceptPath);
      assert.deepEqual(body, {
        token,
        name: "Maya",
        signInName: "maya",
        password,
      });
      return Response.json({ recoveryCode, signedIn: true, signInName: "maya" }, { status: 201 });
    },
    async (container, dom) => {
      assert.equal(dom.window.location.hash, "");
      assert.deepEqual(calls, [previewPath]);
      assert.match(container.textContent ?? "", expectedCopy1);
      assert.match(container.textContent ?? "", /This invite expires on Jan 2[01], 2000\./);
      assert.equal(dom.window.sessionStorage.length, 0);
      assert.equal(container.querySelector("h2")?.textContent, "Who can see your data");
      assert.match(container.textContent ?? "", /your name, how you sign in and how much space you use/);
      assert.equal(container.querySelector("details"), null);
      assert.match(container.textContent ?? "", /Whoever controls the server could get at what it stores/);

      await act(async () => button(container, "Continue").click());
      assert.equal(container.querySelector("h1")?.textContent, "Choose how you’ll sign in");
      assert.equal(container.querySelector('form[action="/owner/provider/invite"]'), null);
      assert.equal(container.querySelector('[role="status"]'), null);
      await act(async () => button(container, "Set a password").click());
      assert.match(container.querySelector("h1")?.textContent ?? "", expectedCopy2);
      const signInName = container.querySelector<HTMLInputElement>('[name="signInName"]');
      const passwordField = container.querySelector<HTMLInputElement>('[name="password"]');
      assert.ok(signInName && passwordField);
      assert.equal(signInName.getAttribute("autocapitalize"), "none");
      assert.equal(signInName.getAttribute("spellcheck"), "false");
      signInName.value = "maya";
      passwordField.value = password;
      await act(async () => button(container, "Continue").click());
      assert.deepEqual(calls, [previewPath, acceptPath]);
      assert.equal(container.querySelector('code[aria-label="Recovery code"]')?.textContent, recoveryCode);
      assert.equal(button(container, "Continue").disabled, true);
      const download = container.querySelector<HTMLAnchorElement>("a[download]");
      assert.ok(download);
      assert.equal(download.download, "dataconnect-recovery-code.txt");
      assert.equal(download.protocol, "data:");
      assert.equal(decodeURIComponent(download.href.split(",")[1] ?? ""), `${recoveryCode}\n`);

      const acknowledgement = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
      assert.ok(acknowledgement);
      await act(async () => acknowledgement.click());
      assert.equal(container.querySelector('a[href="/"]')?.textContent?.trim(), "Continue");
      assert.deepEqual(calls, [previewPath, acceptPath]);
    }
  );
});

test("a stalled preview can be retried after the invite fragment has been cleared", async (t) => {
  const deadline = new AbortController();
  let calls = 0;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, STILL_LOADING_DELAY_MS);
    return calls === 0 ? deadline.signal : new AbortController().signal;
  });
  await withInvite(
    (path, body, signal) => {
      assert.equal(path, previewPath);
      assert.deepEqual(body, { token });
      if (++calls > 1) return Response.json(preview);
      assert.ok(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
    async (container, dom) => {
      assert.equal(dom.window.location.hash, "");
      await act(async () => deadline.abort());
      assert.match(container.querySelector("h1")?.textContent ?? "", expectedCopy6);
      await act(async () => button(container, "Try again").click());
      assert.match(container.textContent ?? "", expectedCopy1);
      assert.equal(calls, 2);
    }
  );
});

test("offers provider sign-in through a native same-origin form when configured", async () => {
  let providerReads = 0;
  await withInvite(
    (path, body) => {
      assert.equal(path, previewPath);
      assert.deepEqual(body, { token });
      return Response.json(preview);
    },
    async (container, dom) => {
      assert.equal(providerReads, 0);
      await act(async () => button(container, "Continue").click());
      assert.match(container.querySelector("h1")?.textContent ?? "", /Choose how you’ll sign in/);
      assert.equal(providerReads, 1);
      const form = container.querySelector<HTMLFormElement>('form[action="/owner/provider/invite"]');
      assert.ok(form);
      assert.equal(form.method, "post");
      assert.equal(form.querySelector<HTMLInputElement>('[name="_csrf"]')?.value, "synthetic-csrf");
      assert.equal(form.querySelector<HTMLInputElement>('[name="token"]')?.value, token);
      // What the browser posts when the form is submitted: the invite token, with the csrf token.
      const posted = new dom.window.FormData(form);
      assert.equal(posted.get("token"), token);
      assert.equal(posted.get("_csrf"), "synthetic-csrf");
      assert.equal(form.querySelector('button[type="submit"]')?.textContent?.trim(), "Continue with Vana");
      assert.equal(button(container, "Set a password").getAttribute("data-tone"), "outlined");
    },
    `#token=${token}`,
    () => {
      providerReads += 1;
      return Response.json({ provider: { label: "Vana" }, csrfToken: "synthetic-csrf" });
    }
  );
});

test("the provider form still carries the invite token when the page runs its effects twice", async () => {
  await withInvite(
    (path, body) => {
      assert.equal(path, previewPath);
      assert.deepEqual(body, { token }, "every preview names the invite, not an empty token");
      return Response.json(preview);
    },
    async (container, dom) => {
      await act(async () => button(container, "Continue").click());
      const form = container.querySelector<HTMLFormElement>('form[action="/owner/provider/invite"]');
      assert.ok(form);
      assert.equal(new dom.window.FormData(form).get("token"), token);
      assert.equal(dom.window.location.hash, "");
    },
    `#token=${token}`,
    { provider: { label: "Vana" }, csrfToken: "synthetic-csrf" },
    true
  );
});

test("provider lookup failure offers retry and leaves password sign-in available", async () => {
  let providerReads = 0;
  await withInvite(
    (path) => {
      assert.equal(path, previewPath);
      return Response.json(preview);
    },
    async (container) => {
      await act(async () => button(container, "Continue").click());
      assert.match(container.textContent ?? "", /Couldn’t check/);
      assert.ok(button(container, "Set a password"));
      await act(async () => button(container, "Try again").click());
      assert.ok(container.querySelector('form[action="/owner/provider/invite"]'));
      assert.ok(button(container, "Set a password"));
    },
    `#token=${token}`,
    () => {
      providerReads += 1;
      return providerReads === 1
        ? new Response(null, { status: 503 })
        : Response.json({ provider: { label: "Vana" }, csrfToken: "synthetic-csrf" });
    }
  );
});

test("does not wait for provider lookup before allowing password sign-in", async () => {
  let resolveProvider!: (response: Response) => void;
  await withInvite(
    (path) => {
      assert.equal(path, previewPath);
      return Response.json(preview);
    },
    async (container) => {
      await act(async () => button(container, "Continue").click());
      assert.match(container.textContent ?? "", /Checking for a sign-in service/);
      await act(async () => button(container, "Set a password").click());
      assert.equal(container.querySelector("h1")?.textContent, "Your name and password");
      resolveProvider(Response.json({ provider: { label: "Vana" }, csrfToken: "synthetic-csrf" }));
      await act(async () => Promise.resolve());
      assert.equal(container.querySelector('form[action="/owner/provider/invite"]'), null);
    },
    `#token=${token}`,
    () => new Promise((resolve) => (resolveProvider = resolve))
  );
});

test("keeps a signed-in recipient on the guard until they explicitly sign out", async () => {
  const calls: string[] = [];
  let providerReads = 0;
  let signedIn = true;
  await withInvite(
    (path, body) => {
      calls.push(path);
      if (path === "/owner/logout") {
        assert.deepEqual(body, {});
        signedIn = false;
        return new Response(null, { status: 204 });
      }
      assert.equal(path, previewPath);
      assert.deepEqual(body, { token });
      return signedIn
        ? Response.json({ error: { code: "already_signed_in" } }, { status: 409 })
        : Response.json(preview);
    },
    async (container) => {
      assert.match(container.textContent ?? "", expectedCopy3);
      assert.equal(container.querySelector('a[href="/"]')?.textContent?.trim(), "Back to DataConnect");
      assert.equal(container.querySelector("form"), null);
      assert.deepEqual(calls, [previewPath]);
      await act(async () => button(container, "Sign out").click());
      assert.deepEqual(calls, [previewPath, "/owner/logout", previewPath]);
      assert.match(container.textContent ?? "", expectedCopy1);
    },
    `#token=${token}`,
    () => {
      providerReads += 1;
      return Response.json({ provider: null });
    }
  );
  assert.equal(providerReads, 0);
});

test("shows one unavailable state for a rejected invite and a refreshed page", async () => {
  await withInvite(
    (path, body) => {
      assert.equal(path, previewPath);
      assert.deepEqual(body, { token });
      return Response.json({ error: { code: "invite_unavailable" } }, { status: 404 });
    },
    (container) => {
      assert.match(container.querySelector("h1")?.textContent ?? "", expectedCopy4);
      assert.equal(container.querySelector("form"), null);
    },
    `#token=${token}`,
    () => assert.fail("A rejected invite must not read provider metadata")
  );

  await withInvite(
    () => assert.fail("A page without the fragment must not send a request"),
    (container) => {
      assert.match(container.textContent ?? "", expectedCopy5);
      assert.equal(container.querySelector("a[download]"), null);
      assert.equal(container.querySelector('code[aria-label="Recovery code"]'), null);
    },
    "",
    () => assert.fail("A page without an invitation fragment must not read provider metadata")
  );
});

test("names the person who invited them, and reads plainly when that person has no name yet", async () => {
  await withInvite(
    () => Response.json(preview),
    (container) => {
      assert.equal(container.querySelector("h1")?.textContent, "Sam invited you to DataConnect.");
    }
  );
  await withInvite(
    () => Response.json({ ...preview, invitedBy: null }),
    async (container) => {
      assert.equal(container.querySelector("h1")?.textContent, "You are invited to DataConnect.");
      await act(async () => button(container, "Continue").click());
      assert.equal(container.querySelector("h1")?.textContent, "Choose how you’ll sign in");
    }
  );
});

test("allows preview retry after a temporary server failure", async () => {
  let attempts = 0;
  await withInvite(
    (path, body) => {
      assert.equal(path, previewPath);
      assert.deepEqual(body, { token });
      attempts += 1;
      return attempts === 1 ? new Response(null, { status: 503 }) : Response.json(preview);
    },
    async (container) => {
      assert.match(container.querySelector("h1")?.textContent ?? "", expectedCopy6);
      await act(async () => button(container, "Try again").click());
      assert.match(container.textContent ?? "", expectedCopy1);
    }
  );
});

test("keeps the form after a taken name and shows unavailable if the invite then expires", async () => {
  let attempts = 0;
  await withInvite(
    (path, body) => {
      if (path === previewPath) {
        return Response.json(preview);
      }
      assert.equal(path, acceptPath);
      assert.deepEqual(body, {
        token,
        name: "Maya",
        signInName: "maya",
        password: "a synthetic password",
      });
      attempts += 1;
      return attempts === 1
        ? Response.json(
            {
              error: {
                code: "sign_in_name_taken",
                message: "That name is taken. Try another.",
              },
            },
            { status: 409 }
          )
        : Response.json(
            {
              error: {
                code: "invite_unavailable",
                message: "This invite can't be used any more.",
              },
            },
            { status: 404 }
          );
    },
    async (container) => {
      await act(async () => button(container, "Continue").click());
      await act(async () => button(container, "Set a password").click());
      const signInName = container.querySelector<HTMLInputElement>('[name="signInName"]');
      const password = container.querySelector<HTMLInputElement>('[name="password"]');
      assert.ok(signInName && password);
      signInName.value = "maya";
      password.value = "a synthetic password";
      await act(async () => button(container, "Continue").click());
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", expectedCopy7);
      assert.equal(signInName.value, "maya");
      await act(async () => button(container, "Continue").click());
      assert.match(container.querySelector("h1")?.textContent ?? "", expectedCopy4);
      assert.equal(container.querySelector("form"), null);
    }
  );
});


test("treats exact provider-origin errors as unavailable", async () => {
  for (const [status, code] of [
    [404, "provider_origin_unconfigured"],
    [400, "provider_origin_mismatch"],
  ] as const) {
    let result: { title: string; statusText: string | null; providerForm: boolean; passwordChoice: boolean; passwordTone: string | null } | undefined;
    await withInvite(
      (path) => {
        assert.equal(path, previewPath);
        return Response.json(preview);
      },
      async (container) => {
        await act(async () => button(container, "Continue").click());
        result = {
          title: container.querySelector("h1")?.textContent ?? "",
          statusText: container.querySelector('[role="status"]')?.textContent ?? null,
          providerForm: container.querySelector('form[action="/owner/provider/invite"]') !== null,
          passwordChoice: Array.from(container.querySelectorAll("button")).some((candidate) => candidate.textContent === "Set a password"),
          passwordTone: button(container, "Set a password").getAttribute("data-tone"),
        };
      },
      `#token=${token}`,
      () => Response.json({ error: { code } }, { status })
    );
    assert.equal(result?.title, "Choose how you’ll sign in");
    assert.equal(result?.statusText, null, `HTTP ${status} ${code} should not show a provider error`);
    assert.equal(result?.providerForm, false);
    assert.equal(result?.passwordChoice, true);
    assert.equal(result?.passwordTone, "filled");
  }
});

test("keeps malformed and unrelated provider errors retryable", async () => {
  for (const response of [
    Response.json({ error: { code: "some_other_error" } }, { status: 404 }),
    Response.json({ error: { code: "provider_origin_unconfigured" } }, { status: 400 }),
    new Response("{", { status: 400, headers: { "Content-Type": "application/json" } }),
  ]) {
    await withInvite(
      (path) => {
        assert.equal(path, previewPath);
        return Response.json(preview);
      },
      async (container) => {
        await act(async () => button(container, "Continue").click());
        assert.match(container.querySelector('[role="status"]')?.textContent ?? "", /Couldn’t check/);
        assert.ok(button(container, "Try again"));
        assert.equal(button(container, "Set a password").getAttribute("data-tone"), "filled");
      },
      `#token=${token}`,
      () => response
    );
  }
});

/** Accept the invite with a password and land on the recovery-code step. */
async function reachRecoveryStep(container: HTMLElement, password: string) {
  await act(async () => button(container, "Continue").click());
  await act(async () => button(container, "Set a password").click());
  const signInName = container.querySelector<HTMLInputElement>('[name="signInName"]');
  const passwordField = container.querySelector<HTMLInputElement>('[name="password"]');
  assert.ok(signInName && passwordField);
  signInName.value = "maya";
  passwordField.value = password;
  await act(async () => button(container, "Continue").click());
}

function checkbox(container: HTMLElement, words: string) {
  const label = Array.from(container.querySelectorAll("label")).find((candidate) => candidate.textContent?.includes(words));
  const input = label?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  assert.ok(input, `Expected the checkbox "${words}"`);
  return input;
}

test("admin help is offered on the recovery step, off unless ticked, and turned on with the password she chose", async () => {
  const password = "a synthetic password for the invite";
  const calls: { path: string; body: unknown }[] = [];
  await withInvite(
    (path, body) => {
      calls.push({ path, body });
      if (path === previewPath) return Response.json(preview);
      if (path === acceptPath) return Response.json({ recoveryCode: "CODE", signedIn: true, signInName: "maya" }, { status: 201 });
      assert.equal(path, "/owner/sign-in-help");
      return new Response(null, { status: 204 });
    },
    async (container) => {
      await reachRecoveryStep(container, password);
      const help = checkbox(container, "Also let Sam help if I lose this code.");
      assert.equal(help.checked, false, "off by default");
      // The ruled On text, recovery-code sentence included: this step shows the code, so it exists.
      assert.ok((container.textContent ?? "").includes("CODE"));
      assert.ok((container.textContent ?? "").includes(
        "An admin can make a one-use link that lets you choose a new password. It works only in the browser where you turned this on, for whoever is using it. Anywhere else, use your recovery code. If the link is used, you see a notice the next time you sign in."
      ));
      await act(async () => checkbox(container, "I saved").click());
      assert.ok(container.querySelector('a[href="/"]'), "without the tick, Continue only moves on");
      assert.equal(calls.some((call) => call.path === "/owner/sign-in-help"), false);

      await act(async () => help.click());
      await act(async () => button(container, "Continue").click());
      assert.deepEqual(calls.at(-1), { path: "/owner/sign-in-help", body: { on: true, currentPassword: password } });
    }
  );
});

test("if turning on admin help fails, the step says so and still lets her continue with it off", async () => {
  await withInvite(
    (path) => {
      if (path === previewPath) return Response.json(preview);
      if (path === acceptPath) return Response.json({ recoveryCode: "CODE", signedIn: true, signInName: "maya" }, { status: 201 });
      return Response.json({ error: { code: "owner_password_invalid" } }, { status: 401 });
    },
    async (container) => {
      await reachRecoveryStep(container, "a synthetic password for the invite");
      await act(async () => checkbox(container, "I saved").click());
      await act(async () => checkbox(container, "Also let Sam help").click());
      await act(async () => button(container, "Continue").click());
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /Couldn’t turn on admin help/);
      assert.equal(checkbox(container, "Also let Sam help").checked, false);
      assert.ok(container.querySelector('a[href="/"]'));
    }
  );
});

test("admin help is not offered when joining did not sign her in", async () => {
  await withInvite(
    (path) => {
      if (path === previewPath) return Response.json(preview);
      return Response.json({ recoveryCode: "CODE", signedIn: false, signInName: "maya" }, { status: 201 });
    },
    async (container) => {
      await reachRecoveryStep(container, "a synthetic password for the invite");
      assert.ok(!(container.textContent ?? "").includes("Also let Sam help"));
    }
  );
});

test("admin help is not offered when the invitation no longer names who sent it", async () => {
  await withInvite(
    (path) => {
      if (path === previewPath) return Response.json({ ...preview, invitedBy: null });
      return Response.json({ recoveryCode: "CODE", signedIn: true, signInName: "maya" }, { status: 201 });
    },
    async (container) => {
      await reachRecoveryStep(container, "a synthetic password for the invite");
      assert.ok(!(container.textContent ?? "").includes("help if I lose this code"));
    }
  );
});
