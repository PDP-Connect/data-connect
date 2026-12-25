/* biome-ignore-all lint/style/noNonNullAssertion: These fixed practice fixtures have the asserted rows and controls. */
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { after, afterEach, mock, test } from "node:test";
import { JSDOM } from "jsdom";

const THREE_REQUESTS_RE = /3 requests/;
const NOT_READ_LATELY_RE = /more apps, not read in 30 days/;
const ONE_NOT_READ_LATELY_RE = /1 more app, not read in 30 days/;

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/apps",
  pretendToBeVisual: true,
});
for (const name of [
  "window",
  "self",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Text",
  "Event",
  "KeyboardEvent",
  "MouseEvent",
  "CustomEvent",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "window" || name === "self" ? dom.window : dom.window[name],
  });
}
const React = await import("react");
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true });
// biome-ignore lint/correctness/noUndeclaredDependencies: The workspace root supplies the same React test tools used by the existing consent runtime tests.
const { render, fireEvent, cleanup, within } = await import("@testing-library/react");
const navigation = await import("next/navigation");
mock.module("next/navigation", {
  namedExports: {
    ...navigation,
    useRouter: () => ({
      refresh() {
        return 0;
      },
    }),
    usePathname: () => "/apps",
  },
});
type Review = (clientId: string) => Promise<{ grants: readonly import("../lib/ref-client.ts").AccessEndingGrant[] }>;
let calls: { action: string; client_id: string; dispositions: Record<string, string> }[] = [];
let review: Review = async () => ({ grants: [] });
let failEnding: ((clientId: string) => boolean) | undefined;
mock.module("./remove-app-action.ts", {
  namedExports: {
    removeAppAction: () => assert.fail("the list ends access through the reviewed ending"),
    reviewAppEndingAction: (clientId: string) => review(clientId),
    endAppAccessAction: async (input: (typeof calls)[number]) => {
      calls.push(input);
      if (failEnding?.(input.client_id)) throw new Error("fixture failure");
      return { complete: true, grants: [] };
    },
  },
});
mock.module("server-only", { namedExports: {} });
mock.module("../components/recordroom-shell-with-palette.tsx", {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => children },
});
mock.module("../history/server-day.ts", {
  namedExports: { readPersonLanguage: async () => "en-US", readPersonZone: async () => 0 },
});
const refClient = await import("../lib/ref-client.ts");
mock.module("../lib/ref-client.ts", {
  namedExports: { ...refClient, listOwnerIssuedClients: async () => ({ data: [], has_more: false }) },
});
const { AppsForSource, AppsGroups } = await import("./apps-groups.tsx");
const { PendingApprovalRow } = await import("./pending-approval-row.tsx");
const { buildAppPractice } = await import("./app-practice.ts");
const { appsReadingConnection, groupGrantAccessByApp } = await import("./app-access.ts");
const { practiceEndingReview } = await import("./practice-ending.ts");
const { approvalEndingTerms, approvalRetention } = await import("@pdpp/display");
type App = ReturnType<typeof buildAppPractice>["apps"][number];
/** The server lists each app's access as the practice page does, except where a test says otherwise. */
const reviewOf = (apps: readonly App[]): Review => async (clientId) => {
  const app = apps.find(({ clientIds }) => clientIds.includes(clientId));
  return app ? practiceEndingReview(app)(clientId) : { grants: [] };
};
const settle = () => React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
/** Open the question and wait until the access list is read. */
const openQuestion = async (view: ReturnType<typeof render>, count: number) => {
  fireEvent.click(view.getByRole("button", { name: `Remove access for ${count} app${count === 1 ? "" : "s"}` }));
  await settle();
  return view.getByRole("alertdialog");
};
const submitOf = (question: Element) => question.querySelector<HTMLButtonElement>("button[data-ending-submit]")!;
const pick = (question: Element, choice: "keep" | "delete") => fireEvent.click(question.querySelector(`[data-ending-choice="${choice}"]`)!);
test("source-filtered Apps includes full-access readers instead of an empty message", () => {
  const view = render(React.createElement(AppsForSource, {
    apps: [],
    fullAccess: { id: "full-access", heading: "Full access", rows: [{ id: "tool", title: "My tool" }] },
    fullAccessKnown: true,
    language: "en-US",
    now: Date.now(),
    sourceName: "Mail",
  }));
  assert.ok(view.getByText("My tool"));
  assert.equal(view.queryByText("No app can read your data yet."), null);
});

type Registration = import("../lib/ref-client.ts").AppAccess;

/** A raw registration shaped like the one the Apps page loads, as in the reference implementation's app-access read. */
function registration(id: string, patch: Partial<Registration> = {}): Registration {
  return {
    client_id: id,
    client_name: "ChatGPT",
    return_host: "chatgpt.com",
    return_host_from: "web_redirect",
    returns_to_this_computer: false,
    domain_control_verified: true,
    reads_last_7_days: 0,
    sources: [
      {
        source: { kind: "connector", id: "gmail", connector_id: "gmail", connection_id: "mail" },
        kinds: ["messages"],
        in_force: true,
        first_issued_at: "2026-01-01T00:00:00Z",
        expires_at: null,
        stopped_at: null,
        stopped_reason: null,
        last_read_at: "2026-12-05T00:00:00Z",
        grant_ids: [id],
        active_grant_ids: [id],
        package_ids: [],
      },
    ],
    ...patch,
  };
}
afterEach(() => {
  cleanup();
  calls = [];
  review = async () => ({ grants: [] });
  failEnding = undefined;
});
after(() => dom.window.close());

test("one search filters unused, stopped and waiting apps", () => {
  const { apps } = buildAppPractice("forty-eight");
  const stopped = { ...apps[0]!, name: "Stopped practice", hrefId: "stopped", presentationIdentity: "fixture.stopped", state: "stopped" as const };
  const view = render(
    React.createElement(AppsGroups, {
      now: Date.now(),
      apps: [...apps, stopped],
      waiting: [
        { name: "Waiting practice", place: "waiting.example", node: React.createElement("p", {}, "Waiting practice") },
      ],
    })
  );
  fireEvent.change(view.getByRole("searchbox", { name: "Find an app" }), { target: { value: "Stopped practice" } });
  assert.ok(view.getByText("Stopped practice"));
  assert.equal(view.queryByText("Waiting practice"), null);
  assert.equal(view.queryByText("ChatGPT"), null);
});
test("a group's row is found by searchable text that belongs only to another registration", () => {
  // The rows are built the way the Apps page builds them: raw registrations through the real mapper,
  // so the group's identity is the one `verifiedPresentationIdentity` computes, never a written one.
  const now = Date.now();
  const at = (days: number) => new Date(now - days * 86_400_000).toISOString();
  // One verified app signed in twice: the same verified https address and name, a different sign-in address each time.
  const firstSignIn = registration("https://chatgpt.com/metadata/first", { sources: [{ ...registration("https://chatgpt.com/metadata/first").sources[0]!, last_read_at: at(30) }] });
  const secondSignIn = registration("https://chatgpt.com/metadata/second", { sources: [{ ...registration("https://chatgpt.com/metadata/second").sources[0]!, last_read_at: at(2) }] });
  const unrelated = registration("cli_harbor", {
    client_name: "Harbor Weather",
    return_host: "harbor.example",
    domain_control_verified: false,
    sources: [{ ...registration("cli_harbor").sources[0]!, last_read_at: at(1) }],
  });
  const grouped = groupGrantAccessByApp([firstSignIn, secondSignIn, unrelated], now);
  assert.equal(grouped.length, 3);
  const { apps: practice } = buildAppPractice("forty-eight");
  const view = render(React.createElement(AppsGroups, { now, apps: [...grouped, ...practice.slice(1)] }));
  const secondSignInHref = `/apps/${encodeURIComponent("https://chatgpt.com/metadata/second")}`;
  // The two sign-ins are one row: the newer one, with the earlier one folded under it.
  assert.equal(view.container.querySelectorAll(`a[href="${secondSignInHref}"]`).length, 1);
  assert.ok(view.getByText("Harbor Weather"));
  // "chatgpt.com ChatGPT" is only in the group's combined text: the older sign-in's address followed by its name.
  // A search that looked only at the group's first member would not find the row.
  fireEvent.change(view.getByRole("searchbox", { name: "Find an app" }), { target: { value: "chatgpt.com ChatGPT" } });
  assert.equal(view.container.querySelectorAll(`a[href="${secondSignInHref}"]`).length, 1);
  assert.ok(view.getByText("ChatGPT"));
  assert.equal(view.queryByText("Harbor Weather"), null);
});

test("bulk removal starts empty and names exactly the chosen apps", async () => {
  const { apps } = buildAppPractice("forty-eight");
  review = reviewOf(apps);
  const view = render(React.createElement(AppsGroups, { now: Date.now(), apps }));
  fireEvent.click(view.getByRole("button", { name: NOT_READ_LATELY_RE }));
  fireEvent.click(view.getByRole("button", { name: "Remove access for several apps" }));
  const ticks = view.getAllByRole("checkbox");
  assert.ok(ticks.every(tick => !(tick as HTMLInputElement).checked));
  assert.equal((view.getByRole("button", { name: "Remove access for 0 apps" }) as HTMLButtonElement).disabled, true);
  fireEvent.click(ticks[0]!);
  fireEvent.click(ticks[2]!);
  const question = await openQuestion(view, 2);
  const chosen = [ticks[0]!,ticks[2]!].map(tick=>apps.find(app=>app.hrefId===(tick as HTMLInputElement).value)!);
  for (const app of chosen) {
    assert.ok(question.textContent?.includes(app.name));
    for (const source of app.sources) assert.ok(question.textContent?.includes(source), `${app.name}: ${source} is named before the button`);
  }
  assert.equal(within(question).getAllByText("It will no longer read:").length, 2, "one list for each chosen app");
  assert.equal(calls.length,0);
  assert.equal(submitOf(question).disabled,true,"no answer about the data, no removal");
  pick(question, "delete");
  await React.act(async()=>fireEvent.click(submitOf(question)));
  assert.deepEqual(new Set(calls.map(({ client_id }) => client_id)), new Set(chosen.map((app) => app.clientIds[0])));
  assert.ok(calls.every(({ action, dispositions }) => action === "disconnect_client" && Object.values(dispositions).every((answer) => answer === "delete")));
  assert.equal(view.queryByRole("alertdialog"), null);
});
test("several apps: each shows what ends and what already ended, and the answer is recorded for both", async () => {
  const { apps } = buildAppPractice("one");
  const common = { ...apps[0]!, since: "2026-10-01", lastRead: null };
  const pair = [
    { ...common, hrefId: "first", name: "First app", place: "first.example", presentationIdentity: "fixture.first", clientIds: ["cli_first"] },
    { ...common, hrefId: "second", name: "Second app", place: "second.example", presentationIdentity: "fixture.second", clientIds: ["cli_second"] },
  ];
  const listed = (name: string, id: string, limit: { max_duration: string; on_expiry: string } | null, ended: boolean) => {
    const terms = approvalEndingTerms(name, [approvalRetention(name, limit)], limit);
    return {
      grant_id: id, source_id: ended ? "notes" : "gmail", issued_at: "2026-10-01T00:00:00Z", access_mode: "continuous",
      read_state: ended ? "revoked" as const : "active" as const, ended_at: ended ? "2026-11-01T00:00:00Z" : null,
      effect: ended ? "record" as const : "end" as const, disposition_required: true, stage: "offered" as const,
      options: { keep: { statements: terms.keep, retention_limit: limit }, delete: { statements: terms.delete } },
    };
  };
  const month = { max_duration: "P30D", on_expiry: "delete" };
  review = async (clientId) => ({ grants: clientId === "cli_first"
    ? [listed("First app", "first-now", month, false), listed("First app", "first-before", month, true)]
    : [listed("Second app", "second-now", null, false)] });
  const view = render(React.createElement(AppsGroups, { now: Date.parse("2026-12-06"), apps: pair }));
  fireEvent.click(view.getByRole("button", { name: "Remove access for several apps" }));
  fireEvent.click(view.getByRole("button", { name: "Tick all" }));
  const question = await openQuestion(view, 2);
  const first = within(question).getByRole("region", { name: "First app · first.example" });
  const second = within(question).getByRole("region", { name: "Second app · second.example" });
  assert.ok(within(first).getByText("It will no longer read:"));
  assert.match(within(first).getByText("Access that already ended").closest("section")!.textContent ?? "", /Notes · allowed .+ · Removed/);
  assert.ok(within(second).getByText("It will no longer read:"));
  assert.equal(within(second).queryByText("Access that already ended"), null);

  pick(question, "keep");
  const terms = [...question.querySelectorAll('[data-ending-terms="keep"] p')].map((line) => line.textContent ?? "");
  assert.deepEqual(terms.filter((line) => /limit for keeping|promises to delete/.test(line)), [
    `First app · first.example: ${approvalRetention("First app", month)}`,
    `Second app · second.example: ${approvalRetention("Second app", null)}`,
  ]);
  assert.equal(terms.filter((line) => /only for the approved purpose/.test(line)).length, 1, "what is the same for every app is said once");
  await React.act(async () => fireEvent.click(submitOf(question)));
  assert.deepEqual(calls, [
    { action: "disconnect_client", client_id: "cli_first", dispositions: { "first-now": "keep", "first-before": "keep" } },
    { action: "disconnect_client", client_id: "cli_second", dispositions: { "second-now": "keep" } },
  ]);
});
test("a keep-or-delete answer never carries over to a different set of apps", async () => {
  const { apps } = buildAppPractice("forty-eight");
  review = reviewOf(apps);
  const view = render(React.createElement(AppsGroups, { now: Date.now(), apps }));
  fireEvent.click(view.getByRole("button", { name: NOT_READ_LATELY_RE }));
  fireEvent.click(view.getByRole("button", { name: "Remove access for several apps" }));
  const ticks = view.getAllByRole("checkbox");
  const ask = async (count: number) => {
    const question = await openQuestion(view, count);
    assert.equal(question.querySelectorAll("input:checked").length, 0, "nothing is chosen for the person");
    assert.equal(submitOf(question).disabled, true);
    pick(question, "delete");
    assert.equal(submitOf(question).disabled, false);
    return question;
  };
  fireEvent.click(ticks[0]!);
  const first = await ask(1);
  fireEvent.click([...first.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!);
  fireEvent.click(ticks[1]!);
  await ask(2);
  fireEvent.click(ticks[2]!);
  assert.equal(view.queryByRole("alertdialog"), null, "changing the apps closes the question");
  await ask(3);
});
test("unused registrations grouped under a recent sibling can still be removed", async () => {
  const { apps } = buildAppPractice("one");
  const common = { ...apps[0]!, since: "2026-10-01", presentationIdentity: "fixture.shared", name: "Shared app" };
  const recent = { ...common, hrefId: "recent", place: "recent.example", lastRead: "2026-12-05" };
  const dormant = { ...common, hrefId: "dormant", place: "dormant.example", lastRead: null };
  review = reviewOf([dormant]);
  const view = render(React.createElement(AppsGroups, {
    now: Date.parse("2026-12-06"), apps: [recent, dormant],
  }));
  fireEvent.click(view.getByRole("button", { name: "1 older approval, not used in 30 days" }));
  fireEvent.click(view.getByRole("button", { name: "Remove access for several apps" }));
  assert.deepEqual(view.getAllByRole<HTMLInputElement>("checkbox").map((tick) => tick.value), ["dormant"]);
  fireEvent.click(view.getByRole("button", { name: "Tick all" }));
  const dialog = await openQuestion(view, 1);
  assert.ok(dialog.textContent?.includes("dormant.example"));
  assert.equal(dialog.textContent?.includes("recent.example"), false);
  assert.ok(within(dialog).getByText("Shared app keeps its other access."));
  assert.doesNotMatch(dialog.textContent ?? "", /can’t read anything new/, "it still reads through the registration that stays");
  assert.match(dialog.textContent ?? "", /It must delete it, also data any other access leaves out, within 30 days/);
  assert.match(dialog.textContent ?? "", /can’t check that it did\. It can still read and keep what any other access covers\./);
  assert.equal(calls.length, 0);
});

test("filtering after Tick all discards hidden selections", async () => {
  const { apps } = buildAppPractice("one");
  review = reviewOf(apps);
  const common = { ...apps[0]!, since: "2026-10-01" };
  const recent = Array.from({ length: 9 }, (_, i) => ({
    ...common, hrefId: `recent-${i}`, name: `Recent ${i}`, presentationIdentity: `fixture.recent.${i}`, lastRead: "2026-12-05",
  }));
  const dormant = [
    { ...common, hrefId: "visible", name: "Visible app", place: "visible.example", presentationIdentity: "fixture.visible", lastRead: null },
    { ...common, hrefId: "hidden", name: "Hidden app", place: "hidden.example", presentationIdentity: "fixture.hidden", lastRead: null },
  ];
  const view = render(React.createElement(AppsGroups, {
    now: Date.parse("2026-12-06"), apps: [...recent, ...dormant],
  }));
  fireEvent.click(view.getByRole("button", { name: "2 more apps, not read in 30 days" }));
  fireEvent.click(view.getByRole("button", { name: "Remove access for several apps" }));
  fireEvent.click(view.getByRole("button", { name: "Tick all" }));
  assert.ok(view.getByRole("button", { name: "Remove access for 2 apps" }));
  const filter = view.getByRole("searchbox", { name: "Find an app" });
  fireEvent.change(filter, { target: { value: "visible.example" } });
  assert.deepEqual(view.getAllByRole<HTMLInputElement>("checkbox").map((tick) => [tick.value, tick.checked]), [["visible", true]]);
  const question = await openQuestion(view, 1);
  assert.ok(question.textContent?.includes("visible.example"));
  assert.equal(question.textContent?.includes("hidden.example"), false);
  fireEvent.change(filter, { target: { value: "" } });
  assert.equal(view.queryByRole("alertdialog"), null);
  assert.equal(view.getByRole<HTMLInputElement>("checkbox", { name: "Remove access for Hidden app" }).checked, false);
});

test("merged waiting requests put Cancel and every request in the same question", () => {
  const { approvals } = buildAppPractice("waiting-three");
  const view = render(
    React.createElement(PendingApprovalRow, {
      approval: approvals[0]!,
      requests: approvals,
      appName: "ChatGPT",
      denyAction: () => Promise.resolve(),
    })
  );
  assert.ok(view.getByText(THREE_REQUESTS_RE));
  assert.ok(view.getByRole("link",{name:"2 more requests"}));
  assert.equal(view.queryByRole("link",{name:"Review request 2"}),null);
  fireEvent.click(view.getByRole("button", { name: "Don’t allow" }));
  const question = view.getByRole("alertdialog");
  assert.ok(question.contains(view.getByRole("button", { name: "Cancel" })));
  assert.equal(JSON.parse(question.querySelector<HTMLInputElement>('input[name="requests"]')!.value).length, 3);
});

test("when one app could not be removed, the question stays, reads the list again and asks again", async () => {
  const { apps } = buildAppPractice("forty-eight");
  const ended = new Set<string>();
  const list = reviewOf(apps);
  review = async (clientId) => ended.has(clientId) ? { grants: [] } : list(clientId);
  const view = render(React.createElement(AppsGroups, { now: Date.now(), apps }));
  fireEvent.click(view.getByRole("button", { name: NOT_READ_LATELY_RE }));
  fireEvent.click(view.getByRole("button", { name: "Remove access for several apps" }));
  const ticks = view.getAllByRole("checkbox");
  fireEvent.click(ticks[0]!);
  fireEvent.click(ticks[1]!);
  const question = await openQuestion(view, 2);
  const names = () => within(question).getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
  const before = names();
  assert.equal(before.length, 2);
  // The first app ends, the second one fails.
  failEnding = (clientId) => { if (ended.size > 0) return true; ended.add(clientId); return false; };
  pick(question, "keep");
  await React.act(async () => fireEvent.click(submitOf(question)));
  await settle();
  assert.equal(view.getByRole("alert").textContent, "Access could not be removed completely. Check the list again.");
  assert.equal(calls.length, 2);
  assert.deepEqual(names(), before.slice(1), "only the app that still has access is asked about");
  assert.equal(question.querySelectorAll("input:checked").length, 0, "the old answer is not sent again");
  assert.equal(submitOf(question).disabled, true);
  failEnding = undefined;
  pick(question, "keep");
  await React.act(async () => fireEvent.click(submitOf(question)));
  assert.equal(calls.length, 3);
  assert.equal(calls[2]?.client_id, calls[1]?.client_id);
  assert.equal(view.queryByRole("alertdialog"), null);
});

test("an app that was removed here and approved again is listed as reading, also after another app is removed", async () => {
  const { apps } = buildAppPractice("one");
  const app = (name: string, grantId: string, since: string) => ({
    ...apps[0]!, since, lastRead: null, hrefId: name, name: `${name} app`, place: `${name.toLowerCase()}.example`,
    presentationIdentity: `fixture.${name}`, clientIds: [name],
    sourceAccess: apps[0]!.sourceAccess.map((source) => ({ ...source, in_force: true, active_grant_ids: [grantId] })),
  });
  const now = Date.parse("2026-12-06T18:00:00Z");
  const list = (first: ReturnType<typeof app>) => {
    const listed = [first, app("Second", "second", "2026-10-01"), app("Third", "third", "2026-10-01")];
    review = reviewOf(listed);
    return React.createElement(AppsGroups, { now, apps: listed });
  };
  const remove = async (name: string) => {
    if (!view.queryAllByRole("checkbox").length) fireEvent.click(view.getByRole("button", { name: "Remove access for several apps" }));
    fireEvent.click(view.getByRole("checkbox", { name: `Remove access for ${name} app` }));
    const question = await openQuestion(view, 1);
    pick(question, "keep");
    await React.act(async () => fireEvent.click(submitOf(question)));
    assert.equal(view.queryByRole("alertdialog"), null);
  };
  const reads = (name: string) => view.queryAllByRole("link", { name: new RegExp(`^${name} app`) }).length > 0;
  const old = app("First", "old", "2026-10-01");
  const view = render(list(old));
  await remove("First");
  view.rerender(list(old));
  assert.equal(view.queryByRole("checkbox", { name: "Remove access for First app" }), null, "a page that is not refreshed yet does not bring the ended access back");
  view.rerender(list(app("First", "new", "2026-12-06")));
  assert.ok(reads("First"), "approved again");
  if (view.queryAllByRole("button", { name: NOT_READ_LATELY_RE }).length && !view.queryAllByRole("checkbox").length) fireEvent.click(view.getByRole("button", { name: NOT_READ_LATELY_RE }));
  await remove("Second");
  assert.ok(reads("First"), "still listed after another app was removed");
});

test("when the second of three apps fails, the first shows as ended and only the other two are asked about again", async () => {
  const { apps } = buildAppPractice("one");
  const three = ["First", "Second", "Third"].map((name) => ({
    ...apps[0]!, since: "2026-10-01", lastRead: null, hrefId: name, name: `${name} app`, place: `${name.toLowerCase()}.example`,
    presentationIdentity: `fixture.${name}`, clientIds: [name],
  }));
  const ended = new Set<string>();
  review = async (clientId) => {
    const terms = approvalEndingTerms(`${clientId} app`, [approvalRetention(`${clientId} app`, null)], null);
    const over = ended.has(clientId);
    return { grants: [{
      grant_id: `${clientId}-grant`, source_id: "gmail", issued_at: "2026-10-01T12:00:00Z", access_mode: "continuous",
      read_state: over ? "revoked" : "active", ended_at: over ? "2026-12-06T12:00:00Z" : null, effect: over ? "record" : "end",
      disposition_required: !over, ...(over && { disposition: "keep" as const }), stage: "offered",
      options: { keep: { statements: terms.keep, retention_limit: null }, delete: { statements: terms.delete } },
    }] };
  };
  failEnding = (clientId) => { if (clientId === "Second") return true; ended.add(clientId); return false; };
  const view = render(React.createElement(AppsGroups, { now: Date.parse("2026-12-06T18:00:00Z"), apps: three }));
  fireEvent.click(view.getByRole("button", { name: "Remove access for several apps" }));
  fireEvent.click(view.getByRole("button", { name: "Tick all" }));
  const question = await openQuestion(view, 3);
  pick(question, "keep");
  await React.act(async () => fireEvent.click(submitOf(question)));
  await settle();
  assert.deepEqual(calls.map(({ client_id }) => client_id), ["First", "Second"], "nothing is sent after the one that failed");
  assert.equal(view.getByRole("alert").textContent, "Access could not be removed completely. Check the list again.");
  const listOf = (name: string) => within(within(question).getByRole("region", { name: `${name} app · ${name.toLowerCase()}.example` }));
  assert.ok(within(question).getByText("Remove access for 2 apps?"), "the title counts the apps that still have access");
  assert.equal(submitOf(question).textContent, "Remove access for 2 apps");
  assert.ok(listOf("First").getByText("Access that already ended"));
  assert.ok(listOf("First").getByText(/Removed · You let it keep the data/));
  assert.equal(listOf("First").queryByText("It will no longer read:"), null);
  for (const name of ["Second", "Third"]) {
    assert.ok(listOf(name).getByText("It will no longer read:"));
    assert.equal(listOf(name).queryByText(/Removed/), null, `${name} is not shown as removed`);
  }
  assert.equal(submitOf(question).disabled, true, "the old answer is not sent again");
  fireEvent.click(within(question).getByRole("button", { name: "Choose for each one" }));
  assert.deepEqual([...question.querySelectorAll("legend")].map((legend) => legend.textContent), [
    "What happens to the data Second app · second.example has from Gmail?",
    "What happens to the data Third app · third.example has from Gmail?",
  ]);
});

test("one filter box sits above Full access and searches it as well as the apps", () => {
  const { apps } = buildAppPractice("forty-eight");
  const fullAccess = { id: "full-access", heading: "Full access", rows: [{ id: "key", title: "Backup script", second: "Can read everything · Made 30 Nov", href: "/server-checks/access-for-scripts-and-tools" }] };
  const view = render(React.createElement(AppsGroups, { now: Date.now(), apps, fullAccess }));
  const box = view.getByRole("searchbox", { name: "Find an app" });
  const heading = view.getByText("Full access");
  assert.ok(box.compareDocumentPosition(heading) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
  fireEvent.change(box, { target: { value: "no such thing" } });
  assert.equal(view.queryByText("Backup script"), null);
  fireEvent.change(box, { target: { value: "backup" } });
  assert.ok(view.getByText("Backup script"));
});

test("the list displays verified addresses without a general warning", () => {
  const { apps } = buildAppPractice("forty-eight");
  const mixed = apps.slice(0, 8).map((app, index) => index < 6
    ? { ...app, verified: false, verifiedHost: null }
    : { ...app, verified: true, verifiedHost: "chatgpt.com" });
  const view = render(React.createElement(AppsGroups, { now: Date.now(), apps: mixed }));
  const text = view.container.textContent ?? "";
  assert.doesNotMatch(text, /not confirmed/);
  assert.doesNotMatch(text, /couldn.t confirm who runs these apps/);
  assert.equal(text.match(/Connected through chatgpt\.com · verified/g)?.length, 2);
  assert.doesNotMatch(text, /not verified/i);
});

test("the Apps count is the number of apps, not their approvals", () => {
  const { apps } = buildAppPractice("one");
  const six = Array.from({ length: 6 }, (_, index) => ({ ...apps[0]!, hrefId: `app-${index}`, presentationIdentity: `fixture.active.${index}`, name: `App ${index}`, clientIds: [`a${index}`, `b${index}`, `c${index}`] }));
  const view = render(React.createElement(AppsGroups, { now: Date.now(), apps: six }));
  assert.ok(view.getByText("Can read your data · 6"));
});

test("No longer have access is folded by default and shows at most three when opened", () => {
  const { apps } = buildAppPractice("one");
  const gone = Array.from({ length: 5 }, (_, index) => ({ ...apps[0]!, hrefId: `gone-${index}`, presentationIdentity: `fixture.stopped.${index}`, name: `Gone ${index}`, state: "stopped" as const, stoppedReason: "removed" as const, stoppedAt: `2026-12-0${index + 1}T00:00:00Z` }));
  const view = render(React.createElement(AppsGroups, { now: Date.now(), apps: [...apps, ...gone] }));
  assert.equal(view.queryByText("Gone 4"), null);
  assert.equal(view.queryByRole("heading", { name: "No longer have access" }), null);
  fireEvent.click(view.getByRole("button", { name: /5 apps no longer have access/ }));
  assert.equal(view.container.querySelectorAll('a[href^="/apps/gone-"]').length, 3);
  assert.ok(view.getByText("Gone 4"));
  assert.equal(view.queryByText("Gone 0"), null);
});

test("the Apps page shows three readers for a known source and the ordinary list for an unknown one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-06T00:00:00Z") });
  const inventory = new Map([["mail", "Gmail"], ["music", "Music"]]);
  const registrations = [
    registration("https://chatgpt.com/metadata/first"),
    registration("https://chatgpt.com/metadata/second"),
    registration("https://chatgpt.com/metadata/elsewhere", {
      sources: [{
        ...registration("https://chatgpt.com/metadata/elsewhere").sources[0]!,
        source: { kind: "connector", id: "music-service", connector_id: "music-service", connection_id: "music" },
        last_read_at: "2026-12-05T12:00:00Z",
      }],
    }),
    registration("https://mail-reader.example/client.json", { client_name: "Mail Reader", return_host: "mail-reader.example" }),
    registration("https://archive.example/client.json", { client_name: "Archive Reader", return_host: "archive.example" }),
    registration("https://music-reader.example/client.json", {
      client_name: "Music Reader",
      return_host: "music-reader.example",
      sources: [{
        source: { kind: "connector", id: "music-service", connector_id: "music-service", connection_id: "music" },
        kinds: ["records"], in_force: true, first_issued_at: "2026-01-01T00:00:00Z", expires_at: null,
        stopped_at: null, stopped_reason: null, last_read_at: "2026-12-05T00:00:00Z",
        grant_ids: ["music-grant"], active_grant_ids: ["music-grant"], package_ids: [],
      }],
    }),
  ];
  const apps = groupGrantAccessByApp(registrations, Date.now(), [], inventory);
  t.mock.module("./load-apps.ts", {
    namedExports: {
      loadApps: async () => ({ apps, approvals: [], clock: null, connectorDetailsUnavailable: false, sourceNames: inventory }),
      loadRefusedApp: async () => null,
    },
  });
  const { default: AppsPage } = await import("./page.tsx");
  const page = (source: string) => AppsPage({ searchParams: Promise.resolve({ source }) });
  const view = render(await page("mail"));
  assert.ok(view.getByRole("heading", { name: "Apps that can read Gmail" }));
  assert.equal(view.getByRole("link", { name: "Show all apps" }).getAttribute("href"), "/apps");
  for (const name of ["ChatGPT", "Mail Reader", "Archive Reader"]) assert.ok(view.getByText(name));
  assert.equal(view.queryByText("Music Reader"), null);
  const readerLinks = [...view.container.querySelectorAll('a[data-row="app"]')];
  assert.equal(readerLinks.length, 3);
  assert.ok(readerLinks.every((link) => !link.getAttribute("href")?.endsWith("elsewhere")));
  view.rerender(await page("no-such-source"));
  assert.equal(view.queryByRole("heading", { name: "Apps that can read Gmail" }), null);
  assert.equal(view.queryByRole("link", { name: "Show all apps" }), null);
  for (const name of ["ChatGPT", "Mail Reader", "Archive Reader", "Music Reader"]) assert.ok(view.getByText(name));
});

test("the source filter uses owner inventory and exact current connection rows, not a shared label", () => {
  const inventory = new Map([["work", "Mail"], ["personal", "Mail"], ["empty", "Unused source"]]);
  const [reader] = groupGrantAccessByApp([registration("synthetic-reader", { client_name: "Reader" })]);
  assert.ok(reader);
  const [row] = reader.sourceAccess;
  assert.ok(row);
  const work = { ...reader, name: "Work only", sourceAccess: [{ ...row, source: { ...row.source, connection_id: "work" } }] };
  const personal = { ...reader, name: "Personal only", sourceAccess: [{ ...row, source: { ...row.source, connection_id: "personal" } }] };
  const multiple = { ...reader, name: "Both", sourceAccess: [{ ...row, source: { ...row.source, connection_id: null }, connection_ids: ["work", "personal"] }] };
  const ended = { ...work, name: "Ended work access", sourceAccess: [{ ...work.sourceAccess[0]!, in_force: false }] };
  const outOfInventory = { ...work, name: "Outside inventory", sourceAccess: [{ ...row, source: { ...row.source, connection_id: "not-listed" } }] };
  const applications = [work, personal, multiple, ended, outOfInventory];
  assert.deepEqual(appsReadingConnection(applications, inventory, "work")?.apps.map(({ name }) => name), ["Work only", "Both"]);
  assert.deepEqual(appsReadingConnection(applications, inventory, "personal")?.apps.map(({ name }) => name), ["Personal only", "Both"]);
  assert.deepEqual(appsReadingConnection(applications, inventory, "empty"), { name: "Unused source", apps: [] });
  assert.equal(appsReadingConnection(applications, inventory, "not-listed"), null);
});

function twoRegistrations() {
  const base = buildAppPractice("one").apps[0]!;
  const current = { ...base, hrefId: "current", state: "reading" as const, presentationIdentity: "verified-app", since: "2026-09-01T00:00:00Z", lastRead: "2026-09-02T00:00:00Z" };
  const earlier = { ...current, hrefId: "earlier", state: "stopped" as const, lastRead: "2026-11-25T12:00:00Z" };
  return { current, earlier, now: Date.parse("2026-11-26T12:00:00Z") };
}

test("a list that draws only what reads now groups an app by the newest read of every registration", () => {
  const { current, earlier, now } = twoRegistrations();
  // The fold is a button only beside an app that did read lately.
  const fresh = { ...current, hrefId: "fresh", name: "Fresh app", presentationIdentity: "another-app", lastRead: "2026-11-25T00:00:00Z" };
  const alone = render(React.createElement(AppsGroups, { now, apps: [current, fresh] }));
  assert.ok(alone.queryByRole("button", { name: ONE_NOT_READ_LATELY_RE }));
  cleanup();
  const joined = render(React.createElement(AppsGroups, { now, apps: [current, fresh], registrations: [current, earlier, fresh] }));
  assert.equal(joined.queryByRole("button", { name: ONE_NOT_READ_LATELY_RE }), null);
});

test("the list for one source says the newest read over the registrations it is given", () => {
  const { current, earlier, now } = twoRegistrations();
  const shown = (apps: typeof current[], registrations?: (typeof current | typeof earlier)[]) => {
    const view = render(React.createElement(AppsForSource, {
      apps, ...(registrations ? { registrations } : {}), fullAccess: { id: "full-access", heading: "Full access", rows: [] },
      fullAccessKnown: true, language: "en-US", now, sourceName: "Mail",
    }));
    const text = view.container.textContent;
    cleanup();
    return text;
  };
  const newest = shown([{ ...current, lastRead: earlier.lastRead }]);
  assert.notEqual(shown([current]), newest);
  assert.equal(shown([current], [current, earlier]), newest);
});

test("a row names one data source and counts two or more", async () => {
  const { appReadsPhrase } = await import("./app-rows.tsx");
  const base = buildAppPractice("one").apps[0]!;
  assert.equal(appReadsPhrase({ ...base, sources: ["Steam · Game room"], readsAllSources: false }), "Steam · Game room");
  assert.equal(appReadsPhrase({ ...base, sources: ["Steam · Game room", "Steam · Reading room"], sourceCount: 2, readsAllSources: false }), "2 data sources");
});
