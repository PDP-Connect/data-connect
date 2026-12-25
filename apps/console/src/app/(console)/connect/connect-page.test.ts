// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// First-answer brief Part B replaces the single address page with a URL-selected assistant path.
import assert from "node:assert/strict";
import test from "node:test";
import { approvalLabels } from "@pdpp/display";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mcpEndpoint } from "./remote-access.ts";
import { classifyServerAddress } from "./server-address.ts";
import { ConnectView } from "./connect-page.tsx";
import { assistants, assistantNeedsAddress } from "./assistants.ts";
import { buildAppPractice } from "../apps/app-practice.ts";
Object.assign(globalThis, { React });
type ViewProps = Parameters<typeof ConnectView>[0];
function render({ origin, serverAddress, ...props }: Omit<ViewProps, "serverAddress"> & {
  origin: string;
  serverAddress?: ViewProps["serverAddress"];
}) {
  const fixture = serverAddress ?? (origin.startsWith("https:")
    ? { kind: "public" as const, address: origin, mcpUrl: `${origin}/mcp` }
    : { kind: "unknown" as const });
  return renderToStaticMarkup(React.createElement(ConnectView, { ...props, serverAddress: fixture }));
}
test("chooser puts assistant selection in the URL and does not offer an address", () => {
  const html = render({ origin: "bad", apps: [] });
  for (const app of assistants) assert.ok(html.includes(`/connect-an-app?app=${app.id}`));
  assert.doesNotMatch(html, /Server address|Waiting for/);
  assert.doesNotMatch(render({ origin: "bad", apps: [], appId: "invalid" }), /Server address/);
});

test("the chooser renders each named assistant’s owned SVG and keeps the generic row", () => {
  const html = render({ apps: [], origin: "https://data.example" });
  const owned = assistants.filter((assistant) => assistant.icon !== null);
  assert.equal(owned.length, 3);
  assert.equal(new Set(owned.map((assistant) => assistant.icon?.svg)).size, 3);
  for (const assistant of owned) {
    const row = html.match(new RegExp(`<a[^>]+href="/connect-an-app\\?app=${assistant.id}"[^>]*>[\\s\\S]+?</a>`))?.[0];
    assert.ok(row);
    assert.ok(row.includes("<svg"));
    const color = assistant.icon?.backgroundColor;
    assert.ok(color && row.toLowerCase().includes(color.toLowerCase()));
  }
  const generic = html.match(/<a[^>]+href="\/connect-an-app\?app=other"[^>]*>[\s\S]+?<\/a>/)?.[0];
  assert.ok(generic);
  assert.match(generic, /pdpp-connector-icon/);
});

test("a published server can connect an internet assistant through a forwarded localhost browser", () => {
  const html = render({
    apps: [],
    appId: "chatgpt",
    origin: "http://localhost:18700",
    serverAddress: { kind: "public", address: "https://data.example", mcpUrl: "https://data.example/mcp" },
  });
  assert.match(html, /Add DataConnect in ChatGPT/);
  assert.match(html, /https:\/\/data\.example\/mcp/);
  assert.doesNotMatch(html, /localhost:18700|The address to paste appears here/);
  assert.doesNotMatch(html, /Get an address|cannot reach|could not check how this server is reached/);
});

test("Connect shows the ruled pause for its Same Wi-Fi address, with no address or Copy", () => {
  const address = "http://127.0.0.1:18700/mcp";
  const cases = [
    ["no_network", "DataConnect can’t find a network on this computer that “Same Wi-Fi only” can use right now. It turns back on by itself when there is one."],
    ["public_address", "This network gave this computer an address that “Same Wi-Fi only” can’t use. It turns back on by itself when this computer is on your own network again."],
  ] as const;
  for (const [reason, text] of cases) {
    const answer = { same_wifi_paused: reason };
    const serverAddress = classifyServerAddress(answer);
    for (const appId of ["chatgpt", "claude-code"]) {
      const html = render({ apps: [], appId, origin: address, serverAddress });
      assert.match(html, />Paused</);
      assert.ok(html.includes(text));
      assert.doesNotMatch(html, /127\.0\.0\.1|>Copy<|aria-label="(?:Server address|Command)"/);
    }
  }
  const other = { mcp_resource: "https://data.example/mcp" } as const;
  const html = render({ apps: [], appId: "chatgpt", origin: other.mcp_resource, serverAddress: classifyServerAddress(other) });
  assert.match(html, /https:\/\/data\.example\/mcp/);
  assert.doesNotMatch(html, />Paused</);
  const local = render({ apps: [], appId: "claude-code", origin: address, serverAddress: classifyServerAddress({ mcp_resource: address }) });
  assert.match(local, /127\.0\.0\.1:18700/);
  assert.doesNotMatch(local, />Paused</);
});

test("an unknown server address leaves setup help with no address or local availability claim", () => {
  for (const appId of [undefined, "chatgpt", "claude-code"]) {
    const html = render({
      apps: [],
      appId,
      origin: "http://127.0.0.1:18700",
      serverAddress: { kind: "unknown" },
    });
    assert.match(html, /DataConnect could not check how this server is reached\./);
    assert.match(html, /Server setup guide/);
    // An http:// address on the internet lands here too, so an internet assistant's page says what it needs.
    assert.equal(/runs on the internet, so it needs a public address that starts with https:\/\//.test(html), appId === "chatgpt");
    assert.doesNotMatch(html, /127\.0\.0\.1|Runs on this computer, so it needs no remote access.|works only on this computer|aria-label="(?:Server address|Command)"/);
  }
});

// A member of someone else's server cannot set up its address; that is the person who runs it.
test("a member whose server has no usable address is told to ask the person who runs it, never to check or set it up", () => {
  for (const serverAddress of [
    { kind: "unknown" as const, member: true as const },
    { kind: "this-computer" as const, address: "http://127.0.0.1:18700", mcpUrl: "http://127.0.0.1:18700/mcp", member: true as const },
  ]) {
    // The chooser has nothing to ask about an address that works on this computer; each assistant page does.
    for (const appId of serverAddress.kind === "unknown" ? [undefined, "chatgpt"] : ["chatgpt"]) {
      const html = render({ apps: [], appId, origin: "http://127.0.0.1:18700", serverAddress });
      assert.match(html, /Ask an admin to give it an address your assistant can reach/);
      assert.doesNotMatch(html, /Check the server address|Get an address|could not check how this server is reached|Server setup guide|give this server an address|Other ways/);
    }
  }
  const admin = render({ apps: [], appId: "chatgpt", origin: "http://127.0.0.1:18700", serverAddress: { kind: "unknown" } });
  assert.match(admin, /Check the server address/, "the person who runs the server still gets the admin’s steps");
});

// The read that says whether this person runs the server failed: it is a member's page or an admin's, nobody knows.
test("a page that could not tell who is asking gives owner setup advice to no one, and offers a retry", () => {
  for (const serverAddress of [
    { kind: "unknown" as const, unread: true as const },
    { kind: "this-computer" as const, address: "http://127.0.0.1:18700", mcpUrl: "http://127.0.0.1:18700/mcp", unread: true as const },
  ]) {
    for (const appId of serverAddress.kind === "unknown" ? [undefined, "chatgpt"] : ["chatgpt"]) {
      const html = render({ apps: [], appId, origin: "http://127.0.0.1:18700", serverAddress });
      // The chooser has no heading, so its sentence says what failed; an assistant page's heading says it and a body would repeat it.
      if (appId) {
        assert.match(html, /Couldn’t check how this server is reached/);
        assert.doesNotMatch(html, /could not check how this server is reached/);
      } else {
        assert.match(html, /DataConnect could not check how this server is reached\./);
      }
      assert.match(html, new RegExp(`<a class="[^"]*pdpp-btn[^"]*" href="/connect${appId ? `\\?app=${appId}` : ""}">Try again<`), "Try again is a button to the same address");
      assert.doesNotMatch(html, /Check the server address|Get an address|Server setup guide|give this server an address|Other ways|If someone else runs this server/);
    }
  }
});

test("a member whose server has a public address connects exactly as an admin does", () => {
  const html = render({
    apps: [],
    appId: "chatgpt",
    origin: "https://data.example",
    serverAddress: { kind: "public", address: "https://data.example", mcpUrl: "https://data.example/mcp", member: true },
  });
  assert.match(html, /Add DataConnect in ChatGPT/);
  assert.match(html, /https:\/\/data\.example\/mcp/);
  assert.doesNotMatch(html, /Ask an admin|Check the server address/);
});

const localOrigin = "http://127.0.0.1:17842";
const loopbackServer = classifyServerAddress({ mcp_resource: mcpEndpoint(localOrigin) });
const loopbackDesktop = classifyServerAddress({ mcp_resource: "http://127.0.0.1:7665/mcp" });

test("the same-computer chooser identifies the assistant that can use the address", () => {
  const html = render({ origin: "http://localhost:18700", apps: [], serverAddress: loopbackDesktop });
  assert.ok(render({ origin: "http://localhost:18700", apps: [], serverAddress: loopbackServer }).includes("Runs on this computer, so it needs no remote access."));
  for (const assistant of assistants) {
    const row = html.match(new RegExp(`<a[^>]+href="/connect-an-app\\?app=${assistant.id}"[^>]*>[\\s\\S]+?</a>`))?.[0];
    assert.ok(row);
    // The page does not know what "Another app" is, so it does not say where that one runs.
    const known = assistant.id !== "other" && !assistantNeedsAddress(assistant.id, "http://localhost:18700");
    assert.equal(row.includes("Runs on this computer, so it needs no remote access."), known);
    assert.equal(row.includes("If it runs on this computer, it needs no remote access."), assistant.id === "other");
  }
});

test("a request-only refused or expired outcome is shown before the assistant chooser", () => {
  for (const state of ["refused", "expired"] as const) {
    const html = render({ origin: "https://data.example", apps: [], outcome: { state, name: "Example", address: null } });
    assert.match(html, state === "refused" ? /You did not allow this app\./ : /The request from an app ran out\./);
    assert.doesNotMatch(html, /Choose the assistant you use/);
  }
});

test("the name an unchecked request gave appears on Connect only inside 'Says it is <name>.'", () => {
  for (const state of ["refused", "expired", "approved"] as const) {
    const html = render({ origin: "https://data.example", apps: [], appId: "chatgpt", outcome: { state, name: "Example", address: null } });
    assert.match(html, /Says it is Example\./, state);
    assert.doesNotMatch(html.replace(/Says it is Example\./g, ""), /Example/, `${state}: the title and sentences say "this app", not the name`);
  }
  const none = render({ origin: "https://data.example", apps: [], outcome: { state: "refused", name: null, address: null } });
  assert.match(none, /An app that gave no name\./);
});
test("internet assistants wait for an address while the desktop command uses the declared resource", () => {
  for (const app of assistants) {
    const html = render({
      origin: "http://localhost:18700",
      apps: [],
      appId: app.id,
      serverAddress: loopbackDesktop,
      remoteAccess: React.createElement("p", null, "Existing turn-on component"),
    });
    if (app.runsOn !== "internet") {
      assert.ok(html.includes(app.commandForAddress ? 'aria-label="Command"' : 'aria-label="Server address"'));
      assert.ok(html.includes("This address works only on this computer."));
      assert.ok(html.includes("http://127.0.0.1:7665/mcp"));
      assert.ok(!html.includes("localhost:18700"));
      assert.ok(!html.includes("127.0.0.1:7664"));
    } else {
      assert.match(html, /Existing turn-on component/);
      assert.ok(!html.includes("127.0.0.1:7665"));
      assert.ok(!html.includes('aria-label="Server address"'));
      assert.ok(!html.includes("Waiting for"));
    }
  }
});

test("a published route is the address copied for each internet assistant and the command", () => {
  for (const app of assistants) {
    const html = render({
      apps: [],
      appId: app.id,
      origin: "https://browser.example",
      serverAddress: { kind: "public", address: "https://route.example", mcpUrl: "https://route.example/mcp" },
    });
    assert.match(html, /https:\/\/route\.example\/mcp/);
    assert.doesNotMatch(html, /browser\.example|cannot reach/);
  }
});

test("Claude Code shows only the command with adjacent transport dashes", () => {
  const address = "https://data.example/tools/mcp";
  const serverAddress = classifyServerAddress({ mcp_resource: address });
  const props = { origin: "https://browser.example", apps: [], serverAddress };
  const html = render({ ...props, appId: "claude-code" });
  assert.ok(html.includes(`>claude mcp add --transport http --scope user &#x27;dataconnect&#x27; &#x27;${address}&#x27;</code>`));
  assert.doesNotMatch(html, /aria-label="Server address"/);
  assert.ok(render({ ...props, appId: "other" }).includes(`>${address}</code>`));
});
const NO_QUESTION = /What’s new in my orders|>Copy</;
const NO_APPROVAL = /What’s new in my orders|can read your data now/;
test("connected questions need eligible suggestions and an approval from this page’s wait", () => {
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading")!;
  const app = { ...base, name: "ChatGPT", clientIds: ["client-1"] };
  assert.match(
    render({ origin: "https://data.example", apps: [app], appId: "chatgpt", questions: ["What’s new in my orders?"], waited: ["client-1"] }),
    /What’s new in my orders/
  );
  assert.doesNotMatch(
    render({ origin: "https://data.example", apps: [app], appId: "chatgpt", waited: ["client-1"] }),
    NO_QUESTION
  );
  assert.doesNotMatch(
    render({ origin: "https://data.example", apps: [app], appId: "chatgpt", questions: ["What’s new in my orders?"] }),
    NO_APPROVAL
  );
});
test("pending requests link to approval; failed reads are distinct from waiting", () => {
  const base = buildAppPractice("several").apps[0]!;
  const app = { ...base, name: "ChatGPT", state: "waiting" as const, pendingId: "request-1" };
  assert.match(
    render({ origin: "https://data.example", apps: [app], appId: "chatgpt" }),
    /href="\/apps\/approvals\/request-1"/
  );
  const failure = render({ origin: "https://data.example", apps: [], appId: "chatgpt", readFailed: true });
  assert.ok(failure.includes('Couldn’t load app requests'));
  assert.ok(failure.includes('<form action="/connect-an-app" method="get">'));
  assert.ok(failure.includes('name="app" value="chatgpt"'));
  assert.ok(failure.includes('>Try again</button>'));
  assert.ok(!failure.includes("This page updates when"));
  const waitingPage = render({ origin: "https://data.example", apps: [], appId: "chatgpt" });
  assert.ok(waitingPage.includes("This page updates when ChatGPT asks."));
});

const waiting = (over: Record<string, unknown>) => ({
  ...buildAppPractice("several").apps[0]!, name: "ChatGPT", state: "waiting" as const, pendingId: "request-1",
  clientIds: ["client-1"], place: "", verified: false, verifiedHost: null, ...over,
});

test("an unverified pending request leads with review and offers setup steps", () => {
  const html = render({ origin: "https://data.example", apps: [waiting({})], appId: "chatgpt" });
  assert.match(html, /Says it is ChatGPT\./);
  assert.doesNotMatch(html, /aria-label="Server address"|Add DataConnect in ChatGPT/);
  assert.match(html, /aria-expanded="false"[^>]*>[\s\S]*Show setup steps/);
  assert.ok(!['data-state="done"', "can read your data now"].some(value => html.includes(value)));
  assert.match(html, /class="[^"]*pdpp-btn--lg[^"]*" href="\/apps\/approvals\/request-1"/);
  // The request sits in the group body as a stack, so it keeps the row spacing under "Review requests".
  assert.match(html, /<h2 class="rr-g-group__label">Review requests<\/h2><\/div><div class="rr-g-group__body"><div class="rr-g-stack"><p class="rr-g-second"><bdi>Says it is ChatGPT\./);
});

test("a verified pending request shows the verified address and offers setup steps", () => {
  const html = render({ origin: "https://data.example", apps: [waiting({ place: "chatgpt.com", verified: true, verifiedHost: "chatgpt.com" })], appId: "chatgpt" });
  assert.match(html, /ChatGPT · verified at chatgpt\.com/);
  assert.doesNotMatch(html, /says it is/);
  assert.doesNotMatch(html, /aria-label="Server address"/);
  assert.match(html, /Show setup steps/);
  assert.doesNotMatch(html, /data-state="done"/);
});

test("a pending request whose own details could not be read says what the app says it is, and that DataConnect cannot tell where you go", () => {
  const html = render({ origin: "https://data.example", apps: [waiting({ name: "Notes", nameGiven: true, identityChecked: false, place: "notes.example" })], appId: "chatgpt" });
  assert.match(html, /Says it is Notes\./);
  assert.match(html, /DataConnect can’t tell where you go after you approve\./);
  assert.match(html, /Approve only if you started this yourself a moment ago\./);
  assert.doesNotMatch(html.replace(/Says it is Notes\./g, ""), /Notes/, "the claimed name appears only in 'Says it is'");
  assert.doesNotMatch(html, /Could not check who is asking|verified at|notes\.example|go back to/);
  assert.match(html, /href="\/apps\/approvals\/request-1"/);
});

test("a verified pending request names its return address apart from the address DataConnect checked", () => {
  const html = render({ origin: "https://data.example", apps: [waiting({ place: "elsewhere.example", verified: true, verifiedHost: "chatgpt.com" })], appId: "chatgpt" });
  assert.match(html, /ChatGPT · verified at chatgpt\.com/);
  assert.match(html, /After you approve, you go back to elsewhere\.example\./);
  assert.doesNotMatch(html, /verified at elsewhere/);
});

test("a request is shown as it describes itself, not matched to the chosen assistant", () => {
  const html = render({ origin: "https://data.example", apps: [waiting({ name: "Claude" })], appId: "chatgpt" });
  assert.match(html, /Says it is Claude\./);
  assert.match(html, /href="\/apps\/approvals\/request-1"/);
});

test("a request approved from this page’s wait finishes the setup", () => {
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading")!;
  const granted = { ...base, name: "ChatGPT", clientIds: ["client-1"], verified: false };
  const html = render({ origin: "https://data.example", apps: [granted], appId: "chatgpt", waited: ["client-1"] });
  assert.ok(html.includes("can read your data now"));
  assert.ok(!html.includes('aria-label="Server address"'));
});

test("a request approved from this page’s wait names an app only when it is verified: one rule for the headline, steps and read title", () => {
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading")!;
  const named = (verified: boolean) => ({ ...base, name: "ChatGPT", nameGiven: true, clientIds: ["client-1"], verified, verifiedHost: verified ? "chatgpt.com" : null });
  const unverified = render({ origin: "https://data.example", apps: [named(false)], appId: "chatgpt", waited: ["client-1"] });
  assert.ok(unverified.includes("This app can read your data now"), unverified);
  assert.doesNotMatch(unverified, /ChatGPT can read|Add DataConnect in ChatGPT|Choose what ChatGPT/);
  const verified = render({ origin: "https://data.example", apps: [named(true)], appId: "chatgpt", waited: ["client-1"] });
  assert.ok(verified.includes("ChatGPT can read your data now"), verified);
  assert.match(verified, /Add DataConnect in ChatGPT/);
});

test("a verified grant of another app with the same name does not finish the setup", () => {
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading")!;
  const other = { ...base, name: "ChatGPT", clientIds: ["someone-else"], verified: true };
  const html = render({ origin: "https://data.example", apps: [other], appId: "chatgpt", waited: ["client-1"] });
  assert.match(html, /Add DataConnect in ChatGPT/);
  assert.ok(!html.includes("can read your data now"));
});

test("same-label pending clients each show their verified address and their own review link", () => {
  const apps = ["real.example", "other.example"].map((place, index) =>
    waiting({ pendingId: `request-${index}`, clientIds: [`client-${index}`], place, verified: true, verifiedHost: place }));
  const html = render({ origin: "https://data.example", apps, appId: "chatgpt" });
  assert.match(html, /ChatGPT · verified at real\.example/);
  assert.match(html, /ChatGPT · verified at other\.example/);
  for (let index = 0; index < 2; index++) assert.ok(html.includes(`/apps/approvals/request-${index}`));
});

test("same-label connected clients each show their host and access link", () => {
  const base = buildAppPractice("several").apps.find(app => app.state === "reading")!;
  const apps = ["real.example", "other.example"].map((place, index) => ({
    ...base, name: "ChatGPT", hrefId: `grant-${index}`, place, verified: false, verifiedHost: null,
  }));
  const html = render({ origin: "https://data.example", apps, appId: "chatgpt" });
  for (const app of apps) {
    assert.ok(html.includes(app.place));
    assert.ok(html.includes(`/apps/${app.hrefId}`));
  }
});

test("remaining pending requests link to the Apps list", () => {
  const app = { ...buildAppPractice("several").apps[0]!, name: "ChatGPT", state: "waiting" as const, pendingId: "request-1" };
  const html = render({ origin: "https://data.example", apps: [app], appId: "chatgpt", moreApprovals: 3 });
  assert.match(html, /href="\/apps"/);
  assert.match(html, /3 more requests/);
  assert.match(render({ origin: "https://data.example", apps: [app], appId: "chatgpt", moreApprovals: 1 }), />1 more request</);
});


test("a single connected app shows its origin and verification line", () => {
  const base = buildAppPractice("several").apps.find(app => app.state === "reading")!;
  const app = { ...base, name: "ChatGPT", place: "only.example", verified: false, verifiedHost: null };
  const html = render({ origin: "https://data.example", apps: [app], appId: "chatgpt" });
  assert.ok(html.includes("Connected through only.example"));
  assert.doesNotMatch(html, /not verified/);
});

test("same-name grants do not prove the selected assistant is connected", () => {
  const base = buildAppPractice("several").apps.find(app => app.state === "reading")!;
  const apps = ["first.example", "second.example"].map((place, index) => ({
    ...base, name: "ChatGPT", hrefId: `same-name-${index}`, place, verified: false, verifiedHost: null,
    sources: [index === 0 ? "Mail" : "Calendar"],
  }));
  const html = render({ origin: "https://data.example", apps, appId: "chatgpt" });
  assert.doesNotMatch(html, /ChatGPT is connected|It can read Mail/);
  assert.match(html, /Apps that say they are ChatGPT/);
  assert.doesNotMatch(html, />ChatGPT can already read</);
  for (const app of apps) {
    assert.ok(html.includes(`/apps/${app.hrefId}`));
    assert.ok(html.includes(app.place));
  }
});

test("an unrelated unverified same-name grant leaves the assistant setup entry point visible", () => {
  const base = buildAppPractice("several").apps.find(app => app.state === "reading")!;
  const app = { ...base, name: "ChatGPT", hrefId: "unrelated-grant", place: "unrelated.example", verified: false };
  const html = render({ origin: "https://data.example", apps: [app], appId: "chatgpt", questions: ["What’s new in my orders?"] });
  assert.match(html, /Add DataConnect in ChatGPT/);
  assert.match(html, /aria-label="Server address"/);
  assert.ok(!html.includes("This page will show what it reads"));
  assert.match(html, /href="\/apps\/unrelated-grant"/);
});

const [assistant] = assistants;
assert.ok(assistant);
const sampleApp = buildAppPractice("several").apps.find(app => app.state === "reading");
assert.ok(sampleApp);
const access = {
  ...sampleApp,
  name: "Test Assistant",
  clientIds: ["approved-client"],
};
const approvedProps = {
  origin: "https://data.example",
  apps: [access],
  appId: assistant.id,
  waited: access.clientIds,
  questions: ["What’s new in my orders?"],
};
const now = Date.parse("2026-12-01T12:00:00Z");
const records = Array.from({ length: 9 }, (_, index) => ({
  connectorId: "notebook",
  connectionId: "cin_notes",
  connectionDisplayName: "Field journal",
  displayIsSemantic: true,
  stream: "field_notes",
  recordId: `note-${index + 1}`,
  displayAt: new Date(now - (9 - index) * 60_000).toISOString(),
  emittedAt: new Date(now - (9 - index) * 60_000).toISOString(),
}));

test("approved setup offers a question to copy and keeps its access link", () => {
  const html = render(approvedProps);
  assert.ok(html.includes("Test Assistant can read your data now"));
  assert.ok(html.includes("Try asking"));
  assert.ok(html.includes(">Copy<"));
  assert.ok(html.includes("What it can read"));
  assert.ok(!["just read your data", ">Done<"].some(value => html.includes(value)));
});

test("a read of three records shows three Home rows and links to Activity", () => {
  const html = render({ ...approvedProps, latestRead: { count: 3, sourceNames: ["Field journal"], records: records.slice(0, 3), recordsFailed: false, now } });
  assert.ok(html.includes("Test Assistant just read your data"));
  assert.ok(html.includes("It read 3 records from Field journal."));
  assert.equal(html.split("rr-g-record-name").length - 1, 3);
  assert.ok(html.includes('href="/activity">Activity<'));
  assert.ok(html.includes(">Done<"));
});

test("a read of nine records shows the newest six and the remaining count", () => {
  const html = render({ ...approvedProps, latestRead: { count: 9, sourceNames: ["Travel", "Mail", "Photos", "Notes"], records, recordsFailed: false, now } });
  assert.ok(html.includes("It read 9 records from Travel, Mail, and 2 more data sources."));
  assert.equal(html.split("rr-g-record-name").length - 1, 6);
  assert.ok(html.includes("and 3 more<"));
  assert.ok(html.indexOf("/note-9") < html.indexOf("/note-8"));
  assert.ok(!html.includes('/note-3"'));
});

test("a read with no remaining records shows only the heading and the count", () => {
  const html = render({ ...approvedProps, latestRead: { count: 3, sourceNames: ["Field journal"], records: [], recordsFailed: false, now } });
  assert.ok(html.includes("Test Assistant just read your data"));
  assert.ok(html.includes("It read 3 records from Field journal."));
  assert.ok(["rr-g-record-name", "Activity", ">Done<"].every(value => !html.includes(value)));
});

test("an app that gave no name is called this app, never by its address or the assistant chosen for the steps", () => {
  const unnamed = { ...access, name: "notes.example", nameGiven: false };
  const props = { ...approvedProps, apps: [unnamed] };
  const ready = render(props);
  assert.ok(ready.includes("This app can read your data now"));
  const read = render({ ...props, latestRead: { count: 3, sourceNames: ["Field journal"], records: records.slice(0, 3), recordsFailed: false, now } });
  assert.ok(read.includes("This app just read your data"));
  for (const html of [ready, read]) {
    assert.doesNotMatch(html, /notes\.example (?:can|just)|in notes\.example|what notes\.example/u);
  }
});

const approvedAccessSecondLine = />What it can read<\/span><span[^>]*>([^<]+)<\/span>/;

for (const [count, expected] of [
  [1, "Steam"],
  [2, "Steam and Gmail"],
  [3, "Steam, Gmail and Calendar"],
  [4, "Steam, Gmail and 2 more"],
  [5, "Steam, Gmail and 3 more"],
] as const) {
  test(`the approved access row shows "${expected}"`, () => {
    const app = {
      ...access,
      place: "this computer",
      verified: false,
      sources: ["Steam", "Gmail", "Calendar", "Photos", "Notes"].slice(0, count),
    };
    const html = render({ ...approvedProps, apps: [app] });
    const second = html.match(approvedAccessSecondLine)?.[1];
    assert.equal(second, expected);
  });
}

test("only the completion row changes the scope summary; both rows keep the same access page", () => {
  const app = { ...access, name: "ChatGPT", hrefId: "grant-summary", place: "example.com", verified: false,
    sources: ["Steam", "Gmail", "Calendar", "Photos"] };
  const props = { origin: "https://data.example", apps: [app], appId: "chatgpt" };
  const listed = render(props);
  assert.ok(listed.includes("Steam, Gmail, and 2 more data sources"));
  const completed = render({ ...props, waited: app.clientIds });
  assert.equal(completed.match(approvedAccessSecondLine)?.[1], "Steam, Gmail and 2 more");
  for (const html of [listed, completed]) {
    assert.ok(!html.includes("Calendar, Photos"));
    assert.ok(html.includes('href="/apps/grant-summary"'));
  }
});

test("Connect keeps the first-read count and links to Activity when record lookups fail", () => {
  const html = render({
    ...approvedProps,
    latestRead: { count: 3, sourceNames: ["Field journal"], records: [], recordsFailed: true, now },
  });
  assert.ok(html.includes("Test Assistant just read your data"));
  assert.ok(html.includes("It read 3 records from Field journal."));
  assert.ok(!html.includes("rr-g-record-name"));
  assert.match(html, /role="status"[^>]*>These records can’t be shown right now\..*href="\/activity">Activity</);
});

test("Connect keeps previously loaded rows and reports a failed refresh", () => {
  const html = render({
    ...approvedProps,
    latestRead: { count: 1, sourceNames: ["Field journal"], records: records.slice(0, 1), recordsFailed: false, now },
    latestReadFailed: true,
  });
  assert.ok(html.includes("It read 1 record from Field journal."));
  assert.ok(html.includes("/note-1"));
  assert.match(html, /These records can’t be shown right now\..*href="\/activity">Activity</);
});

test("an app verified at the assistant’s address names the assistant and the sources it can read", () => {
  const assistant = assistants.find((entry) => entry.id === "claude");
  const readingApp = buildAppPractice("several").apps.find((candidate) => candidate.state === "reading");
  assert.ok(assistant?.url && readingApp);
  const app = {
    ...readingApp,
    name: assistant.name,
    place: new URL(assistant.url).hostname,
    clientIds: [`${assistant.url}/client-metadata`],
    verified: true,
    sources: ["Steam"],
  };
  const html = render({ origin: "https://data.example", apps: [app], appId: assistant.id });
  assert.ok(html.includes(`>${assistant.name} can already read<`));
  assert.ok(html.includes("Steam"));
  assert.ok(!html.includes("Identity not verified"));
});

test("a local app is named as such without an identity warning", () => {
  const readingApp = buildAppPractice("several").apps.find((candidate) => candidate.state === "reading");
  assert.ok(readingApp);
  const app = { ...readingApp, name: "ChatGPT", place: "this computer", verified: false, verifiedHost: null };
  const html = render({ origin: "https://data.example", apps: [app], appId: "chatgpt" });
  const row = html.match(new RegExp(`<a[^>]+href="/apps/${app.hrefId}"[^>]*>[\\s\\S]*?</a>`))?.[0];
  assert.ok(row);
  assert.ok(row.includes(">ChatGPT<"));
  assert.ok(row.includes("Returns to this computer"));
  assert.ok(!row.includes("Identity not verified"));
  assert.ok(!row.includes("not verified"));
});

test("an assistant with a relative or schemeless address still renders", () => {
  const assistant = assistants.find((entry) => entry.id === "claude");
  assert.ok(assistant);
  const originalUrl = assistant.url;
  try {
    for (const url of ["/apps/claude", "claude.ai"]) {
      (assistant as { url: string | null }).url = url;
      const html = render({ origin: "https://data.example", apps: [], appId: assistant.id });
      assert.match(html, /Connect Claude/);
      assert.ok(html.includes(`href="${url}"`));
      assert.doesNotMatch(html, /verified at/);
    }
  } finally {
    (assistant as { url: string | null }).url = originalUrl;
  }
});

test("same-computer assistants copy the declared self-hosted address through either browser hostname", () => {
  for (const origin of ["http://localhost:17842", localOrigin]) {
    for (const appId of ["claude-code", "other"]) {
      const html = render({ origin, apps: [], appId, serverAddress: loopbackServer });
      assert.ok(html.includes(appId === "claude-code" ? 'aria-label="Command"' : 'aria-label="Server address"'));
      assert.ok(html.includes(mcpEndpoint(localOrigin)));
      assert.ok(html.includes("This address works only on this computer."));
      for (const text of ["localhost:17842", "Server setup guide", "Get an address", "Connect Another app"]) {
        assert.ok(!html.includes(text));
      }
      assert.ok(html.includes("Waiting for"));
    }
  }
});

// "Another app" is the picker's label. Inside a sentence it would read as a name, so the sentences say "your app".
test("with Another app chosen, every sentence that names the app says your app", () => {
  const html = render({ origin: "http://localhost:17842", apps: [], appId: "other", serverAddress: loopbackServer });
  for (const line of [
    "Add DataConnect in your app",
    "Choose what your app may read",
    "Waiting for your app to ask to read your data.",
    "This page updates when your app asks.",
    "Give your app the address below.",
  ]) {
    assert.ok(html.includes(line), line);
  }
  assert.doesNotMatch(html, /in Another app|what Another app|for Another app|when Another app|the app /);
  const member = render({ origin: "http://127.0.0.1:18700", apps: [], appId: "other", serverAddress: { kind: "unknown", member: true } });
  assert.ok(!member.includes("Another app can"), "no sentence starts with the picker label");
  const named = render({ origin: "http://localhost:17842", apps: [], appId: "chatgpt", serverAddress: loopbackServer });
  assert.match(named, /Add DataConnect in ChatGPT/);
  assert.match(named, /Choose what ChatGPT may read/);
});

test("an internet assistant keeps its address guidance and links to the local choices", () => {
  const named = render({ origin: "http://localhost:18700", apps: [], appId: "chatgpt", serverAddress: loopbackServer });
  assert.match(named, /Connect ChatGPT/);
  assert.match(named, /Get an address ChatGPT can reach/);
  assert.match(named, /ChatGPT runs on the internet\. It cannot reach an address that works only on this computer\./);
  assert.match(named, /To use ChatGPT, give this server a public address that starts with https:\/\/\. The server setup guide shows how\./);
  assert.doesNotMatch(named, /If someone else runs this server, ask them\.|Ask an admin\./);
  assert.match(named, /An address does not open your data\./);
  assert.match(named, /Server setup guide<\//);
  assert.ok(named.includes('href="/connect-an-app">Apps on this computer can connect now.</a>'));
  assert.doesNotMatch(named, /Claude Code|localhost:18700|aria-label="Server address"/);
  assert.doesNotMatch(named, /Other ways/);
});

test("desktop keeps its address options and public or unknown addresses omit the local advice", () => {
  const base = { apps: [] };
  const desktop = render({ ...base, origin: "http://localhost:18700", appId: "chatgpt", serverAddress: loopbackDesktop, remoteAccess: "Desktop address options" });
  assert.match(desktop, /Desktop address options/);
  // The desktop app is not a server the person sets up.
  assert.doesNotMatch(desktop, /Server setup guide|setup guide shows how|public address that starts with|Docker/);
  assert.ok(desktop.includes("ChatGPT can reach your data only while your computer is on, awake and running DataConnect."));
  const unread = render({ ...base, origin: "http://localhost:18700", serverAddress: { kind: "unknown" }, remoteAccess: "Desktop address options" });
  assert.match(unread, /DataConnect could not check how this server is reached\./);
  assert.doesNotMatch(unread, /Server setup guide/);
  assert.doesNotMatch(desktop, /Other ways/, "More ways is part of the list; it no longer links away");
  assert.ok(desktop.includes("Apps on this computer can connect now."));
  assert.doesNotMatch(desktop, /Claude Code/);
  for (const html of [
    render({ ...base, origin: "http://192.168.2.1:18700", appId: "chatgpt" }),
    render({ ...base, origin: "https://data.example", appId: "chatgpt" }),
  ]) {
    assert.doesNotMatch(html, /works only on this computer|Use an assistant on this computer instead/);
  }
});

test("a waiting request does not expose unreachable address instructions", () => {
  for (const appId of ["chatgpt", "claude"]) {
    const html = render({ origin: "http://localhost:18700", apps: [waiting({})], appId });
    assert.match(html, /Show setup steps/);
    assert.doesNotMatch(html, /Get an address/);
    assert.match(html, /href="\/apps\/approvals\/request-1"/);
    assert.doesNotMatch(html, /aria-label="Server address"|paste/i);
  }
});

test("copy values are selectable wrapping text rather than single-line fields", () => {
  const html = render({ origin: "https://data.example", apps: [], appId: "claude-code" });
  assert.match(html, /<code[^>]*aria-label="Command"/);
  assert.match(render({ origin: "https://data.example", apps: [], appId: "chatgpt" }), /<code[^>]*aria-label="Server address"/);
});

test("the unavailable address step is a heading that explains the wait and cannot receive focus", () => {
  const passwordGate = { status: "missing", returned: false, setPassword: () => {}, checkAgain: () => {} } as const;
  for (const [serverAddress, gate, prerequisite] of [
    [loopbackServer, undefined, 1],
    [loopbackDesktop, undefined, 1],
    [loopbackDesktop, passwordGate, 2],
  ] as const) {
    const html = render({ origin: "http://localhost:18700", apps: [], appId: "chatgpt", serverAddress, passwordGate: gate });
    const dom = new JSDOM(html);
    try {
      const { document } = dom.window;
      const heading = [...document.querySelectorAll("h2")].find((node) => node.textContent === "Add DataConnect in ChatGPT");
      assert.ok(heading);
      const step = heading.closest("li");
      assert.equal(step?.getAttribute("data-state"), "later");
      assert.equal(step?.querySelector("p")?.textContent, `The address to paste appears here once step ${prerequisite} is done.`);
      assert.equal(step?.querySelector("a,button,[role=button],[tabindex],summary,input"), null);
      const readingStep = [...document.querySelectorAll("h2")].find((node) => node.textContent === "Choose what ChatGPT may read")?.closest("li");
      assert.equal(readingStep?.getAttribute("data-state"), "later");
      assert.match(readingStep?.querySelector("p")?.textContent ?? "", /Add DataConnect in ChatGPT first/);
      assert.equal(readingStep?.querySelector("a,button,input"), null);
      assert.equal(heading.tabIndex, -1);
      heading.focus();
      assert.equal(document.activeElement, document.body);
    } finally {
      dom.window.close();
    }
  }
});

test("the password step tells the command-copy assistant what it will paste", () => {
  const html = render({
    origin: "http://localhost:18700", apps: [], appId: "claude-code", serverAddress: loopbackDesktop,
    passwordGate: { status: "missing", returned: false, setPassword: () => {}, checkAgain: () => {} },
  });
  assert.match(html, /The command to paste appears here once step 1 is done\./);
  assert.doesNotMatch(html, /The address to paste|aria-label="Command"/);
});

test("ChatGPT shows the four steps ChatGPT’s pages use, the plan note, and the Plugins link", () => {
  const html = render({
    apps: [],
    appId: "chatgpt",
    origin: "https://data.example",
    serverAddress: { kind: "public", address: "https://data.example", mcpUrl: "https://data.example/mcp" },
  });
  const doc = new JSDOM(html).window.document;
  const steps = [...doc.querySelectorAll("ol.rr-g-steps li")].map((li) => li.textContent);
  assert.equal(steps.length, 4);
  assert.match(steps[0]!, /^Open ChatGPT’s “Plugins” page, press “Add”, then choose “Add custom MCP server”\.$/);
  assert.match(steps[1]!, /Under “Connection”, keep “Server URL” and paste the address below\. Leave “Authentication” on “OAuth”\. Tick “I understand and want to continue”, then choose “Create as a plugin”\. This can take up to a minute\.$/);
  assert.match(steps[2]!, /^ChatGPT then shows “Continue to” and the name you typed\. Press it\./);
  assert.equal(steps[3], "In a new chat, use @ to choose it.");
  const note = [...doc.querySelectorAll("p.rr-g-second")].find((p) => p.textContent?.startsWith("ChatGPT’s menus differ by plan"));
  assert.equal(note?.textContent, "ChatGPT’s menus differ by plan. If yours does not show these names, see ChatGPT’s help.");
  assert.equal(doc.querySelector("ol.rr-g-steps + p")?.textContent, note?.textContent);
  assert.equal(doc.querySelector('a[href="https://chatgpt.com/plugins"]')?.textContent?.includes("Open ChatGPT"), true);
  assert.ok(doc.querySelector('a[href^="https://help.openai.com/"]'));
});

test("the button word in ChatGPT’s step 3 is the approval page’s button word", () => {
  const html = render({
    apps: [],
    appId: "chatgpt",
    origin: "https://data.example",
    serverAddress: { kind: "public", address: "https://data.example", mcpUrl: "https://data.example/mcp" },
  });
  const step = [...new JSDOM(html).window.document.querySelectorAll("ol.rr-g-steps li")][2]?.textContent;
  assert.ok(step?.endsWith(`then press “${approvalLabels.allow}”.`));
});

test("only ChatGPT carries the plan note", () => {
  for (const app of assistants) assert.equal(app.note !== undefined, app.id === "chatgpt");
});

test("with no data sources, Connect says so before the address and links to adding one", () => {
  const serverAddress = { kind: "public" as const, address: "https://route.example", mcpUrl: "https://route.example/mcp" };
  for (const app of assistants) {
    const empty = render({ apps: [], appId: app.id, noSources: true, origin: "https://route.example", serverAddress });
    const note = empty.match(/<p[^>]*role="note"[^>]*>[\s\S]*?<\/p>/)?.[0];
    assert.ok(note, app.id);
    assert.match(note, /You have no data sources yet, so there is nothing for [^<]+ to read\./);
    assert.match(note, /<a[^>]+href="\/sources\/add"[^>]*>Add a data source<\/a> first/);
    assert.ok(empty.indexOf('role="note"') < empty.indexOf("https://route.example/mcp"), `${app.id}: the note comes before the address`);
    // The address is still shown: whether an app may be allowed with no sources is not decided here.
    assert.match(empty, /https:\/\/route\.example\/mcp/);
    for (const present of [false, undefined]) {
      const withSources = render({ apps: [], appId: app.id, ...(present === undefined ? {} : { noSources: present }), origin: "https://route.example", serverAddress });
      assert.doesNotMatch(withSources, /no data sources yet/i, `${app.id} noSources=${String(present)}`);
    }
  }
});

test("the plans an assistant works on are said in the list and before the steps", () => {
  const list = render({ apps: [], origin: "https://data.example" });
  for (const app of assistants.filter((assistant) => assistant.plans)) {
    assert.ok(list.includes(app.plans!.short), app.id);
    const html = render({ apps: [], appId: app.id, origin: "https://data.example" });
    assert.ok(html.indexOf(app.plans!.full) >= 0 && html.indexOf(app.plans!.full) < html.indexOf("rr-g-steps"), app.id);
    // Also before the person sets up an address for it.
    assert.ok(render({ apps: [], appId: app.id, origin: "http://localhost:18700", serverAddress: loopbackServer }).includes(app.plans!.full), app.id);
  }
});

test("Add to Claude opens Claude with this address, only for an address Claude can reach, and the steps stay", () => {
  const links = (html: string) => [...new JSDOM(html).window.document.querySelectorAll("a")].filter((node) => node.textContent === "Add to Claude");
  const html = render({ apps: [], appId: "claude", origin: "https://data.example" });
  const [link] = links(html);
  assert.equal(new URL(link!.href).searchParams.get("connectorUrl"), "https://data.example/mcp");
  assert.match(html, /This button is for personal plans\. On Team and Enterprise, an owner adds it first\./);
  assert.match(html, /Or add it by hand:/);
  assert.match(html, /Add custom connector/);
  for (const [appId, serverAddress] of [
    ["claude", loopbackDesktop],
    ["claude", { kind: "public", address: "http://data.example", mcpUrl: "http://data.example/mcp" }],
    ["chatgpt", { kind: "public", address: "https://data.example", mcpUrl: "https://data.example/mcp" }],
  ] as const) {
    assert.equal(links(render({ apps: [], appId, origin: "https://data.example", serverAddress })).length, 0, `${appId} ${serverAddress.kind}`);
  }
});

test("a sleeping computer is named only where DataConnect runs on one, and only for an assistant on the internet", () => {
  const awake = /only while your computer is on, awake and running DataConnect/;
  const page = (appId: string, remoteAccess?: string) => render({ apps: [], appId, origin: "https://data.example", ...(remoteAccess ? { remoteAccess } : {}) });
  assert.match(page("claude", "Desktop address options"), awake);
  assert.doesNotMatch(page("claude"), awake, "a server does not sleep");
  assert.doesNotMatch(page("claude-code", "Desktop address options"), awake);
});
