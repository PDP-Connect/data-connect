// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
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

test("the only owner with sign-in off can open People, Data source updates, and How people sign in", async (t) => {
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
  const sessions = await fetch(`${reference.asUrl}/owner/sessions`, { headers: { Accept: "application/json" } });
  assert.equal(sessions.status, 404);
  assert.equal((await sessions.json()).error.code, "owner_sessions_disabled");
  const roster = await fetch(`${reference.asUrl}/owner/people`, { headers: { Accept: "application/json" } });
  assert.equal(roster.status, 200);
  assert.equal((await roster.json()).people.length, 1);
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

  const { default: People } = await import("./people/page.tsx");
  const { default: Updates } = await import("./data-source-updates/page.tsx");
  const { default: SignIn } = await import("./how-people-sign-in/page.tsx");
  const people = pageMarkup(await People());
  assert.match(people, /Just you so far/);
  assert.match(people, /Turn on sign-in to invite other people/);
  assert.doesNotMatch(people, /Invite someone/);
  assert.ok(React.isValidElement(await Updates()));
  const signIn = pageMarkup(await SignIn({ searchParams: Promise.resolve({}) }));
  assert.match(signIn, /Turn on sign-in to set up a sign-in service/);
  assert.doesNotMatch(signIn, /Loading sign-in settings/);
});
