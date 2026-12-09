// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mock, test } from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { startReference } from "../lib/owner-token-admission.harness.ts";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({ get: () => undefined }),
    headers: async () => new Headers({ host: "localhost" }),
  },
});

function pageMarkup(page: React.ReactElement<{ children?: React.ReactNode }>) {
  return renderToStaticMarkup(React.createElement(AppRouterContext.Provider, {
    value: { refresh() {} } as never,
  }, page.props.children));
}

test("the named sole owner with sign-in off opens Settings, Add a data source and all eight management pages", async (t) => {
  // Resolve the test database through the same guard the reference tests use.
  const referenceDir: string = "../../../../../../reference-implementation";
  const { configuredPostgresTestUrl } = await import(`${referenceDir}/test/helpers/postgres-test-urls.ts`) as {
    configuredPostgresTestUrl: string | undefined;
  };
  const storageBackend = configuredPostgresTestUrl ? "postgres" : "sqlite";
  const reference = await startReference({
    storageBackend,
    databaseUrl: configuredPostgresTestUrl,
    ownerAuthPassword: "",
    startClientEventDeliveryWorker: false,
  });
  t.after(async () => {
    await reference.stop();
    if (configuredPostgresTestUrl) {
      const { closePostgresStorage } = await import(`${referenceDir}/server/postgres-storage.ts`) as {
        closePostgresStorage(): Promise<void>;
      };
      await closePostgresStorage();
    }
  });
  const { sqlAll, previewPeopleInvite } = await import(
    `${referenceDir}/server/stores/people-store.ts`
  ) as {
    sqlAll(sql: string, params: readonly unknown[]): Promise<{ person_id: string }[]>;
    previewPeopleInvite(token: string): Promise<{ invitedBy: string | null } | null>;
  };
  const chosenName = "Maya Chen";
  const owners = await sqlAll("UPDATE people SET name = ?, name_source = 'typed' RETURNING person_id", [chosenName]);
  assert.equal(owners.length, 1);
  const owner = owners[0];
  assert.ok(owner);

  const sessions = await fetch(`${reference.asUrl}/owner/sessions`, { headers: { Accept: "application/json" } });
  assert.equal(sessions.status, 404);
  assert.equal((await sessions.json()).error.code, "owner_sessions_disabled");
  const roster = await fetch(`${reference.asUrl}/owner/people`, { headers: { Accept: "application/json" } });
  assert.equal(roster.status, 200);
  assert.deepEqual((await roster.json()).people.map((person: { name: string }) => person.name), [chosenName]);
  const { readDashboardOwnerAccount } = await import("../lib/owner-account-scope.ts");
  const { payload, scope } = await readDashboardOwnerAccount();
  assert.equal(scope?.kind, "open");
  assert.equal((payload as { name: unknown }).name, chosenName);
  const { OwnerAccountProvider, OwnerAccountScopeBoundary, ShellAccountHeader } = await import("../components/shell-account.tsx");
  const account = renderToStaticMarkup(React.createElement(OwnerAccountScopeBoundary, { answer: payload, scope,
    children: React.createElement(OwnerAccountProvider, { children: React.createElement(ShellAccountHeader) }),
  }));
  assert.match(account, /Maya Chen/);
  assert.doesNotMatch(account, /<form|Sign out/);
  const invite = await fetch(`${reference.asUrl}/owner/people/invites`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Someone" }),
  });
  assert.equal(invite.status, 401, "opening People without sign-in does not permit inviting");
  const { isPostgresStorageBackend } = await import(`${referenceDir}/server/postgres-storage.ts`) as {
    isPostgresStorageBackend(): boolean;
  };
  assert.equal(isPostgresStorageBackend(), storageBackend === "postgres");
  t.diagnostic(`Open owner page guards exercised on ${storageBackend}`);

  const { default: Settings } = await import("./page.tsx");
  const { default: Password } = await import("./password-and-sign-in/page.tsx");
  const { default: AddSource } = await import("../data-sources/add/page.tsx");
  const settings = pageMarkup(await Settings({}));
  for (const href of ["/settings/people", "/settings/data-source-updates", "/settings/how-people-sign-in"]) {
    assert.ok(settings.includes(`href="${href}"`), `Settings links to ${href}`);
  }
  const password = pageMarkup(await Password({}));
  assert.match(password, /Sign-in is off/);
  assert.match(password, /href="\/settings\/how-people-sign-in"/);
  await t.test("with sign-in off, Settings and Password and sign-in offer no password reveal", () => {
    assert.doesNotMatch(settings, /Show password/);
    assert.doesNotMatch(password, /Show password|id="owner-password"/);
  });
  await t.test("with sign-in off, server Settings has no recovery code section", () => {
    assert.doesNotMatch(settings, /Recovery code|Show recovery code/);
  });
  assert.match(pageMarkup(await AddSource({ searchParams: Promise.resolve({}) })), /Add a data source/);

  const { default: People } = await import("./people/page.tsx");
  const { default: Updates } = await import("./data-source-updates/page.tsx");
  const { default: SignIn } = await import("./how-people-sign-in/page.tsx");
  const people = pageMarkup(await People());
  assert.match(people, /Maya Chen/);
  assert.match(people, /To invite other people, turn on sign-in/);
  assert.match(people, /href="\/settings\/how-people-sign-in"/);
  assert.doesNotMatch(people, /Invite someone/);
  assert.ok(React.isValidElement(await Updates()));
  const signIn = pageMarkup(await SignIn({ searchParams: Promise.resolve({}) }));
  assert.match(signIn, /Turn on sign-in before setting up a sign-in service/);
  assert.match(signIn, /href="\/owner\/login"/);
  assert.doesNotMatch(signIn, /Loading sign-in settings/);
  for (const load of [
    () => import("./remote-access/page.tsx"),
    () => import("../server-checks/page.tsx"),
    () => import("../server-checks/technical/page.tsx"),
    () => import("../server-checks/sign-in-apps-for-data-sources/page.tsx"),
    () => import("../server-checks/access-for-scripts-and-tools/technical/page.tsx"),
  ]) {
    const { default: Page } = await load();
    assert.ok(React.isValidElement(await Page({ searchParams: Promise.resolve({}) })));
  }

  // Seed a stored invitation without turning on invitation issuance in this fixture.
  const token = randomBytes(32).toString("base64url");
  const inviteId = `inv_${randomBytes(16).toString("base64url")}`;
  const tokenHash = createHash("sha256").update(token).digest("hex");
  await sqlAll("INSERT INTO people_invites (invite_id, token_hash, inviter_id, name, expires_at) VALUES (?, ?, ?, ?, ?) RETURNING invite_id",
    [inviteId, tokenHash, owner.person_id, "Someone", Math.floor(Date.now() / 1000) + 3600],
  );
  try {
    assert.equal((await previewPeopleInvite(token))?.invitedBy, chosenName);
    const preview = await fetch(`${reference.asUrl}/owner/invite/preview`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    assert.equal(preview.status, 404);
    assert.equal((await preview.json()).error.code, "owner_auth_disabled");
  } finally {
    await sqlAll("DELETE FROM people_invites WHERE invite_id = ? RETURNING invite_id", [inviteId]);
  }

  const { loadOwnerSessionInventory } = await import("./owner-sessions-data.ts");
  const realFetch = globalThis.fetch;
  for (const body of ['{"error":{"code":"not_found"}}', "Not found"]) {
    const fetchMock = mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === `${reference.asUrl}/owner/sessions`
        ? Promise.resolve(new Response(body, { status: 404 }))
        : realFetch(input, init),
    );
    try {
      await assert.rejects(loadOwnerSessionInventory(), /Could not load owner sessions \(404\)/);
    } finally {
      fetchMock.mock.restore();
    }
  }
});
