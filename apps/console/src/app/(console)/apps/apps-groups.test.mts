/* biome-ignore-all lint/style/noNonNullAssertion: These fixed practice fixtures have the asserted rows and controls. */
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { after, afterEach, mock, test } from "node:test";
import { JSDOM } from "jsdom";

const THREE_REQUESTS_RE = /3 requests/;
const NOT_READ_LATELY_RE = /apps that have not read lately/;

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
const { render, fireEvent, cleanup } = await import("@testing-library/react");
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
let calls: unknown[] = [];
let response: {ok:boolean;message:string|null;failedGrantIds?:string[]}={ok:true,message:null};
mock.module("./remove-app-action.ts", {
  namedExports: {
    removeAppAction: (input: unknown) => {
      calls.push(input);
      return Promise.resolve(response);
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
  response={ok:true,message:null};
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
  const view = render(React.createElement(AppsGroups, { now: Date.now(), apps }));
  fireEvent.click(view.getByRole("button", { name: NOT_READ_LATELY_RE }));
  fireEvent.click(view.getByRole("button", { name: "Remove access for several apps" }));
  const ticks = view.getAllByRole("checkbox");
  assert.ok(ticks.every(tick => !(tick as HTMLInputElement).checked));
  assert.equal((view.getByRole("button", { name: "Remove access for 0 apps" }) as HTMLButtonElement).disabled, true);
  fireEvent.click(ticks[0]!);
  fireEvent.click(ticks[2]!);
  fireEvent.click(view.getByRole("button", { name: "Remove access for 2 apps" }));
  const question = view.getByRole("alertdialog");
  const chosen = [ticks[0]!,ticks[2]!].map(tick=>apps.find(app=>app.hrefId===(tick as HTMLInputElement).value)!);
  for (const app of chosen) {
    assert.ok(question.textContent?.includes(app.name));
    for (const source of app.sources) assert.ok(question.textContent?.includes(source), `${app.name}: ${source} is named before the button`);
  }
  assert.equal(question.querySelectorAll("li:not([data-ending-terms] li)").length,2);
  assert.equal(calls.length,0);
  const submit=question.querySelector<HTMLButtonElement>("button[data-ending-submit]")!;
  assert.equal(submit.disabled,true,"no answer about the data, no removal");
  fireEvent.click(question.querySelector('[data-ending-choice="delete"]')!);
  await React.act(async()=>fireEvent.click(submit));
  assert.deepEqual(calls,[{client_ids:chosen.flatMap(app=>app.clientIds),shown_grant_ids:chosen.flatMap(app=>app.grantIds),pdpp_disposition:"delete"}]);
});
test("a keep-or-delete answer never carries over to a different set of apps", () => {
  const { apps } = buildAppPractice("forty-eight");
  const view = render(React.createElement(AppsGroups, { now: Date.now(), apps }));
  fireEvent.click(view.getByRole("button", { name: NOT_READ_LATELY_RE }));
  fireEvent.click(view.getByRole("button", { name: "Remove access for several apps" }));
  const ticks = view.getAllByRole("checkbox");
  const ask = (count: number) => {
    fireEvent.click(view.getByRole("button", { name: `Remove access for ${count} app${count === 1 ? "" : "s"}` }));
    const question = view.getByRole("alertdialog");
    assert.equal(question.querySelectorAll("input:checked").length, 0, "nothing is chosen for the person");
    assert.equal(question.querySelector<HTMLButtonElement>("button[data-ending-submit]")?.disabled, true);
    fireEvent.click(question.querySelector('[data-ending-choice="delete"]')!);
    assert.equal(question.querySelector<HTMLButtonElement>("button[data-ending-submit]")?.disabled, false);
    return question;
  };
  fireEvent.click(ticks[0]!);
  const first = ask(1);
  fireEvent.click([...first.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!);
  fireEvent.click(ticks[1]!);
  ask(2);
  fireEvent.click(ticks[2]!);
  assert.equal(view.queryByRole("alertdialog"), null, "changing the apps closes the question");
  ask(3);
});
test("unused registrations grouped under a recent sibling can still be removed", () => {
  const { apps } = buildAppPractice("one");
  const common = { ...apps[0]!, since: "2026-10-01", presentationIdentity: "fixture.shared", name: "Shared app" };
  const recent = { ...common, hrefId: "recent", place: "recent.example", lastRead: "2026-12-05" };
  const dormant = { ...common, hrefId: "dormant", place: "dormant.example", lastRead: null };
  const view = render(React.createElement(AppsGroups, {
    now: Date.parse("2026-12-06"), apps: [recent, dormant],
  }));
  fireEvent.click(view.getByRole("button", { name: "1 app that has not read lately" }));
  fireEvent.click(view.getByRole("button", { name: "Remove access for several apps" }));
  assert.deepEqual(view.getAllByRole<HTMLInputElement>("checkbox").map((tick) => tick.value), ["dormant"]);
  fireEvent.click(view.getByRole("button", { name: "Tick all" }));
  fireEvent.click(view.getByRole("button", { name: "Remove access for 1 app" }));
  const dialog = view.getByRole("alertdialog");
  assert.ok(dialog.textContent?.includes("dormant.example"));
  assert.equal(dialog.textContent?.includes("recent.example"), false);
  assert.equal(calls.length, 0);
});

test("filtering after Tick all discards hidden selections", () => {
  const { apps } = buildAppPractice("one");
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
  fireEvent.click(view.getByRole("button", { name: "2 apps that have not read lately" }));
  fireEvent.click(view.getByRole("button", { name: "Remove access for several apps" }));
  fireEvent.click(view.getByRole("button", { name: "Tick all" }));
  assert.ok(view.getByRole("button", { name: "Remove access for 2 apps" }));
  const filter = view.getByRole("searchbox", { name: "Find an app" });
  fireEvent.change(filter, { target: { value: "visible.example" } });
  assert.deepEqual(view.getAllByRole<HTMLInputElement>("checkbox").map((tick) => [tick.value, tick.checked]), [["visible", true]]);
  fireEvent.click(view.getByRole("button", { name: "Remove access for 1 app" }));
  assert.equal(view.getByRole("alertdialog").textContent?.includes("hidden.example"), false);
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

test("partial failure names remaining access and retry always reopens the named question",async()=>{
  const {apps}=buildAppPractice("forty-eight");
  const view=render(React.createElement(AppsGroups,{ now: Date.now(), apps}));
  fireEvent.click(view.getByRole("button",{name:NOT_READ_LATELY_RE}));
  fireEvent.click(view.getByRole("button",{name:"Remove access for several apps"}));
  const ticks=view.getAllByRole("checkbox");
  fireEvent.click(ticks[0]!);fireEvent.click(ticks[1]!);
  const failed=apps.find(app=>app.hrefId===(ticks[0] as HTMLInputElement).value)!;
  response={ok:false,message:"Some access could not be removed.",failedGrantIds:failed.grantIds};
  fireEvent.click(view.getByRole("button",{name:"Remove access for 2 apps"}));
  fireEvent.click(view.getByRole("alertdialog").querySelector('[data-ending-choice="keep"]')!);
  await React.act(async()=>fireEvent.click(view.getByRole("alertdialog").querySelector("button[data-ending-submit]")!));
  assert.ok(view.getByRole("alert").textContent?.includes(failed.name));
  const question=view.getByRole("alertdialog");
  const cancel=[...question.querySelectorAll("button")].find(button=>button.textContent==="Cancel")!;
  fireEvent.click(cancel);
  assert.equal(view.queryByRole("alertdialog"),null);
  await React.act(async()=>fireEvent.click(view.getByRole("button",{name:"Try again"})));
  assert.equal(calls.length,1);
  assert.ok(view.getByRole("alertdialog"));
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
