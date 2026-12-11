// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { issueSessionCookie, recordFetches, startReference } from "../lib/owner-token-admission.harness.ts";

Object.assign(globalThis, { React });
let ownerSessionCookie: string | undefined;
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({
      get: (name: string) => name === "pdpp_owner_session" && ownerSessionCookie
        ? { name, value: ownerSessionCookie }
        : undefined,
    }),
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
  const scratch = await mkdtemp(join(tmpdir(), "open-owner-pages-"));
  const referenceOptions = {
    storageBackend,
    dbPath: join(scratch, "people.sqlite"),
    databaseUrl: configuredPostgresTestUrl,
    startClientEventDeliveryWorker: false,
  };
  // The server records its identity in this database and keeps the matching file in its data folder. The test
  // restarts the server on the same database, so the data folder must outlive each start, as it does on a real install.
  const previousDataDir = process.env.PDPP_DATA_DIR;
  process.env.PDPP_DATA_DIR = join(scratch, "data");
  let reference = await startReference({ ...referenceOptions, ownerAuthPassword: "" });
  let referenceIsOpen = true;
  t.after(async () => {
    if (referenceIsOpen) await reference.stop();
    if (previousDataDir === undefined) delete process.env.PDPP_DATA_DIR;
    else process.env.PDPP_DATA_DIR = previousDataDir;
    await rm(scratch, { recursive: true, force: true });
    if (configuredPostgresTestUrl) {
      // The identity file goes with `scratch`, so the database forgets the identity it pinned; the next test
      // on this database (the runner gives one database to both page-access files) starts a new server.
      await sqlAll("UPDATE people_install_state SET instance_identity_fingerprint = NULL WHERE singleton = 1 RETURNING singleton", []);
      const { closePostgresStorage } = await import(`${referenceDir}/server/postgres-storage.ts`) as {
        closePostgresStorage(): Promise<void>;
      };
      await closePostgresStorage();
    }
  });
  const { sqlAll, previewPeopleInvite } = await import(
    `${referenceDir}/server/stores/people-store.ts`
  ) as {
    sqlAll<Rows = { person_id: string }>(sql: string, params: readonly unknown[]): Promise<Rows[]>;
    previewPeopleInvite(token: string): Promise<{ invitedBy: string | null } | null>;
  };
  const chosenName = "Maya Chen";
  const owners = await sqlAll<{ person_id: string; subject_id: string }>("UPDATE people SET name = ?, name_source = 'typed' RETURNING person_id, subject_id", [chosenName]);
  assert.equal(owners.length, 1);
  const owner = owners[0];
  assert.ok(owner);

  const sessions = await fetch(`${reference.asUrl}/owner/sessions`, { headers: { Accept: "application/json" } });
  assert.equal(sessions.status, 404);
  const sessionInventory = await sessions.json();
  assert.equal(sessionInventory.error.code, "owner_sessions_disabled");
  assert.equal(sessionInventory.isAdmin, true);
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
  // The only person names themself here with sign-in off, starting from the name the menu shows. The "Your name"
  // label names exactly one element, and that element is the textbox.
  const nameControl = (markup: string) => {
    const view = new JSDOM(markup);
    try {
      const { document } = view.window;
      const label = [...document.querySelectorAll("label")].find((candidate) => candidate.textContent === "Your name");
      if (!label) return null;
      const target = label.getAttribute("for") ?? "";
      const named = document.querySelectorAll(`[id="${target}"]`);
      const control = named[0] as HTMLInputElement | undefined;
      return { named: named.length, tag: control?.tagName, type: control?.getAttribute("type"), value: control?.value };
    } finally {
      view.window.close();
    }
  };
  assert.deepEqual(nameControl(password), { named: 1, tag: "INPUT", type: "text", value: "Maya Chen" });
  assert.match(password, /href="\/settings\/how-people-sign-in"/);
  await t.test("with sign-in off, Settings and My sign-in offer no password reveal", () => {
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
  const people = pageMarkup(await People({ searchParams: Promise.resolve({}) }));
  assert.match(people, /Maya Chen/);
  assert.match(people, /To invite other people, turn on sign-in/);
  assert.match(people, /href="\/settings\/how-people-sign-in"/);
  assert.doesNotMatch(people, /Invite someone/);
  assert.ok(React.isValidElement(await Updates()));
  const signIn = pageMarkup(await SignIn({ searchParams: Promise.resolve({}) }));
  assert.match(signIn, /Turn on sign-in before setting up a sign-in service/);
  assert.match(signIn, /href="\/owner\/login#turn-on-sign-in"/);
  assert.doesNotMatch(signIn, /Loading sign-in settings/);
  const otherManagementPages = [
    () => import("./remote-access/page.tsx"),
    () => import("../server-checks/page.tsx"),
    () => import("../server-checks/technical/page.tsx"),
    () => import("../server-checks/sign-in-apps-for-data-sources/page.tsx"),
    () => import("../server-checks/access-for-scripts-and-tools/technical/page.tsx"),
  ] as const;
  for (const load of otherManagementPages) {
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
  for (const body of ['{"error":{"code":"not_found"}}', '{"error":{"code":"owner_sessions_disabled"}}', "Not found"]) {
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

  const paused = { id: "person_open_paused", name: "Paula Example", signInName: "paula-hidden", contact: "paula-hidden@example.test" };
  const removed = { id: "person_open_removed", name: "Rami Example", signInName: "rami-hidden", contact: "rami-hidden@example.test" };
  const issuer = "https://people-open.example.test";
  const now = Math.floor(Date.now() / 1000);
  await sqlAll("INSERT INTO people_oidc_config (slot, revision, issuer, client_id, label) VALUES ('active', ?, ?, ?, ?) RETURNING revision",
    ["open-roster-fixture", issuer, "open-roster-client", "Example sign-in"]);
  for (const person of [paused, removed]) {
    await sqlAll(`INSERT INTO people (person_id, subject_id, name, name_source, sign_in_name, created_at, paused_at, removed_at)
      VALUES (?, ?, ?, 'typed', ?, ?, ?, ?) RETURNING person_id`,
    [person.id, person.id, person.name, person.signInName, now, person === paused ? now : null, person === removed ? now : null]);
    // A link proven under the active client: People shows the contact of a proven link only (#1168).
    await sqlAll("INSERT INTO people_oidc_identities (issuer, oidc_subject, person_id, contact, client_id) VALUES (?, ?, ?, ?, ?) RETURNING person_id",
      [issuer, person.id, person.id, person.contact, "open-roster-client"]);
  }
  const rosterRead = (cookie?: string) => fetch(`${reference.asUrl}/owner/people?view=management`, {
    headers: { Accept: "application/json", ...(cookie ? { Cookie: cookie } : {}) },
  });
  const privateWords = [paused, removed].flatMap(({ name, signInName, contact }) => [name, signInName, contact]);
  const storageFixtures = [
    { id: "cin_open_admin_size", subject: owner.subject_id, name: chosenName, bytes: 137_000_000, shown: "137 MB" },
    { id: "cin_open_paused_size", subject: paused.id, name: paused.name, bytes: 281_000_000, shown: "281 MB" },
    { id: "cin_open_removed_size", subject: removed.id, name: removed.name, bytes: 463_000_000, shown: "463 MB" },
  ];
  const connectorId = "https://test.pdpp.dev/connectors/open-people-storage";
  const measuredAt = new Date(now * 1000).toISOString();
  const emptySourceId = "cin_open_admin_empty";
  const addSource = (id: string, subject: string) => sqlAll(
    `INSERT INTO connector_instances (connector_instance_id, owner_subject_id, connector_id, display_name,
      source_kind, source_binding_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'manual', ?, ?, ?) RETURNING connector_instance_id`,
    [id, subject, connectorId, id, id, measuredAt, measuredAt],
  );
  await sqlAll("INSERT INTO connectors (connector_id, manifest, created_at) VALUES (?, ?, ?) RETURNING connector_id",
    [connectorId, JSON.stringify({ connector_id: connectorId, streams: [], version: "1.0.0" }), measuredAt]);
  for (const { id, subject, bytes } of storageFixtures) {
    await addSource(id, subject);
    // A pending recount: the new projection is larger than the last full amount.
    await sqlAll(`INSERT INTO retained_size_connection (connector_instance_id, connector_id, measured_at,
      measured_bytes, current_record_json_bytes, dirty, initialised, generation, measured_generation)
      VALUES (?, ?, ?, ?, ?, 1, 1, 2, 1) RETURNING connector_instance_id`,
    [id, connectorId, measuredAt, bytes, bytes + 1000]);
  }
  await addSource(emptySourceId, owner.subject_id);

  await t.test("open People shows only the administrator’s last measured storage figure", async () => {
    const response = await rosterRead();
    assert.equal(response.status, 200);
    const roster = await response.json();
    assert.deepEqual(Object.keys(roster).sort(), ["invites", "people"]);
    assert.deepEqual(roster.invites, []);
    assert.deepEqual(roster.people.map(({ name, storageBytes }: { name: string; storageBytes: number }) =>
      ({ name, storageBytes })), [{ name: chosenName, storageBytes: 137_000_000 }]);
    assert.deepEqual(Object.values(roster.people[0]).filter((value) => typeof value === "number"), [137_000_000]);
    const view = new JSDOM(pageMarkup(await People({ searchParams: Promise.resolve({}) })));
    try {
      const { document } = view.window;
      assert.equal(document.querySelectorAll('section[aria-label="People"] li').length, 1);
      const text = document.body.textContent ?? "";
      const withoutMeasurementDate = text.replace(/\s+·\s+measured [A-Za-z]{3} \d{1,2}\b/gu, "");
      assert.match(withoutMeasurementDate, /137\s+MB/u);
      assert.deepEqual(withoutMeasurementDate.match(/\d+/g), ["137"], "no other amount, total, or count is displayed");
      assert.doesNotMatch(text, /space used by everyone|\b(?:two|three) people\b/i);
    } finally {
      view.window.close();
    }
  });


  await t.test("open Storage shows only the administrator’s own figure and no server total", async () => {
    const { default: Storage } = await import("./storage/page.tsx");
    const view = new JSDOM(pageMarkup(await Storage()));
    try {
      const { document } = view.window;
      assert.equal(document.querySelector('[data-row="server-total"]'), null, "the total covers everyone's data");
      const text = document.body.textContent ?? "";
      const withoutMeasurementDate = text.replace(/\s+·\s+measured [A-Za-z]{3} \d{1,2}\b/gu, "");
      assert.match(withoutMeasurementDate, /137\s+MB/u);
      assert.deepEqual(withoutMeasurementDate.match(/\d+/g), ["137"], "no other amount, total, or count is displayed");
    } finally {
      view.window.close();
    }
  });

  await t.test("open People returns only the administrator and hides retained people and pending invites", async () => {
    await sqlAll("INSERT INTO people_invites (invite_id, token_hash, inviter_id, name, expires_at) VALUES (?, ?, ?, ?, ?) RETURNING invite_id",
      [inviteId, tokenHash, owner.person_id, "Pending Open Fixture", now + 3600]);
    try {
      const response = await rosterRead();
      assert.equal(response.status, 200);
      const body = await response.text();
      const html = pageMarkup(await People({ searchParams: Promise.resolve({}) }));
      for (const word of [...privateWords, "Pending Open Fixture"]) {
        assert.ok(!body.includes(word), `the response omits ${word}`);
        assert.ok(!html.includes(word), `the page omits ${word}`);
      }
      const { people, invites } = JSON.parse(body);
      assert.deepEqual(people.map(({ name }: { name: string }) => name), [chosenName]);
      assert.deepEqual(invites, []);
      assert.equal((html.match(/Maya Chen/g) ?? []).length, 1);
      assert.match(html, /To invite other people, turn on sign-in/);
    } finally {
      await sqlAll("DELETE FROM people_invites WHERE invite_id = ? RETURNING invite_id", [inviteId]);
    }

    for (const [path, body] of [
      ["/owner/people/invites", { name: "No Invite" }],
      [`/owner/people/${paused.id}/access`, { action: "pause" }],
      [`/owner/people/${paused.id}/access`, { action: "remove" }],
      ["/owner/people/first-invite", { signInName: "no-rename" }],
    ] as const) {
      const response = await fetch(`${reference.asUrl}${path}`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 401, path);
    }
  });

  const searchParams = Promise.resolve({});
  const management = [
    () => People({ searchParams: Promise.resolve({}) }), () => Updates(), () => SignIn({ searchParams }),
    ...otherManagementPages.map((load) => async () => (await load()).default({ searchParams })),
  ];
  const { default: NotFound } = await import("../not-found.tsx");
  const { default: ForDevelopers } = await import("./for-developers/page.tsx");
  const { default: Technical } = await import("./technical/page.tsx");
  const managementLinks = /href="\/(?:settings\/(?:people|data-source-updates|how-people-sign-in|remote-access)|server-checks(?:\/(?:technical|sign-in-apps-for-data-sources|access-for-scripts-and-tools\/technical))?)(?:[?#][^"]*)?"/;
  const setupLink = /href="\/owner\/login#turn-on-sign-in">Turn on sign-in to manage this server\.<\/a>/;
  const { CommandPaletteProvider } = await import("../components/command-palette.tsx");
  const shellMarkup = (page: React.ReactElement) => renderToStaticMarkup(
    React.createElement(AppRouterContext.Provider, { value: { refresh() {} } as never },
      React.createElement(CommandPaletteProvider, { children: page }),
    ),
  );
  const notFound = { digest: "NEXT_HTTP_ERROR_FALLBACK;404" };
  for (const [name, admin, ownerPausedAt, secondPausedAt] of [
    ["two active people", 1, null, null],
    ["one active person who is not an administrator", 0, null, now],
    ["no active people", 1, now, now],
  ] as const) {
    await t.test(`open management is refused with ${name}`, async () => {
      await sqlAll("UPDATE people SET is_admin = ?, paused_at = ? WHERE person_id = ? RETURNING person_id", [admin, ownerPausedAt, owner.person_id]);
      await sqlAll("UPDATE people SET paused_at = ? WHERE person_id = ? RETURNING person_id", [secondPausedAt, paused.id]);
      for (const Page of [...management, () => AddSource({ searchParams })]) {
        const fetches = recordFetches();
        try {
          await assert.rejects(Page, notFound);
          assert.match(shellMarkup(React.createElement(NotFound)), /Page not found/);
          const paths = fetches.calls.map((url) => new URL(url).pathname);
          assert.ok(paths.includes("/owner/sessions"));
          assert.deepEqual(paths.filter((path) => path !== "/owner/session" && path !== "/owner/sessions"), []);
        } finally {
          fetches.restore();
        }
      }
      const settings = shellMarkup(await Settings({}));
      const password = shellMarkup(await Password({}));
      assert.match(settings, setupLink);
      assert.match(password, setupLink);
      // "Your name" belongs to the person the menu shows: the only active person, administrator or not. With two
      // active people or nobody, nobody can be chosen, so there is no field.
      if (name === "one active person who is not an administrator") assert.equal(nameControl(password)?.tag, "INPUT");
      else assert.equal(nameControl(password), null);
      const developers = pageMarkup(await ForDevelopers());
      assert.match(developers, /href="\/server-checks\/access-for-scripts-and-tools"/);
      const technical = pageMarkup(await Technical());
      assert.match(technical, /Technical details for Settings/);
      for (const markup of [settings, password, developers, technical]) {
        assert.doesNotMatch(markup, managementLinks);
      }
      for (const path of ["/owner/people", "/owner/people/first-invite"]) {
        const response = await fetch(`${reference.asUrl}${path}`, { headers: { Accept: "application/json" } });
        assert.equal(response.status, 401, `server refuses ${path}`);
      }
    });
  }

  await t.test("the signed-in administrator sees all three people and their sign-in details", async () => {
    const signInName = "maya-open-test";
    await sqlAll("UPDATE people SET is_admin = 1, paused_at = NULL, sign_in_name = ? WHERE person_id = ? RETURNING person_id", [signInName, owner.person_id]);
    // The console reads its server origins once, so keep them across the sign-in restart.
    const asPort = Number(new URL(reference.asUrl).port);
    const rsPort = Number(new URL(reference.rsUrl).port);
    await reference.stop();
    referenceIsOpen = false;
    const password = "a fixture password for the local administrator";
    reference = await startReference({ ...referenceOptions, asPort, rsPort, ownerAuthPassword: password });
    referenceIsOpen = true;
    try {
      const cookie = await issueSessionCookie(reference.asUrl, password, signInName);
      ownerSessionCookie = cookie;
      const response = await rosterRead(`pdpp_owner_session=${cookie}`);
      assert.equal(response.status, 200);
      const { people } = await response.json() as { people: { name: string; signInName: string; signInContact: string; state: string; storageBytes: number }[] };
      assert.equal(people.length, 3);
      for (const [fixture, state] of [[paused, "paused"], [removed, "being removed"]] as const) {
        const person = people.find(({ name }) => name === fixture.name);
        assert.equal(person?.signInName, fixture.signInName);
        assert.equal(person?.signInContact, fixture.contact);
        assert.equal(person?.state, state);
      }
      const view = new JSDOM(pageMarkup(await People({ searchParams: Promise.resolve({}) })));
      try {
        const rows = [...view.window.document.querySelectorAll('section[aria-label="People"] li')];
        assert.equal(rows.length, 3);
        for (const { name, bytes, shown } of storageFixtures) {
          assert.equal(people.find((person) => person.name === name)?.storageBytes, bytes);
          const row = rows.find((row) => row.textContent?.includes(name));
          const measured = [...row?.querySelectorAll("p") ?? []].find((cell) =>
            cell.textContent?.replace(/\s/gu, " ").includes(`${shown} · measured `)
          );
          assert.ok(measured, `${name} shows their own last measured figure, ${shown}, with its date`);
        }
      } finally {
        view.window.close();
      }
    } finally {
      ownerSessionCookie = undefined;
      await sqlAll("DELETE FROM retained_size_connection WHERE connector_id = ? RETURNING connector_instance_id", [connectorId]);
      await sqlAll("DELETE FROM connector_instances WHERE connector_id = ? RETURNING connector_instance_id", [connectorId]);
      await sqlAll("DELETE FROM connectors WHERE connector_id = ? RETURNING connector_id", [connectorId]);
      await sqlAll("UPDATE people SET sign_in_name = NULL WHERE person_id = ? RETURNING person_id", [owner.person_id]);
      await sqlAll("DELETE FROM people WHERE person_id IN (?, ?) RETURNING person_id", [paused.id, removed.id]);
      await sqlAll("DELETE FROM people_oidc_config WHERE revision = ? RETURNING revision", ["open-roster-fixture"]);
    }
  });
});
