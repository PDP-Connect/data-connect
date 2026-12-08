// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";

Object.assign(globalThis, { React });

let cookie = "";
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({
      get: (name: string) => cookie.startsWith(`${name}=`)
        ? { name, value: cookie.slice(name.length + 1) }
        : undefined,
    }),
    headers: async () => new Headers({ host: "localhost" }),
  },
});

const pages = [
  ["/settings/people", () => import("./people/page.tsx")],
  ["/settings/remote-access", () => import("./remote-access/page.tsx")],
  ["/server-checks", () => import("../server-checks/page.tsx")],
  ["/server-checks/technical", () => import("../server-checks/technical/page.tsx")],
  ["/server-checks/sign-in-apps-for-data-sources", () => import("../server-checks/sign-in-apps-for-data-sources/page.tsx")],
  ["/server-checks/access-for-scripts-and-tools/technical", () => import("../server-checks/access-for-scripts-and-tools/technical/page.tsx")],
] as const;

test("each server management page opens for the admin and answers Page not found to the person they invited", async (t) => {
  // Keep the reference server outside the console's TypeScript program, as in
  // owner-token-admission.harness.ts.
  const worldModule: string = "../../../../../../reference-implementation/test/helpers/people/world.ts";
  const { startPeopleWorld } = await import(worldModule) as {
    startPeopleWorld(opts: { soloOwner: true }): Promise<{
      asUrl: string;
      rsUrl: string;
      close(): Promise<void>;
      people: { A: { sessionCookie: string } };
    }>;
  };
  const world = await startPeopleWorld({ soloOwner: true });
  t.after(() => world.close());
  process.env.PDPP_AS_URL = world.asUrl;
  process.env.PDPP_RS_URL = world.rsUrl;

  const admin = world.people.A.sessionCookie;
  const post = (path: string, body: object, session?: string) =>
    fetch(new URL(path, world.asUrl), {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(session ? { Cookie: session } : {}),
      },
      redirect: "manual",
    });
  const first = await post("/owner/people/first-invite", { signInName: "ada" }, admin);
  assert.equal(first.status, 200);
  assert.equal((await first.json() as { invitingAllowed: boolean }).invitingAllowed, true);
  const invite = await post("/owner/people/invites", { name: "Bea" }, admin);
  assert.equal(invite.status, 201);
  const { link } = await invite.json() as { link: string };
  const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token");
  assert.ok(token);
  const accepted = await post("/owner/invite/accept", {
    token, signInName: "bea", password: "a password specific to the invited person",
  });
  assert.equal(accepted.status, 201);
  const member = accepted.headers.getSetCookie()
    .find((entry) => entry.startsWith("pdpp_owner_session="))?.split(";", 1)[0];
  assert.ok(member);

  const openPage = async (load: typeof pages[number][1]) => {
    const { default: Page } = await load();
    const props = { searchParams: Promise.resolve({}) };
    // People has no search inputs and uses its own roster's not-found response.
    return (Page as (input: typeof props) => Promise<React.JSX.Element>)(props);
  };
  const signInRequired = (error: { digest?: string }) =>
    Boolean(error.digest?.startsWith("NEXT_REDIRECT;") && error.digest.includes("/owner/login"));

  for (const [path, load] of pages) {
    await t.test(path, async () => {
      const open = () => openPage(load);
      cookie = member;
      await assert.rejects(open, { digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
      cookie = "";
      await assert.rejects(open, signInRequired);
      cookie = admin;
      assert.ok(React.isValidElement(await open()));
    });
  }

  const roster = await fetch(new URL("/owner/people?view=management", world.asUrl), {
    headers: { Accept: "application/json", Cookie: admin },
  });
  assert.equal(roster.status, 200);
  const { people } = await roster.json() as { people: { id: string; signInName: string }[] };
  const person = people.find(({ signInName }) => signInName === "bea");
  assert.ok(person);
  for (const action of ["pause", "remove"]) {
    const changed = await post(`/owner/people/${person.id}/access`, { action }, admin);
    assert.equal(changed.status, 204);
    cookie = member;
    for (const [path, load] of pages) {
      await assert.rejects(() => openPage(load), signInRequired, `${action}: ${path}`);
    }
  }
});
