// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { InviteFlow } from "./invite-flow.tsx";

const preview = { name: "Maya", invitedBy: "Sam", expiresAt: 1000 };
const token = "synthetic-invitation-token";
const expectedCopy1 = /Sam invited you/;
const expectedCopy2 = /Set a password/;
const expectedCopy3 = /signed in as Sam/;
const expectedCopy4 = /can’t be used/;
const expectedCopy5 = /reopen the original link/;
const expectedCopy6 = /Couldn’t check/;
const expectedCopy7 = /name is taken/;
const previewPath = "/owner/invite/preview";
const acceptPath = "/owner/invite/accept";
const accountPath = "/owner/sessions?view=account";
/** What the signed-in account read answers; null is a failed read. */
const account: { name: string | null } = { name: "Sam" };

async function withInvite(
  respond: (path: string, body: unknown) => Response,
  check: (container: HTMLElement, dom: JSDOM) => Promise<void> | void,
  hash = `#token=${token}`,
  provider:
    | { provider: { label: string }; csrfToken: string }
    | { provider: null }
    | (() => Response | Promise<Response>) = { provider: null }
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
      if (init.method === "GET" && input === accountPath) {
        assert.equal(init.credentials, "same-origin");
        return Promise.resolve(account.name === null ? new Response(null, { status: 401 }) : Response.json({ name: account.name }));
      }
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
      return Promise.resolve(respond(input, JSON.parse(String(init.body))));
    },
  });
  const container = dom.window.document.querySelector<HTMLElement>("#root");
  assert.ok(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<InviteFlow />));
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
      assert.equal(container.querySelector("h2")?.textContent, "Who can see your data");
      assert.match(container.textContent ?? "", /your name, how you sign in and how much space you use/);
      assert.equal(container.querySelector("details")?.open, false);

      await act(async () => button(container, "Continue").click());
      assert.equal(container.querySelector("h1")?.textContent, "How do you want to sign in?");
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

test("offers provider sign-in through a native same-origin form when configured", async () => {
  let providerReads = 0;
  await withInvite(
    (path, body) => {
      assert.equal(path, previewPath);
      assert.deepEqual(body, { token });
      return Response.json(preview);
    },
    async (container) => {
      assert.equal(providerReads, 0);
      await act(async () => button(container, "Continue").click());
      assert.match(container.querySelector("h1")?.textContent ?? "", /How do you want to sign in/);
      assert.equal(providerReads, 1);
      const form = container.querySelector<HTMLFormElement>('form[action="/owner/provider/invite"]');
      assert.ok(form);
      assert.equal(form.method, "post");
      assert.equal(form.querySelector<HTMLInputElement>('[name="_csrf"]')?.value, "synthetic-csrf");
      assert.equal(form.querySelector<HTMLInputElement>('[name="token"]')?.value, token);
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
      assert.equal(container.querySelector("h1")?.textContent, "Set a password");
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
      assert.match(container.textContent ?? "", /Sign out to accept this invite\./);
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
    assert.equal(result?.title, "How do you want to sign in?");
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

test("the signed-in guard names no one when the account read fails", async () => {
  account.name = null;
  try {
    await withInvite(
      () => Response.json({ error: { code: "already_signed_in" } }, { status: 409 }),
      (container) => {
        assert.equal(container.querySelector("h1")?.textContent, "You’re already signed in.");
        assert.ok(button(container, "Sign out"));
      }
    );
  } finally {
    account.name = "Sam";
  }
});

test("the intro puts the promise and its exception in the open text and the detail in the fold", async () => {
  await withInvite(
    () => Response.json(preview),
    (container) => {
      assert.equal(container.querySelector("h1")?.textContent, "Sam invited you to DataConnect.");
      assert.match(container.textContent ?? "", /Your own private copy of your data from the services you use\./);
      const details = container.querySelector("details");
      assert.ok(details);
      assert.equal(details.open, false);
      assert.equal(details.querySelector("summary")?.textContent, "What that means");
      const exception = Array.from(container.querySelectorAll("p")).find((item) =>
        item.textContent?.includes(
          "Sam can’t see your data, your apps or your activity in DataConnect. Sam runs this server, so they may be able to get at what it stores."
        )
      );
      assert.ok(exception, "the promise and its exception are one visible sentence pair");
      assert.equal(exception.closest("details"), null, "the exception is not inside the closed fold");
      assert.match(
        container.textContent ?? "",
        /Sam can see your name, how you sign in and how much space you use, and can pause or remove you\./
      );
      assert.match(details.textContent ?? "", /DataConnect gives Sam no page for reading your data\./);
      assert.match(details.textContent ?? "", /Sam keeps the server backup key\. It can unlock the saved sign-ins for everyone’s sources here, and it may also open a copy of the database\./);
    }
  );
});

test("the unavailable page leads with who to ask", async () => {
  await withInvite(
    () => Response.json({ error: { code: "invite_unavailable" } }, { status: 404 }),
    (container) => {
      assert.equal(container.querySelector("h1")?.textContent, "This invite can’t be used any more.");
      assert.match(container.textContent ?? "", /Ask the person who invited you for a new one\./);
    }
  );
});

test("the recovery step says where to get a copy of your data and keeps Continue off until acknowledged", async () => {
  await withInvite(
    (path) =>
      path === previewPath
        ? Response.json(preview)
        : Response.json({ recoveryCode: "SYNTHETIC-RECOVERY-CODE", signedIn: true, signInName: "maya" }, { status: 201 }),
    async (container) => {
      await act(async () => button(container, "Continue").click());
      await act(async () => button(container, "Set a password").click());
      const signInName = container.querySelector<HTMLInputElement>('[name="signInName"]');
      const passwordField = container.querySelector<HTMLInputElement>('[name="password"]');
      assert.ok(signInName && passwordField);
      signInName.value = "maya";
      passwordField.value = "a synthetic password for the invite";
      await act(async () => button(container, "Continue").click());
      assert.equal(container.querySelector("h1")?.textContent, "Save your recovery code");
      assert.match(container.textContent ?? "", /you’ll need this code\./);
      assert.match(container.textContent ?? "", /You can download a copy of your data any time from Settings\./);
      assert.equal(button(container, "Continue").disabled, true);
    }
  );
});
