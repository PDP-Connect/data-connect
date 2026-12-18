// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { STILL_LOADING_DELAY_MS } from "../(console)/components/bounded-loading.tsx";
import { InviteFlow, suggestSignInName } from "./invite-flow.tsx";

const preview = {
  name: "Maya",
  invitedBy: "Sam",
  expiresAt: Date.parse("2000-01-20T12:00:00Z") / 1000,
  recoveryKit: "saved-sign-ins",
};
const token = "synthetic-invitation-token";
const expectedCopy1 = /Sam invited you/;
const expectedCopy3 = /signed in as Sam/;
const expectedCopy4 = /can’t be used/;
const expectedCopy5 = /Ask the person who invited you for a new one/;
const expectedCopy6 = /Couldn’t check/;
const expectedCopy7 = /name is taken/;
const previewPath = "/owner/invite/preview";
const acceptPath = "/owner/invite/accept";
const accountPath = "/owner/sessions?view=account";
/** What the signed-in account read answers; null is a failed read. `hang`: it stalls, and ends only if the page ends it. */
const account: { name: string | null; hang?: boolean } = { name: "Sam" };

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
      if (init.method === "GET" && input === accountPath) {
        assert.equal(init.credentials, "same-origin");
        if (account.hang) {
          const { signal } = init;
          return new Promise<Response>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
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

/** The fold on the invite page: the "What that means" button, and the part of the page it shows or hides. */
function whatThatMeans(container: HTMLElement) {
  const button = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === "What that means");
  const fold = button?.getAttribute("aria-controls") ? container.querySelector(`[id="${button.getAttribute("aria-controls")}"]`) : null;
  return { button, fold };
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
      assert.match(container.textContent ?? "", /This invite expires on Jan\u00a02[01],\u00a02000\./);
      assert.equal(container.querySelector("h2")?.textContent, "Who can see your data");
      assert.match(container.textContent ?? "", /your name, how you sign in and how much space you use/);
      assert.match(container.querySelector("section.rr-g-prose > p")?.textContent ?? "", /runs this server, so Sam could still get at what is stored on it, outside DataConnect\./);
      assert.equal(container.querySelector("details"), null, "no native fold on the invite page");

      await act(async () => button(container, "Continue").click());
      // No sign-in service is set up, so there is nothing to choose: straight to name and password.
      assert.equal(container.querySelector("h1")?.textContent, "Set a password");
      assert.equal(container.querySelector('form[action="/owner/provider/invite"]'), null);
      assert.equal(container.querySelector('[role="status"]'), null);
      const signInName = container.querySelector<HTMLInputElement>('[name="signInName"]');
      const passwordField = container.querySelector<HTMLInputElement>('[name="password"]');
      assert.ok(signInName && passwordField);
      assert.equal(signInName.getAttribute("autocapitalize"), "none");
      assert.equal(signInName.getAttribute("spellcheck"), "false");
      signInName.value = "maya";
      passwordField.value = password;
      await act(async () => button(container, "Continue").click());
      assert.deepEqual(calls, [previewPath, acceptPath]);
      assert.equal(container.querySelector('.rr-g-copy code')?.textContent, recoveryCode);
      assert.equal(button(container, "Continue").disabled, true);
      // A greyed Continue says why, directly above it (sweep row 10); the line goes once the tick is set.
      assert.equal(button(container, "Continue").previousElementSibling?.textContent, "Tick “I saved it” first.");
      const download = container.querySelector<HTMLAnchorElement>("a[download]");
      assert.ok(download);
      assert.equal(download.download, "dataconnect-recovery-code.txt");
      assert.equal(download.protocol, "data:");
      assert.equal(decodeURIComponent(download.href.split(",")[1] ?? ""), `${recoveryCode}\n`);

      const acknowledgement = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
      assert.ok(acknowledgement);
      await act(async () => acknowledgement.click());
      assert.equal(container.querySelector('a[href="/"]')?.textContent?.trim(), "Continue");
      assert.doesNotMatch(container.textContent ?? "", /first\./, "with the tick set there is nothing left to do first");
      assert.deepEqual(calls, [previewPath, acceptPath]);
    }
  );
});

test("the intro's \"What that means\" is a fold with a marker, not a bare indented label", async () => {
  await withInvite(
    () => Response.json(preview),
    async (container) => {
      const { button: fold } = whatThatMeans(container);
      assert.ok(fold?.querySelector('span[aria-hidden="true"][data-open="false"]'), "the closed fold shows its marker");
      assert.equal(fold?.getAttribute("aria-expanded"), "false");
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
      assert.equal(container.querySelector("h1")?.textContent, "How do you want to sign in?");
      assert.match(container.textContent ?? "", /Sign in with Vana, or set a password\./u);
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
      await act(async () => button(container, "Set a password").click());
      assert.equal(container.querySelector("h1")?.textContent, "Set a password");
    },
    `#token=${token}`,
    () => {
      providerReads += 1;
      return Response.json({ provider: { label: "Vana" }, csrfToken: "synthetic-csrf" });
    }
  );
});

test("sending the invite to the sign-in service keeps it until the server says it was used, so Back finds it", async () => {
  let signedIn: "no" | "open" | "ended" = "no";
  await withInvite(
    () => (signedIn === "no"
      ? Response.json(preview)
      : Response.json({ error: { code: "already_signed_in", invite: signedIn } }, { status: 409 })),
    async (container, dom) => {
      const saved = () => dom.window.sessionStorage.getItem("dataconnect-invite-token");
      await act(async () => button(container, "Continue").click());
      const form = container.querySelector<HTMLFormElement>('form[action="/owner/provider/invite"]');
      assert.ok(form);
      await act(async () => {
        form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      });
      assert.equal(saved(), token, "sending the form does not end the invite: the service's page may be left by Back, or fail to load");
      assert.equal(form.querySelector<HTMLInputElement>('[name="token"]')?.value, token, "the posted token is still there");

      // Back (or a navigation that failed): the page loads again with no address fragment, and the invite is still there.
      await refresh(dom, (again) => assert.match(again.textContent ?? "", expectedCopy1));
      assert.equal(saved(), token);

      // The service's page was left, and someone signed in here another way: the invite is still open, so it stays.
      signedIn = "open";
      await refresh(dom, (again) => assert.match(again.textContent ?? "", expectedCopy3));
      assert.equal(saved(), token, "a sign-in that did not use this invite does not end it");

      // The person joined through the service: the server says this invite is no longer open, and it ends.
      // Signing out would lead to an invite that can't be used, so the page offers only the way on.
      signedIn = "ended";
      await refresh(dom, (again) => {
        assert.match(again.textContent ?? "", expectedCopy3);
        assert.match(again.textContent ?? "", /This invite can’t be used any more\./);
        assert.doesNotMatch(again.textContent ?? "", /sign out/i);
        const actions = Array.from(again.querySelectorAll("a[href='/'], button")).map((item) => item.textContent);
        assert.deepEqual(actions, ["Back to DataConnect"]);
      });
      assert.equal(saved(), null, "a person who joined with this invite does not keep it in the tab");
    },
    `#token=${token}`,
    () => Response.json({ provider: { label: "Vana" }, csrfToken: "synthetic-csrf" })
  );
});

test("a person who is signed in and never sent the invite to a sign-in service keeps it, for signing out and using it", async () => {
  await withInvite(
    () => Response.json({ error: { code: "already_signed_in" } }, { status: 409 }),
    async (container, dom) => {
      assert.match(container.textContent ?? "", expectedCopy3);
      assert.equal(dom.window.sessionStorage.getItem("dataconnect-invite-token"), token);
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

test("a retry that finds no sign-in service moves on to name and password", async () => {
  let providerReads = 0;
  await withInvite(
    () => Response.json(preview),
    async (container) => {
      await act(async () => button(container, "Continue").click());
      assert.match(container.textContent ?? "", /Couldn’t check/);
      await act(async () => button(container, "Try again").click());
      assert.equal(container.querySelector("h1")?.textContent, "Set a password");
    },
    `#token=${token}`,
    () => {
      providerReads += 1;
      return providerReads === 1 ? new Response(null, { status: 503 }) : Response.json({ provider: null });
    }
  );
});

test("a lookup that never answers ends after its time limit and leaves password sign-in available", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await withInvite(
    (path) => {
      assert.equal(path, previewPath);
      return Response.json(preview);
    },
    async (container) => {
      await act(async () => button(container, "Continue").click());
      assert.equal(container.querySelector("h1")?.textContent, "Sam invited you to DataConnect", "it waits on the first page");
      assert.equal(button(container, "Checking…").disabled, true);
      await act(async () => t.mock.timers.tick(5000));
      assert.equal(container.querySelector("h1")?.textContent, "How do you want to sign in?");
      assert.match(container.textContent ?? "", /Couldn’t check/);
      assert.ok(button(container, "Set a password"));
    },
    `#token=${token}`,
    () => new Promise<Response>(() => undefined)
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
      assert.doesNotMatch(container.textContent ?? "", /This invite is for someone else/);
      assert.equal(container.querySelector("h1")?.textContent, "You’re signed in as Sam");
      // Sign out (the way on) first, Back to DataConnect second.
      const actions = Array.from(container.querySelectorAll("a[href='/'], button")).map((item) => item.textContent);
      assert.deepEqual(actions, ["Sign out", "Back to DataConnect"]);
      // One width below sm (360/390/600px): both actions carry the same full-line class at the
      // same breakpoint, so neither is left at label width while the other stretches. At desktop
      // width neither class applies, so the row is unchanged.
      for (const action of container.querySelectorAll("a[href='/'], button")) {
        assert.match(action.className, /max-sm:w-full/, `${action.textContent} takes the full line below sm`);
      }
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
      const signIn = container.querySelector('a[href="/owner/login"]');
      assert.equal(signIn?.textContent, "Sign in");
      assert.match(signIn?.className ?? "", /pdpp-btn/, "Sign in looks pressable");
    },
    `#token=${token}`,
    () => assert.fail("A rejected invite must not read provider metadata")
  );

  await withInvite(
    () => assert.fail("A page without the fragment must not send a request"),
    (container) => {
      assert.match(container.textContent ?? "", expectedCopy5);
      assert.doesNotMatch(container.textContent ?? "", /refreshed/);
      assert.equal(container.querySelector("a[download]"), null);
      assert.equal(container.querySelector('.rr-g-copy code'), null);
    },
    "",
    () => assert.fail("A page without an invitation fragment must not read provider metadata")
  );
});

test("names the person who invited them, and reads plainly when that person has no name yet", async () => {
  await withInvite(
    () => Response.json(preview),
    (container) => {
      assert.equal(container.querySelector("h1")?.textContent, "Sam invited you to DataConnect");
    }
  );
  await withInvite(
    () => Response.json({ ...preview, invitedBy: null }),
    async (container) => {
      assert.equal(container.querySelector("h1")?.textContent, "You are invited to DataConnect");
      await act(async () => button(container, "Continue").click());
      // No sign-in service is set up here, so there is no choice to make: the next step is the password form.
      assert.equal(container.querySelector("h1")?.textContent, "Set a password");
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
    let result: { title: string; statusText: string | null; providerForm: boolean; passwordField: boolean } | undefined;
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
          passwordField: container.querySelector('[name="password"]') !== null,
        };
      },
      `#token=${token}`,
      () => Response.json({ error: { code } }, { status })
    );
    assert.equal(result?.title, "Set a password", "no sign-in service: the method step is skipped");
    assert.equal(result?.statusText, null, `HTTP ${status} ${code} should not show a provider error`);
    assert.equal(result?.providerForm, false);
    assert.equal(result?.passwordField, true);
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
        assert.equal(container.querySelector("h1")?.textContent, "You’re already signed in");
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
      assert.equal(container.querySelector("h1")?.textContent, "Sam invited you to DataConnect");
      assert.match(container.textContent ?? "", /Your own private copy of your data from the services you use\./);
      const { button, fold: details } = whatThatMeans(container);
      assert.ok(button);
      assert.ok(details);
      assert.equal(button.getAttribute("aria-expanded"), "false");
      assert.equal(details.hasAttribute("hidden"), true, "closed until asked for");
      const exception = Array.from(container.querySelectorAll("p")).find((item) =>
        item.textContent?.includes(
          "DataConnect doesn’t show Sam your data, your apps or your activity. Sam runs this server, so Sam could still get at what is stored on it, outside DataConnect."
        )
      );
      assert.ok(exception, "the promise and its exception are one visible sentence pair");
      assert.equal(details.contains(exception), false, "the exception is not inside the closed fold");
      assert.match(
        container.textContent ?? "",
        /Sam can see your name, how you sign in and how much space you use, and can pause or remove you\./
      );
      assert.match(details.textContent ?? "", /The sign-in service you use to get in could also get at what is stored here\./);
      assert.match(details.textContent ?? "", /Sam keeps the server’s backup key\. It can unlock the sign-ins saved for everyone’s data sources here\./);
      assert.doesNotMatch(container.textContent ?? "", /SQLite|database key|open a copy/, "a kit that cannot open the data says nothing about it");
    }
  );
});

test("the intro says the backup key can open a copy of the data only when this server's kit can", async () => {
  await withInvite(
    () => Response.json({ ...preview, recoveryKit: "saved-sign-ins-and-data" }),
    (container) => {
      const text = whatThatMeans(container).fold?.textContent ?? "";
      assert.match(text, /Sam keeps the server’s backup key\. It can unlock the sign-ins saved for everyone’s data sources here\. It can also open a copy of everything stored here\./);
      assert.doesNotMatch(container.textContent ?? "", /SQLite|database key/, "the invitee never sees the owner wording");
    }
  );
});

test("a server that cannot export any recovery kit does not claim an admin's backup key", async () => {
  await withInvite(
    () => Response.json({ ...preview, recoveryKit: "none" }),
    (container) => {
      const text = whatThatMeans(container).fold?.textContent ?? "";
      assert.match(text, /This server has no backup key that unlocks saved sign-ins\./);
      assert.doesNotMatch(container.textContent ?? "", /keeps the server’s backup key|unlock the sign-ins saved|open a copy/, "no kit, no claim that a key opens anything");
    }
  );
});

test("a backup key that cannot be read right now is not described as missing", async () => {
  await withInvite(
    () => Response.json({ ...preview, recoveryKit: "unreadable" }),
    (container) => {
      const text = whatThatMeans(container).fold?.textContent ?? "";
      assert.match(text, /No backup key is available from this server right now\./);
      assert.doesNotMatch(container.textContent ?? "", /has no backup key|keeps the server’s backup key|unlock the sign-ins saved|open a copy/, "no claim either way about a key it could not read");
    }
  );
});

test("an invite preview that names a kit scope the page does not know is not shown", async () => {
  await withInvite(
    () => Response.json({ ...preview, recoveryKit: "everything" }),
    (container) => {
      assert.doesNotMatch(container.textContent ?? "", /backup key/);
      assert.match(container.textContent ?? "", /Couldn’t check/);
    }
  );
});

test("the unavailable page leads with who to ask", async () => {
  await withInvite(
    () => Response.json({ error: { code: "invite_unavailable" } }, { status: 404 }),
    (container) => {
      assert.equal(container.querySelector("h1")?.textContent, "This invite can’t be used any more");
      assert.match(container.textContent ?? "", /Ask the person who invited you for a new one\./);
    }
  );
});

/** A refresh: a new page load in the same tab, which has lost the address fragment but keeps the tab's storage. */
async function refresh(dom: JSDOM, check: (container: HTMLElement) => Promise<void> | void, hash = "") {
  dom.window.history.replaceState(null, "", `/invite${hash}`);
  const again = dom.window.document.createElement("div");
  dom.window.document.body.append(again);
  const second = createRoot(again);
  try {
    await act(async () => second.render(<InviteFlow />));
    await check(again);
  } finally {
    await act(async () => second.unmount());
  }
}

test("a refresh before the password step succeeds shows the invite again", async () => {
  const previews: unknown[] = [];
  await withInvite(
    (path, body) => {
      assert.equal(path, previewPath);
      previews.push(body);
      return Response.json(preview);
    },
    async (container, dom) => {
      assert.match(container.textContent ?? "", expectedCopy1);
      await refresh(dom, (again) => {
        assert.match(again.textContent ?? "", expectedCopy1);
        assert.doesNotMatch(again.textContent ?? "", expectedCopy4);
      });
      assert.deepEqual(previews, [{ token }, { token }]);
    }
  );
});

/** The server knows one invite; any other token is unavailable. */
function onlyValidTokenIsKnown(path: string, body: unknown) {
  assert.equal(path, previewPath);
  return (body as { token: string }).token === token
    ? Response.json(preview)
    : Response.json({ error: { code: "invite_unavailable", message: "This invite can't be used any more." } }, { status: 404 });
}

test("a link opened while the invite page is open replaces what it shows, as on a first load", async () => {
  const asked: unknown[] = [];
  await withInvite(
    (path, body) => {
      asked.push(body);
      return onlyValidTokenIsKnown(path, body);
    },
    async (container, dom) => {
      const open = async (hash: string) => {
        await act(async () => {
          dom.window.location.hash = hash;
          await new Promise((settle) => dom.window.setTimeout(settle, 0));
        });
      };
      assert.match(container.textContent ?? "", expectedCopy1);
      // Only the fragment changes, so the page is not loaded again.
      await open("#token=made-up-token");
      assert.match(container.textContent ?? "", expectedCopy4);
      assert.doesNotMatch(container.textContent ?? "", expectedCopy1);
      assert.equal(dom.window.location.hash, "", "the token leaves the address");
      assert.equal(dom.window.sessionStorage.getItem("dataconnect-invite-token"), null, "the earlier invite ends");
      await open(`#token=${token}`);
      assert.match(container.textContent ?? "", expectedCopy1);
      assert.equal(dom.window.sessionStorage.getItem("dataconnect-invite-token"), token);
      assert.deepEqual(asked, [{ token }, { token: "made-up-token" }, { token }]);
    }
  );
});

for (const [late, lateAnswer] of [
  ["the old invite", () => Response.json(preview)],
  ["an ended invite", () => Response.json({ error: { code: "invite_unavailable" } }, { status: 404 })],
] as const) {
  test(`a Try again still waiting when a new link opens never shows ${late} over the new one, or changes the saved invite`, async () => {
    const newToken = "a-newer-invitation-token";
    const asked: string[] = [];
    let landOld: (() => void) | undefined;
    await withInvite(
      (path, body) => {
        assert.equal(path, previewPath);
        const { token: asking } = body as { token: string };
        asked.push(asking);
        if (asking === newToken) return Response.json({ ...preview, invitedBy: "Rae" });
        // The first check fails, so the page offers Try again. The retry's answer is held, and lands last even if the
        // page has stopped waiting for it, as an answer already on its way does.
        if (asked.length === 1) return Response.json({ error: { code: "server_error" } }, { status: 500 });
        return new Promise<Response>((resolve) => {
          landOld = () => resolve(lateAnswer());
        });
      },
      async (container, dom) => {
        assert.match(container.textContent ?? "", expectedCopy6);
        await act(async () => button(container, "Try again").click());
        assert.ok(landOld, "the retry is waiting for its answer");
        await act(async () => {
          dom.window.location.hash = `#token=${newToken}`;
          await new Promise((settle) => dom.window.setTimeout(settle, 0));
        });
        assert.match(container.textContent ?? "", /Rae invited you/);
        assert.equal(dom.window.sessionStorage.getItem("dataconnect-invite-token"), newToken);
        await act(async () => {
          landOld?.();
          await new Promise((settle) => dom.window.setTimeout(settle, 0));
        });
        assert.deepEqual(asked, [token, token, newToken]);
        assert.match(container.textContent ?? "", /Rae invited you/, "the new link's invite stays on the page");
        assert.doesNotMatch(container.textContent ?? "", expectedCopy4);
        assert.doesNotMatch(container.textContent ?? "", /Sam invited you/);
        assert.equal(dom.window.sessionStorage.getItem("dataconnect-invite-token"), newToken, "the tab still keeps the new invite");
      }
    );
  });
}

test("a signed-in check whose name lookup never answers ends at the check's deadline, without the name", async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, STILL_LOADING_DELAY_MS);
    return deadline.signal;
  });
  account.hang = true;
  try {
    await withInvite(
      (path) => {
        assert.equal(path, previewPath);
        return Response.json({ error: { code: "already_signed_in", invite: "ended" } }, { status: 409 });
      },
      async (container) => {
        assert.match(container.textContent ?? "", /Checking your invitation/, "the name lookup is still waiting");
        await act(async () => deadline.abort());
        assert.match(container.textContent ?? "", /This invite can’t be used any more\./);
        assert.doesNotMatch(container.textContent ?? "", /Checking your invitation/);
      }
    );
  } finally {
    account.hang = false;
  }
});

test("opening a link that can't be used ends the saved invite, so a refresh never shows the earlier one", async () => {
  const asked: unknown[] = [];
  await withInvite(
    (path, body) => {
      asked.push(body);
      return onlyValidTokenIsKnown(path, body);
    },
    async (container, dom) => {
      assert.match(container.textContent ?? "", expectedCopy1);
      await refresh(dom, (again) => assert.match(again.textContent ?? "", expectedCopy4), "#token=made-up-token");
      assert.equal(dom.window.sessionStorage.getItem("dataconnect-invite-token"), null);
      // On a shared browser the earlier invite may be someone else's: the page stays on the link that was opened.
      const before = asked.length;
      await refresh(dom, (again) => {
        assert.match(again.textContent ?? "", expectedCopy4);
        assert.doesNotMatch(again.textContent ?? "", expectedCopy1);
      });
      assert.equal(asked.length, before, "nothing is saved, so nothing is asked");
    }
  );
});

test("a link that names a token but has none ends the saved invite", async () => {
  const asked: unknown[] = [];
  await withInvite(
    (path, body) => {
      asked.push(body);
      return onlyValidTokenIsKnown(path, body);
    },
    async (container, dom) => {
      assert.match(container.textContent ?? "", expectedCopy1);
      await refresh(dom, (again) => assert.match(again.textContent ?? "", expectedCopy4), "#token=");
      const before = asked.length;
      await refresh(dom, (again) => assert.match(again.textContent ?? "", expectedCopy4));
      assert.equal(asked.length, before, "nothing is saved, so nothing is asked");
    }
  );
});

test("a token is saved only after the server has not called it unavailable", async () => {
  await withInvite(
    onlyValidTokenIsKnown,
    async (container, dom) => {
      assert.match(container.textContent ?? "", expectedCopy4);
      assert.equal(dom.window.sessionStorage.getItem("dataconnect-invite-token"), null, "a made-up link is never saved");
    },
    "#token=made-up-token"
  );
});

test("a refused password or a taken name does not use up the invite, and only success does", async () => {
  const calls: string[] = [];
  let outcome: "taken" | "joined" = "taken";
  await withInvite(
    (path) => {
      calls.push(path);
      if (path === previewPath) return Response.json(preview);
      return outcome === "taken"
        ? Response.json({ error: { code: "sign_in_name_taken", message: "That name is taken. Try another." } }, { status: 409 })
        : Response.json({ recoveryCode: "SYNTHETIC-RECOVERY-CODE", signedIn: true, signInName: "maya" }, { status: 201 });
    },
    async (container, dom) => {
      await act(async () => button(container, "Continue").click());
      const passwordField = container.querySelector<HTMLInputElement>('[name="password"]');
      assert.ok(passwordField);
      passwordField.value = "a synthetic password for the invite";
      await act(async () => button(container, "Continue").click());
      assert.match(container.textContent ?? "", /That name is taken/);
      await refresh(dom, (again) => assert.match(again.textContent ?? "", expectedCopy1));

      outcome = "joined";
      await act(async () => button(container, "Continue").click());
      assert.equal(container.querySelector("h1")?.textContent, "Save your recovery code");
      // The invite is spent: a refresh finds no invite, asks the server nothing, and keeps no code.
      const before = calls.length;
      await refresh(dom, (again) => {
        assert.match(again.textContent ?? "", expectedCopy4);
        assert.doesNotMatch(again.textContent ?? "", /SYNTHETIC-RECOVERY-CODE/);
      });
      assert.equal(calls.length, before);
    }
  );
});

test("the sign-in name starts from the name", async () => {
  await withInvite(
    (path) => (path === previewPath ? Response.json({ ...preview, name: "María José Rivera" }) : assert.fail("no accept here")),
    async (container) => {
      await act(async () => button(container, "Continue").click());
      assert.equal(container.querySelector<HTMLInputElement>('[name="name"]')?.value, "María José Rivera");
      assert.equal(container.querySelector<HTMLInputElement>('[name="signInName"]')?.value, "maria");
    }
  );
  assert.equal(suggestSignInName("Maya Rivera"), "maya");
  assert.equal(suggestSignInName("  Zoë-Ann  Q"), "zoe-ann");
  assert.equal(suggestSignInName("Åsa"), "asa");
  assert.equal(suggestSignInName("李"), "", "a name with no usable letters starts the field empty");
  assert.equal(suggestSignInName("X"), "", "one letter is too short for a sign-in name");
});

test("the password box says what it takes before any error, and Show reveals the password", async () => {
  await withInvite(
    () => Response.json(preview),
    async (container) => {
      await act(async () => button(container, "Continue").click());
      assert.equal(container.querySelector('[role="alert"]'), null);
      assert.equal(container.querySelector("#invite-password-hint")?.textContent, "At least 15 characters.");
      const password = container.querySelector<HTMLInputElement>('[name="password"]');
      assert.equal(password?.type, "password");
      await act(async () => button(container, "Show").click());
      assert.equal(container.querySelector<HTMLInputElement>('[name="password"]')?.type, "text");
    }
  );
});

test("the recovery step gives the approved sentence, says the code is shown once, offers Copy and Download as two buttons, and uses the product checkbox", async () => {
  await withInvite(
    (path) =>
      path === previewPath
        ? Response.json(preview)
        : Response.json({ recoveryCode: "SYNTHETIC-RECOVERY-CODE", signedIn: true, signInName: "maya" }, { status: 201 }),
    async (container) => {
      await act(async () => button(container, "Continue").click());
      const passwordField = container.querySelector<HTMLInputElement>('[name="password"]');
      assert.ok(passwordField);
      passwordField.value = "a synthetic password for the invite";
      await act(async () => button(container, "Continue").click());
      const text = container.textContent ?? "";
      assert.match(text, /If you lose your password and have no device still signed in, you’ll need this code\./);
      assert.match(text, /Save this code now\. You won’t see it again\./);
      assert.doesNotMatch(text, /download a copy of your data/i);
      const code = container.querySelector('.rr-g-copy code');
      assert.equal(code?.textContent, "SYNTHETIC-RECOVERY-CODE");
      assert.equal(code?.parentElement?.querySelector("button"), null, "the code box holds no button of its own");
      const row = container.querySelector(".rr-g-buttons");
      assert.deepEqual(Array.from(row?.children ?? []).map((item) => item.textContent), ["Copy", "Download as a file"]);
      assert.ok(container.querySelector("label.rr-g-check input[type='checkbox']"));
    }
  );
});

/** Accept the invite with a password and land on the recovery-code step. */
async function reachRecoveryStep(container: HTMLElement, password: string) {
  await act(async () => button(container, "Continue").click());
  // With a sign-in service, Continue first offers a choice of method; without one it goes straight to the password form (#1168).
  const setPassword = Array.from(container.querySelectorAll("button")).find((candidate) => candidate.textContent === "Set a password");
  if (setPassword) await act(async () => setPassword.click());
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
      assert.equal(help.labels?.[0]?.textContent?.trim(), "Also let Sam help if I lose this code.");
      const detail = container.querySelector(`#${help.getAttribute("aria-describedby")}`);
      assert.match(detail?.textContent ?? "", /An admin can make a one-use link/);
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
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /Couldn’t turn on sign-in help/);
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
/** From the invite's first page to a sent join: Continue, a password, Continue. */
async function join(container: HTMLElement) {
  await act(async () => button(container, "Continue").click());
  const passwordField = container.querySelector<HTMLInputElement>('[name="password"]');
  assert.ok(passwordField, "the password step");
  passwordField.value = "a synthetic password for the invite";
  await act(async () => button(container, "Continue").click());
}

test("a join refused because the person signed in elsewhere shows the signed-in screen at once, while the name lookup waits", async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, STILL_LOADING_DELAY_MS);
    return deadline.signal;
  });
  account.hang = true;
  try {
    await withInvite(
      (path) => path === previewPath
        ? Response.json(preview)
        : Response.json({ error: { code: "already_signed_in" } }, { status: 409 }),
      async (container) => {
        await join(container);
        // The lookup has not answered, and the screen is already there, ready to use.
        assert.equal(container.querySelector("h1")?.textContent, "You’re already signed in");
        assert.equal(container.querySelector("form"), null);
        assert.equal(button(container, "Sign out").disabled, false);
        await act(async () => deadline.abort());
        assert.equal(container.querySelector("h1")?.textContent, "You’re already signed in", "a lookup that ends without a name leaves it out");
      }
    );
  } finally {
    account.hang = false;
  }
});

test("a join refused because the person signed in elsewhere names them once the lookup answers", async () => {
  await withInvite(
    (path) => path === previewPath
      ? Response.json(preview)
      : Response.json({ error: { code: "already_signed_in" } }, { status: 409 }),
    async (container) => {
      await join(container);
      await act(async () => new Promise((settle) => setTimeout(settle, 0)));
      assert.equal(container.querySelector("h1")?.textContent, "You’re signed in as Sam");
    }
  );
});

/**
 * A join is on its way when a newer link opens. `joinAnswer` is what the join gets back; `first` says whether it lands
 * before or after the newer link's check answers.
 */
async function joinOverlapsNewLink(
  joinAnswer: () => Response,
  first: "join" | "new link",
  check: (container: HTMLElement, dom: JSDOM, joined: unknown[]) => Promise<void> | void,
) {
  const newToken = "a-newer-invitation-token";
  let landJoin: (() => void) | undefined;
  let landNewLink: (() => void) | undefined;
  const joined: unknown[] = [];
  await withInvite(
    (path, body) => {
      if (path === acceptPath) {
        joined.push((body as { token: string }).token);
        // The first join is held; a later one, for the newer invite, goes through.
        if (joined.length > 1) return Response.json({ recoveryCode: "SYNTHETIC-RECOVERY-CODE", signedIn: true, signInName: "maya" }, { status: 201 });
        return new Promise<Response>((resolve) => {
          landJoin = () => resolve(joinAnswer());
        });
      }
      assert.equal(path, previewPath);
      if ((body as { token: string }).token !== newToken) return Response.json(preview);
      return new Promise<Response>((resolve) => {
        landNewLink = () => resolve(Response.json({ ...preview, invitedBy: "Rae" }));
      });
    },
    async (container, dom) => {
      const settle = () => new Promise((done) => dom.window.setTimeout(done, 0));
      await join(container);
      assert.ok(landJoin, "the join is on its way");
      await act(async () => {
        dom.window.location.hash = `#token=${newToken}`;
        await settle();
      });
      assert.ok(landNewLink, "the newer link is being checked");
      for (const land of first === "join" ? [landJoin, landNewLink] : [landNewLink, landJoin]) {
        await act(async () => {
          land();
          await settle();
        });
      }
      await check(container, dom, joined);
    }
  );
}

for (const first of ["join", "new link"] as const) {
  for (const [refusal, answer] of [
    ["an ended invite", () => Response.json({ error: { code: "invite_unavailable" } }, { status: 404 })],
    ["already signed in", () => Response.json({ error: { code: "already_signed_in" } }, { status: 409 })],
    ["a failure", () => Response.json({ error: { code: "server_error" } }, { status: 500 })],
  ] as const) {
    test(`a join refused (${refusal}) after a newer link opened changes nothing, when the ${first} answers first`, async () => {
      await joinOverlapsNewLink(answer, first, async (container, dom, joined) => {
        assert.match(container.textContent ?? "", /Rae invited you/, "the newer link's invite stays on the page");
        assert.doesNotMatch(container.textContent ?? "", expectedCopy4);
        assert.doesNotMatch(container.textContent ?? "", /signed in|Couldn’t confirm/);
        assert.equal(dom.window.sessionStorage.getItem("dataconnect-invite-token"), "a-newer-invitation-token", "the tab keeps the newer invite");
        // The newer invite is whole: its password step carries no earlier problem, and joining uses its token.
        await act(async () => button(container, "Continue").click());
        assert.doesNotMatch(container.textContent ?? "", /Couldn’t confirm/, "no problem from the earlier join");
        const passwordField = container.querySelector<HTMLInputElement>('[name="password"]');
        assert.ok(passwordField, "the newer invite's password step");
        passwordField.value = "a synthetic password for the invite";
        await act(async () => button(container, "Continue").click());
        assert.deepEqual(joined, [token, "a-newer-invitation-token"]);
        assert.equal(container.querySelector("h1")?.textContent, "Save your recovery code");
      });
    });
  }
  test(`a join that went through leads to its recovery code even after a newer link opened, when the ${first} answers first`, async () => {
    await joinOverlapsNewLink(
      () => Response.json({ recoveryCode: "SYNTHETIC-RECOVERY-CODE", signedIn: true, signInName: "maya" }, { status: 201 }),
      first,
      (container, dom) => {
        assert.equal(container.querySelector("h1")?.textContent, "Save your recovery code");
        assert.match(container.textContent ?? "", /SYNTHETIC-RECOVERY-CODE/);
        assert.doesNotMatch(container.textContent ?? "", /Rae invited you/);
        assert.notEqual(dom.window.sessionStorage.getItem("dataconnect-invite-token"), token, "the used invite is not kept");
      }
    );
  });
}
