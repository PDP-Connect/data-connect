// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// "Help Maya sign in again" on the desktop, when the address Maya's browser used was the only one other devices
// could open and it is gone. The admin is pointed to the Forgot password page, which offers Maya only ways that work, and no
// link is made. The server is real; only the desktop's address list is a stand-in (no verified route, no
// configured local-network address).
import assert from "node:assert/strict";
import { mock, test } from "node:test";

let cookie = "";
mock.module("server-only", { exports: {} });
mock.module("next/cache", { exports: { revalidatePath: () => {} } });
mock.module("next/headers", {
  exports: {
    cookies: async () => ({
      get: (name: string) => cookie.startsWith(`${name}=`) ? { name, value: cookie.slice(name.length + 1) } : undefined,
    }),
    headers: async () => new Headers({ host: "localhost" }),
  },
});
mock.module("../settings-host.ts", { exports: { isManagedDesktopHost: () => true } });
mock.module("../reachability-forward.ts", { exports: { forwardReachability: () => ({ result: { ok: true, data: { routes: [] } } }) } });

interface World {
  asUrl: string;
  rsUrl: string;
  backend: "sqlite" | "postgres";
  close(): Promise<void>;
  people: Record<"A" | "B", { sessionCookie: string }>;
}

test("with no address left that another device can open, the admin is pointed to the Forgot password page and no link is made", async (t) => {
  const worldModule: string = "../../../../../../../reference-implementation/test/helpers/people/world.ts";
  const { startPeopleWorld, B_PASSWORD } = await import(worldModule) as {
    startPeopleWorld(opts: { appManagedPassword: true }): Promise<World>;
    B_PASSWORD: string;
  };
  const world = await startPeopleWorld({ appManagedPassword: true });
  const configured = process.env.PDPP_REFERENCE_ORIGIN;
  t.after(async () => {
    if (configured === undefined) delete process.env.PDPP_REFERENCE_ORIGIN;
    else process.env.PDPP_REFERENCE_ORIGIN = configured;
    await world.close();
  });
  t.diagnostic(`Help-link address exercised on ${world.backend}`);
  delete process.env.PDPP_REFERENCE_ORIGIN;
  process.env.PDPP_AS_URL = world.asUrl;
  process.env.PDPP_RS_URL = world.rsUrl;
  const here = new URL(world.asUrl).origin;
  const turnedOn = await fetch(new URL("/owner/sign-in-help", world.asUrl), {
    method: "POST",
    body: JSON.stringify({ on: true, currentPassword: B_PASSWORD }),
    headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: world.people.B.sessionCookie, Origin: here },
  });
  assert.equal(turnedOn.status, 204);

  const admin = world.people.A.sessionCookie;
  const roster = await (await fetch(new URL("/owner/people?view=management", world.asUrl), {
    headers: { Accept: "application/json", Cookie: admin },
  })).json() as { people: { id: string; signInName: string | null }[] };
  const b = roster.people.find((person) => person.signInName === "bea");
  assert.ok(b);

  cookie = admin;
  const { helpSignIn } = await import("./people-actions.ts");
  const { helpLinkAddressGone } = await import("../sign-in-help/sign-in-help-words.ts");
  // The dialog names the person, as the People list shows them; the action only says why no link was made.
  assert.deepEqual(await helpSignIn(b.id), { ok: false, addressGone: true });
  // The ruled words (design lead, #1418). B has no recovery code here, so the advice does not depend on one.
  assert.equal(helpLinkAddressGone("Bea"),
    "Bea turned on sign-in help at an address this server no longer uses, so a link would not work. They can find other ways back in on the Forgot password page.");

  const activity = await (await fetch(new URL("/owner/sign-in-help/activity", world.asUrl), {
    headers: { Accept: "application/json", Cookie: admin },
  })).json() as { events: { kind: string }[] };
  assert.deepEqual(activity.events.filter((event) => event.kind === "issued"), [], "no link was made");
});
