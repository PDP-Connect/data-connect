// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, afterEach, mock, test } from "node:test";
import { JSDOM } from "jsdom";
import { APPROVAL_SECTION_ORDER } from "../../../../../reference-implementation/vendor/display/src/identity/approval-words.ts";
import { connectionAccountLabels, approvalCopies, approvalEndDayBounds, approvalEndOfDay, approvalHeadline, approvalLabels, approvalTimeLimits, approvalZoneChanged, recordIdentifierDisclosure, unverifiedAppWarning } from "@pdpp/display";
import { zoneDayOfMs } from "@pdpp/display/zone";
import { resolveGrantExpiry } from "pdpp-reference-implementation/hosted-mcp-grant-expiry";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/consent?challenge=example",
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
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query) => ({
  matches: false,
  media: query,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
});
const React = await import("react");
globalThis.React = React;
const { act, createElement } = React;
const { render, fireEvent, within, cleanup } = await import("@testing-library/react");
const { computeAccessibleName, computeAccessibleDescription } = await import("dom-accessibility-api");
const resizers = new Map();
globalThis.ResizeObserver = class {
  constructor(callback) { this.callback = callback; }
  observe(target) { this.target = target; resizers.set(target, this.callback); }
  disconnect() { resizers.delete(this.target); }
};
const { ConsentScreen, ConsentUnavailable } = await import("./consent-screen-client.tsx");
const { buildConsentDemoModel, resolveConsentDemoState } = await import("./consent-screen-demo.ts");
const { buildHostedMcpAuthorizationDetailForConnector, buildHostedMcpConsentChallengeModel, renderHostedMcpSourceSelection } = await import(
  "../../../../../reference-implementation/server/routes/as-consent-ui-helpers.ts"
);
const { resolveStreamScopeSelection } = await import(
  "../../../../../reference-implementation/server/hosted-mcp-stream-scope.ts"
);
const { readShippedManifests } = await import(
  "../../../../../reference-implementation/test/helpers/shipped-manifests.ts"
);
const manifest = readShippedManifests().find((entry) => entry.file === "spotify.json").manifest;
/** The person's own steps to allow: tick "This is what I want to share." (Allow stays greyed without it), then press Allow. */
function confirmShare(view) {
  const tick = within(view.container).getByRole("checkbox", { name: /This is what I want to share/ });
  if (!tick.checked) fireEvent.click(tick);
}

function pressAllow(view) {
  confirmShare(view);
  fireEvent.click(view.getByRole("button", { name: "Allow" }));
}

function pickerCapabilities() {
  return {
    canonicalConnectorKey: () => "spotify",
    encodeHostedMcpSelection: () => "source",
    encodeHostedMcpStreamSelection: ({ streamName }) => streamName,
    getConnectorManifest: async () => manifest,
    hostedMcpSourceKey: () => "spotify:account",
    isInternalConnectorId: () => false,
    listActiveBindingsForGrant: async () => [{ connectorInstanceId: "account" }],
    listRegisteredConnectorIds: async () => [manifest.connector_id],
    listKnownEmptyStreams: async () => [],
    projectBindingForWire: () => ({ display_name: "Spotify - owner", connection_id: "account" }),
  };
}
const model = await buildHostedMcpConsentChallengeModel("challenge", "owner", pickerCapabilities(), {}, null);

afterEach(cleanup);
after(() => dom.window.close());

function assertPlainCopy(original) {
  const root = original.cloneNode(true);
  for (const details of root.querySelectorAll("details")) {
    if (details.querySelector("summary")?.textContent === "Technical details") {
      details.remove();
    }
  }
  const copy = [root.textContent ?? ""];
  for (const element of root.querySelectorAll("[aria-label], [placeholder], [title]")) {
    copy.push(element.getAttribute("aria-label") ?? "");
    copy.push(element.getAttribute("placeholder") ?? "");
    copy.push(element.getAttribute("title") ?? "");
  }
  const renderedCopy = copy.join(" ");
  assert.doesNotMatch(renderedCopy, /\b(?:grant|client|scope|stream|token|oauth|pkce|challenge)\b/i);
  assert.doesNotMatch(renderedCopy, /\b[a-z]+_[a-z]+\b/i, "raw field names must stay off the screen");
  // Lead review: the product is DataConnect; no protocol name on this screen.
  assert.doesNotMatch(renderedCopy, /\bPDPP\b/i);
}

test("verified state uses one trust line and plain consumer actions", () => {
  const verifiedModel = structuredClone(model);
  verifiedModel.client.trust = "domain";
  verifiedModel.client.domain = "spotify.example";
  const view = render(
    createElement(ConsentScreen, {
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      model: verifiedModel,
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    })
  );
  assert.ok(view.getByRole("heading", { name: approvalHeadline(verifiedModel.client.name, ["Spotify"]) }));
  assert.ok(view.getByText("Anything you leave unticked stays private."));
  assert.ok(view.getByText(/· verified at /));
  assert.equal(view.queryByText("Verified"), null);
  assert.equal(view.queryByText("The name is what the app calls itself."), null);
  assert.equal(view.queryByRole("button", { name: "What does this mean?" }), null);
  assert.ok(view.getByRole("button", { name: "Allow" }));
  assert.ok(view.getByRole("button", { name: "Don’t allow" }));
  assertPlainCopy(view.container);
});

test("an unverified request names the callback without a trust chip", () => {
  const unverifiedModel = structuredClone(model);
  unverifiedModel.client.trust = "unverified";
  unverifiedModel.client.domain = "claimed.example";
  unverifiedModel.client.returnTo = "spotify.example";
  const view = render(
    createElement(ConsentScreen, {
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      model: unverifiedModel,
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    })
  );
  assert.ok(view.getByText("After you approve, you go back to spotify.example."));

  assert.doesNotMatch(view.container.textContent ?? "", /not verified/i);
  assert.doesNotMatch(view.container.textContent ?? "", /Verified domain/);
  assert.ok(view.getByText(unverifiedAppWarning));
  assertPlainCopy(view.container);
});

test("a return place that cannot be read says DataConnect can’t tell, and the text as sent is not on the page", () => {
  const unreadable = structuredClone(model);
  unreadable.client.trust = "unverified";
  unreadable.client.returnTo = "exa mple.com";
  const view = render(
    createElement(ConsentScreen, {
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      model: unreadable,
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    })
  );
  assert.ok(view.getByText("DataConnect can’t tell where you go after you approve."));
  // The text as sent is only in the Technical details fold (the request as plain text), never in the page's words.
  const words = view.container.cloneNode(true);
  for (const pre of words.querySelectorAll("pre")) pre.remove();
  assert.doesNotMatch(words.textContent ?? "", /exa mple|No address given/);
  assert.match([...view.container.querySelectorAll("pre")].map((pre) => pre.textContent).join(""), /"returnTo": "exa mple\.com"/);
  assert.equal(view.container.querySelector('a[href*="exa"]'), null, "never a link");
  cleanup();
});

test("a page given the address of its technical details links to it and carries none of that text itself", () => {
  const href = "/consent?challenge=example&technical=1";
  const view = render(createElement(ConsentScreen, {
    acceptAction: async () => ({ ok: true, redirectUrl: "" }),
    model,
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    technicalHref: href,
  }));
  assert.equal(view.container.querySelectorAll("pre").length, 0, "the request as sent is not in the page");
  assert.ok(view.container.querySelector(`a[href="${href}"]`), "the page links to it");
  cleanup();
});

test("the header says where this DataConnect is in people’s words, never a raw address", () => {
  const header = (address) => {
    const view = render(createElement(ConsentScreen, {
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      dataConnectAddress: address,
      model: buildConsentDemoModel("normal"),
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    }));
    const text = view.container.querySelector("header")?.textContent ?? "";
    cleanup();
    return text;
  };
  assert.equal(header("http://127.0.0.1:18702"), "DataConnecton this computer");
  assert.equal(header("http://[::1]:18702"), "DataConnecton this computer");
  assert.equal(header("https://data.example.com"), "DataConnectdata.example.com");
  assert.equal(header("https://data.example.com:8443"), "DataConnectdata.example.com:8443");
  // An address that cannot be read is left out, never shown as given.
  assert.equal(header("https://exa mple.com"), "DataConnect");
});

test("domain proof does not say the website is unverified", () => {
  const domainModel = structuredClone(model);
  domainModel.client.trust = "domain";
  domainModel.client.domain = "spotify.example";
  const view = render(
    createElement(ConsentScreen, {
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      model: domainModel,
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    })
  );
  assert.match(view.container.textContent ?? "", /spotify\.example/);
  assert.doesNotMatch(view.container.textContent ?? "", /not verified/i);
  assertPlainCopy(view.container);
});

test("many-source state keeps search and filters the source rows", () => {
  const template = model.sources[0];
  const manyModel = structuredClone(model);
  manyModel.sources = Array.from({ length: 12 }, (_, index) => ({
    ...template,
    id: `spotify:account-${index + 1}`,
    connectionId: `account-${index + 1}`,
    name: "Spotify",
    account: `Spotify - person${index + 1}@example.com`,
    accountLabel: `person${index + 1}@example.com`,
    streams: template.streams.map((stream) => ({
      ...stream,
      id: `spotify:account-${index + 1}:${stream.name}`,
      selected: false,
    })),
  }));
  const view = render(
    createElement(ConsentScreen, {
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      model: manyModel,
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    })
  );
  fireEvent.click(view.getByRole("checkbox", { name: "person1@example.com" }));
  fireEvent.click(view.getByRole("checkbox", { name: "person2@example.com" }));
  assert.ok(view.getByRole("checkbox", { name: "person1@example.com" }).checked);
  assert.ok(view.getByRole("checkbox", { name: "person2@example.com" }).checked);
  confirmShare(view);
  assert.match(view.getByRole("complementary", { name: "Your choice" }).textContent, /2 data sources/);
  const search = view.getByRole("searchbox", { name: "Find a data source" });
  fireEvent.change(search, { target: { value: "person12@example.com" } });
  assert.ok(view.getByText("1 of 12 data sources match"));
  const shown = view.getByRole("checkbox", { name: "person12@example.com" });
  assert.equal(shown.checked, false);
  assert.match(view.getByRole("complementary", { name: "Your choice" }).textContent, /2 data sources/);
  assert.ok(view.getByText("2 ticked, not shown."));
  fireEvent.click(shown);
  assert.ok(view.getByText("2 more ticked, not shown."));
  fireEvent.click(shown);
  assert.ok(view.getByText("2 ticked, not shown."));
  assertPlainCopy(view.container);
});

test("a tick stands only for the choice it was given for: any later edit needs a fresh tick before Allow works", async () => {
  const template = model.sources[0];
  const twoModel = structuredClone(model);
  twoModel.sources = [1, 2].map((n) => ({
    ...template,
    id: `spotify:account-${n}`,
    connectionId: `account-${n}`,
    name: "Spotify",
    account: `Spotify - person${n}@example.com`,
    accountLabel: `person${n}@example.com`,
    streams: template.streams.map((stream) => ({ ...stream, id: `spotify:account-${n}:${stream.name}`, selected: false })),
  }));
  const decisions = [];
  const view = render(
    createElement(ConsentScreen, {
      acceptAction: async (decision) => {
        decisions.push(decision);
        return { ok: true, redirectUrl: "" };
      },
      model: twoModel,
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    })
  );
  const tick = () => within(view.container).getByRole("checkbox", { name: /This is what I want to share/ });
  const allow = () => view.getByRole("button", { name: "Allow" });
  const edits = [
    ["the sources", () => fireEvent.click(view.getByRole("checkbox", { name: "person2@example.com" }))],
    ["the length", () => fireEvent.click(view.getByRole("button", { name: "24 hours" }))],
  ];
  fireEvent.click(view.getByRole("checkbox", { name: "person1@example.com" }));
  for (const [what, edit] of edits) {
    fireEvent.click(tick());
    assert.ok(tick().checked, "ticked for the choice on screen");
    assert.equal(allow().disabled, false, "Allow is ready once ticked");
    edit();
    assert.equal(tick().checked, false, `editing ${what} after the tick clears it`);
    assert.equal(allow().disabled, true, `Allow waits for a fresh tick after editing ${what}`);
    fireEvent.click(allow());
    assert.equal(decisions.length, 0, `pressing the greyed Allow after editing ${what} sends nothing`);
  }
  // Undoing an edit does not bring an old tick back: only a new tick counts.
  fireEvent.click(tick());
  assert.equal(allow().disabled, false);
  fireEvent.click(view.getByRole("checkbox", { name: "person2@example.com" }));
  fireEvent.click(view.getByRole("checkbox", { name: "person2@example.com" }));
  assert.equal(tick().checked, false, "going back to an earlier choice still needs a new tick");
  assert.equal(allow().disabled, true);
  fireEvent.click(tick());
  await act(async () => {
    fireEvent.click(allow());
  });
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].confirmed, true, "the tick sent is the one given for the choice that was allowed");
});

test("the demo model provides stable normal, trust, and many-source render states", () => {
  const normal = buildConsentDemoModel("normal");
  const verified = buildConsentDemoModel("verified");
  const unverified = buildConsentDemoModel("not-verified");
  const many = buildConsentDemoModel("many");
  assert.equal(normal.client.trust, "domain");
  assert.equal(verified.client.trust, "domain");
  assert.equal(unverified.client.trust, "unverified");
  assert.equal(many.sources.length, 12);
  for (const demoModel of [normal, verified, unverified, many]) {
    const view = render(
      createElement(ConsentScreen, {
        acceptAction: async () => ({ ok: true, redirectUrl: "" }),
        demoOnly: true,
        model: demoModel,
        rejectAction: async () => ({ ok: true, redirectUrl: "" }),
      })
    );
    assertPlainCopy(view.container);
  }
});

test("production ignores every consent demo query", () => {
  assert.equal(resolveConsentDemoState("many", "production"), null);
  assert.equal(resolveConsentDemoState("expired", "production"), null);
  assert.equal(resolveConsentDemoState("many", "development"), "many");
  assert.equal(resolveConsentDemoState("unknown", "development"), null);
});

test("demo decisions never call a server action", () => {
  let accepted = false;
  let rejected = false;
  const view = render(
    createElement(ConsentScreen, {
      acceptAction: async () => {
        accepted = true;
        return { ok: true, redirectUrl: "" };
      },
      demoOnly: true,
      model: buildConsentDemoModel("normal"),
      rejectAction: async () => {
        rejected = true;
        return { ok: true, redirectUrl: "" };
      },
    })
  );
  fireEvent.click(view.getByRole("checkbox", { name: "Spotify" }));
  pressAllow(view);
  fireEvent.click(view.getByRole("button", { name: "Don’t allow" }));
  assert.equal(accepted, false);
  assert.equal(rejected, false);
});

test("expired state gives one plain next step", () => {
  const view = render(createElement(ConsentUnavailable, { kind: "expired" }));
  assert.ok(view.getByRole("heading", { name: "This request has run out." }));
  assert.doesNotMatch(view.container.textContent ?? "", /ChatGPT/);
  assertPlainCopy(view.container);
});

test("load-error state offers a retry and plain next step", () => {
  let retried = false;
  const view = render(
    createElement(ConsentUnavailable, {
      kind: "error",
      onRetry: () => {
        retried = true;
      },
    })
  );
  assert.ok(view.getByRole("heading", { name: "This request couldn’t be loaded." }));
  assert.doesNotMatch(view.container.textContent ?? "", /ChatGPT/);
  fireEvent.click(view.getByRole("button", { name: "Try again" }));
  assert.equal(retried, true);
  assertPlainCopy(view.container);
});

test("a request that is gone is served as plain markup with a heading and the one next step, and no button", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const html = JSDOM.fragment(renderToStaticMarkup(createElement(ConsentUnavailable, { kind: "unavailable" })));
  assert.equal(html.querySelector("h1")?.textContent, approvalLabels.requestUnavailable);
  assert.ok((html.textContent ?? "").includes(approvalLabels.reconnectFromApp));
  assert.equal(html.querySelector("button"), null);
  assert.deepEqual([...html.querySelectorAll("a")].map((link) => link.getAttribute("href")), ["/"], "the only link is the DataConnect mark's own; none goes back to the app");
});

test("normal state renders Spotify’s declared record label and description", async () => {
  const { view } = await journey();
  assert.ok(view.getByRole("checkbox", { name: "Your playlists" }));
  const playlists = manifest.streams.find((stream) => stream.name === "playlists");
  assert.ok(view.getByText(playlists.display.detail));
  confirmShare(view);
  assert.match(view.getByRole("complementary", { name: "Your choice" }).textContent, /1 data source/);
  assertPlainCopy(view.container);
});

test("the screen begins with the decision controls in flow before hydration", async () => {
  const { renderToString } = await import("react-dom/server");
  const props = {
    acceptAction: async () => ({ ok: true, redirectUrl: "" }),
    model,
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  };
  const markup = JSDOM.fragment(renderToString(createElement(ConsentScreen, props)));
  assert.equal(markup.querySelector("[data-hydrated]")?.getAttribute("data-hydrated"), "false");
  assert.equal(markup.querySelector("[data-bar]")?.getAttribute("data-bar"), "flow");
  const view = render(createElement(ConsentScreen, props));
  await act(async () => {});
  assert.equal(view.container.querySelector("[data-hydrated]")?.getAttribute("data-hydrated"), "true");
});

test("a page that posts a plain form shows every type of data of a source before its scripts run, and folds them once they have", async () => {
  const { renderToString } = await import("react-dom/server");
  const plain = {
    acceptAction: async () => ({ ok: true, redirectUrl: "" }),
    allowFormAction: async () => {},
    denyFormAction: async () => {},
    model,
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  };
  const lists = (props) => [...JSDOM.fragment(renderToString(createElement(ConsentScreen, props))).querySelectorAll('[id^="types-"]')];
  // A tick on the source stands for every type of data listed under it, and nothing can open the list without scripts.
  assert.ok(lists(plain).length > 0);
  for (const list of lists(plain)) assert.equal(list.hasAttribute("hidden"), false, "the types of data are in the page");
  // Without a plain form a tick is only ever made on a page that can open its lists, so they start folded as before.
  const scripted = lists({ ...plain, allowFormAction: undefined, denyFormAction: undefined });
  assert.ok(scripted.some((list) => list.hasAttribute("hidden")));
  // The page reads its form as the scripts attach, which needs the browser's own FormData and input class.
  const node = { FormData: globalThis.FormData, HTMLInputElement: globalThis.HTMLInputElement };
  globalThis.FormData = dom.window.FormData;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  try {
    const view = render(createElement(ConsentScreen, plain));
    await act(async () => {});
    assert.ok([...view.container.querySelectorAll('[id^="types-"]')].some((list) => list.hasAttribute("hidden")), "folded once the scripts have run");
  } finally {
    globalThis.FormData = node.FormData;
    globalThis.HTMLInputElement = node.HTMLInputElement;
  }
});

test("a page as served to a browser without its scripts has no count, no reason for Allow and no box switched off", async () => {
  const { renderToString } = await import("react-dom/server");
  const html = renderToString(createElement(ConsentScreen, {
    acceptAction: async () => ({ ok: true, redirectUrl: "" }),
    allowFormAction: async () => {},
    denyFormAction: async () => {},
    model,
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  }));
  const page = JSDOM.fragment(html);
  const text = page.textContent ?? "";
  assert.doesNotMatch(text, /\d+\s+of\s+\d+\s+types?\s+of\s+data/, "no count of ticked types");
  assert.doesNotMatch(text, /Tick at least one data source/, "no reason for a button");
  assert.doesNotMatch(text, /Select all|Clear\b/, "no choice that needs a script");
  assert.equal(page.querySelectorAll("input:disabled, button:disabled").length, 0, "nothing drawn switched off");
  assert.equal(page.querySelectorAll('button[aria-controls^="types-"]').length, 0, "no button that opens a list");
  assert.ok(page.querySelectorAll('input[type="checkbox"][name="stream"]').length > 0, "each type has its own box");
  // Once its scripts have run the page has them.
  const nodeFormData = globalThis.FormData;
  const nodeInput = globalThis.HTMLInputElement;
  globalThis.FormData = dom.window.FormData;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  try {
    const view = render(createElement(ConsentScreen, {
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      allowFormAction: async () => {},
      denyFormAction: async () => {},
      model,
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    }));
    await act(async () => {});
    assert.match(view.container.textContent ?? "", /\d+\s+of\s+\d+\s+types?\s+of\s+data/);
    assert.ok(view.getByText("Tick at least one data source."));
    assert.ok(view.getByText("Select all"));
  } finally {
    globalThis.FormData = nodeFormData;
    globalThis.HTMLInputElement = nodeInput;
  }
});

test("field titles label controls without exposing raw names", async () => {
  const titledModel = structuredClone(model);
  titledModel.sources[0].streams[0].fields = [
    { name: "owner_id", label: "Playlist owner", description: "Who owns this playlist.", required: false },
    { name: "snapshot_id", required: false },
  ];
  const props = {
    connectorIndex: {},
    model: titledModel,
    acceptAction: async () => ({ ok: true, redirectUrl: "" }),
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  };
  const view = render(createElement(ConsentScreen, props));
  const source = view.getByRole("checkbox", { name: "Spotify" });
  fireEvent.click(source);
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: /^Show types of data for/ }));
  });
  const stream = titledModel.sources[0].streams[0];
  const panel = view.getByRole("checkbox", { name: stream.label }).parentElement;
  await act(async () => {
    fireEvent.click(within(panel).getByRole("button", { name: "Limit fields or dates" }));
  });
  assert.ok(within(panel).getByRole("checkbox", { name: /Playlist owner/ }));
  assert.ok(within(panel).getByText("Playlist owner"));
  assert.equal(within(panel).queryByText("owner_id"), null);
  assert.equal(within(panel).getAllByText("Who owns this playlist.").length, 1);
  assert.ok(within(panel).getByRole("checkbox", { name: "Snapshot Identifier" }));
});

for (const retryable of [true, false]) {
  test(`a failed approval ${retryable ? "keeps Allow when the request is usable" : "returns to Apps when the request is spent"}`, async () => {
    const view = render(createElement(ConsentScreen, {
      model,
      acceptAction: async () => retryable
        ? { ok: false, message: "This request could not be completed. Try again." }
        : { ok: false, message: "This request could not be completed.", terminal: true },
      rejectAction: async () => assert.fail("Deny was not pressed"),
    }));
    try {
      fireEvent.click(view.getByRole("checkbox", { name: "Spotify" }));
      await act(async () => pressAllow(view));
      if (retryable) {
        assert.match(view.getByRole("alert").textContent, /Try again\./);
        assert.equal(view.getByRole("button", { name: "Allow" }).disabled, false);
        assert.equal(view.queryByRole("link", { name: "Back to Apps" }), null);
        assert.ok(view.getByRole("checkbox", { name: "Spotify" }).checked);
      } else {
        assert.ok(view.getByRole("heading", { name: "This request could not be completed." }));
        assert.equal(view.queryByRole("button", { name: "Allow" }), null);
        assert.equal(view.queryByRole("checkbox"), null);
        assert.deepEqual(view.getAllByRole("link").map(link => [link.textContent, link.getAttribute("href")]), [["DataConnect", "/"], ["Back to Apps", "/apps"]]);
      }
    } finally {
      cleanup();
    }
  });
}

async function journey() {
  let decision;
  const props = {
    connectorIndex: {},
    model,
    acceptAction: async (value) => {
      decision = value;
      // Capture at the action boundary without navigating JSDOM away.
      return { ok: false, message: "Try again." };
    },
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  };
  const view = render(createElement(ConsentScreen, props));
  fireEvent.click(view.getByRole("checkbox", { name: "Spotify" }));
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: /^Show types of data for/ }));
  });
  const saved = model.sources[0].streams.find((stream) => stream.name === "saved_tracks");
  const panel = view.getByRole("checkbox", { name: saved.label }).parentElement;
  await act(async () => {
    fireEvent.click(within(panel).getByRole("button", { name: "Limit fields or dates" }));
  });
  return {
    view,
    panel,
    updateModel(nextModel) {
      view.rerender(createElement(ConsentScreen, { ...props, model: nextModel }));
    },
    async submit() {
      await act(async () => {
        pressAllow(view);
      });
      assert.ok(decision);
      return decision;
    },
  };
}

test("an interrupted approval shows one way on and removes the decision controls", async () => {
  const view = render(createElement(ConsentScreen, {
    model,
    acceptAction: async () => { throw new Error("The reply was interrupted"); },
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  }));
  fireEvent.click(view.getByRole("checkbox", { name: "Spotify" }));
  await act(async () => { pressAllow(view); });
  assert.match(view.getByRole("heading", { level: 1 }).textContent, /request could not be completed/);
  assert.ok(view.getByRole("link", { name: "Back to Apps" }));
  assert.equal(view.getByRole("alert").textContent, "Go back to the app that asked and try again.");
  assert.equal(view.queryByRole("checkbox"), null);
  assert.equal(view.queryByRole("button", { name: "Allow" }), null);
});

test("dates stay local to the chosen record kind and resolve against its declaration", async () => {
  const { view, panel, submit } = await journey();
  fireEvent.change(within(panel).getByLabelText("added since"), { target: { value: "2026-03-01" } });
  fireEvent.change(within(panel).getByLabelText("added until"), { target: { value: "2026-03-31" } });
  assert.equal(within(panel).queryByRole("button", { name: "Apply to all selected kinds of records" }), null);
  const decision = await submit();
  assert.deepEqual(decision.streamRanges["spotify:account:saved_tracks"], { since: "2026-03-01", until: "2026-03-31" });
  for (const stream of model.sources[0].streams) {
    assert.deepEqual(
      decision.streamRanges[stream.id],
      stream.name === "saved_tracks" ? { since: "2026-03-01", until: "2026-03-31" } : undefined
    );
    const declaration = manifest.streams.find((candidate) => candidate.name === stream.name);
    const result = resolveStreamScopeSelection(declaration, decision.streamRanges[stream.id] ?? {});
    assert.equal(result.error, undefined, JSON.stringify(result.error));
  }
  assert.ok(view.getByRole("alert"));
});

test("until-only dates are summarized and preserved in the submitted decision", async () => {
  const { panel, submit } = await journey();
  fireEvent.change(within(panel).getByLabelText("added until"), { target: { value: "2026-03-31" } });
  assert.ok(within(panel).getByText("Data through Mar 31, 2026"));
  assert.equal(within(panel).queryByText("All dates"), null);
  const range = (await submit()).streamRanges["spotify:account:saved_tracks"];
  assert.deepEqual(range, { until: "2026-03-31" });
  const declaration = manifest.streams.find((stream) => stream.name === "saved_tracks");
  assert.deepEqual(resolveStreamScopeSelection(declaration, range).selection.timeRange, {
    until: "2026-04-01T00:00:00.000Z",
  });
});

test("serialization drops a stale date when the current model no longer declares a time capability", async () => {
  const { panel, updateModel, submit } = await journey();
  fireEvent.change(within(panel).getByLabelText("added until"), { target: { value: "2026-03-31" } });
  updateModel({
    ...model,
    sources: model.sources.map((source) => ({
      ...source,
      streams: source.streams.map((stream) => ({ ...stream, timePhrase: undefined })),
    })),
  });
  assert.deepEqual((await submit()).streamRanges, {});
});

test("cleared dates and dates on deselected streams are omitted", async () => {
  const { view, panel, submit } = await journey();
  fireEvent.change(within(panel).getByLabelText("added until"), { target: { value: "2026-03-31" } });
  fireEvent.change(within(panel).getByLabelText("added until"), { target: { value: "" } });
  assert.deepEqual((await submit()).streamRanges, {});
  fireEvent.change(within(panel).getByLabelText("added until"), { target: { value: "2026-03-31" } });
  const saved = model.sources[0].streams.find((stream) => stream.name === "saved_tracks");
  fireEvent.click(view.getByRole("checkbox", { name: saved.label }));
  assert.deepEqual((await submit()).streamRanges, {});
});

test("connector marks use resolved connector identity without changing consent selection", async () => {
  const source = model.sources[0];
  assert.equal(source.connectorId, manifest.connector_id);
  assert.equal(source.id, "spotify:account");
  assert.equal(source.selectionValue, "source");
  const view = render(
    createElement(ConsentScreen, {
      connectorIndex: {},
      model,
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    })
  );
  assert.ok(
    view.container.querySelector(".pdpp-connector-icon svg"),
    "the connector mark should not depend on an optional manifest icon"
  );
});

test("older consent models without connector provenance get the letter tile, no stand-in glyph", () => {
  const legacy = structuredClone(model);
  for (const source of legacy.sources) {
    delete source.connectorId;
    source.icon = null;
  }
  const view = render(
    createElement(ConsentScreen, {
      connectorIndex: {},
      model: legacy,
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    })
  );
  assert.equal(
    view.container.querySelector("[data-approval-source-stand-in]"),
    null,
    "no stand-in glyph anywhere on an approval page"
  );
  assert.equal(
    view.container.querySelector(".pdpp-connector-icon .pdpp-monogram")?.textContent,
    "S",
    "a connector with no mark gets the letter tile, as on every other page"
  );
});

const whiteGlyph = '<svg viewBox="0 0 24 24"><path fill="#ffffff" d="M3 3h18v18H3z"/></svg>';

function buildModelFor(connectorManifest) {
  return buildHostedMcpConsentChallengeModel(
    "challenge",
    "owner",
    {
      canonicalConnectorKey: () => "spotify",
      encodeHostedMcpSelection: () => "source",
      encodeHostedMcpStreamSelection: ({ streamName }) => streamName,
      getConnectorManifest: async () => connectorManifest,
      hostedMcpSourceKey: () => "spotify:account",
      isInternalConnectorId: () => false,
      listActiveBindingsForGrant: async () => [{ connectorInstanceId: "account" }],
      listRegisteredConnectorIds: async () => [manifest.connector_id],
      listKnownEmptyStreams: async () => [],
      projectBindingForWire: () => ({ display_name: "Spotify - owner", connection_id: "account" }),
    },
    {},
    null
  );
}

function renderModel(consentModel, options) {
  return render(
    createElement(ConsentScreen, {
      model: consentModel,
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    }), options
  );
}

async function sizeKindDescription(description, available, natural) {
  const group = description.closest("label").parentElement;
  Object.defineProperty(group, "clientWidth", { configurable: true, value: available });
  Object.defineProperty(description, "scrollWidth", { configurable: true, value: natural });
  await act(async () => resizers.get(group)?.([]));
}

async function kindAccessibilityFixture() {
  const sample = structuredClone(buildConsentDemoModel("normal"));
  const sentence = "Order numbers, dates, totals and the delivery status for each order.";
  const stream = { ...sample.sources[0].streams[0], selected: false, sentence };
  sample.sources = [{ ...sample.sources[0], streams: [stream] }];
  const view = renderModel(sample, { wrapper: ({ children }) => createElement("form", null, children) });
  const description = view.getByText(sentence);
  const label = description.closest("label");
  const tick = view.container.querySelector(`[id="${label.htmlFor}"]`);
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: /^Show types of data for/ }));
  });
  return { view, stream, sentence, description, tick };
}

test("a kind checkbox names only its label and describes the full clamped sentence", async () => {
  const { stream, sentence, description, tick } = await kindAccessibilityFixture();
  await sizeKindDescription(description, 100, 500);
  assert.equal(computeAccessibleName(tick), stream.label);
  assert.equal(computeAccessibleDescription(tick), sentence);
  assert.equal(description.textContent, sentence);
});

test("two accounts with the same kind keep unique accessibility targets within each row", async () => {
  const { hostedMcpSourceKey } = await import("../../../../../reference-implementation/server/hosted-mcp-selection.ts");
  const sample = await buildHostedMcpConsentChallengeModel("challenge", "owner", {
    canonicalConnectorKey: () => "spotify",
    encodeHostedMcpSelection: ({ connectionId }) => connectionId,
    encodeHostedMcpStreamSelection: ({ connectionId, streamName }) => `${connectionId}:${streamName}`,
    getConnectorManifest: async () => manifest,
    hostedMcpSourceKey,
    isInternalConnectorId: () => false,
    listActiveBindingsForGrant: async () => ["alice", "bob"].map(connectorInstanceId => ({ connectorInstanceId })),
    listRegisteredConnectorIds: async () => [manifest.connector_id],
    listKnownEmptyStreams: async () => [],
    projectBindingForWire: binding => ({ display_name: binding.connectorInstanceId, connection_id: binding.connectorInstanceId }),
  }, {}, null);
  sample.sources = sample.sources.map(source => ({ ...source, streams: source.streams.slice(0, 1) }));
  assert.equal(sample.sources.length, 2);
  assert.equal(sample.sources[0].streams[0].name, sample.sources[1].streams[0].name);
  const view = renderModel(sample);
  const ticks = [...view.container.querySelectorAll('input[type="checkbox"][aria-labelledby]')];
  assert.equal(ticks.length, 2);
  for (const tick of ticks) {
    const row = tick.parentElement;
    const description = row.querySelector('[id$="-description"]');
    await sizeKindDescription(description, 100, 500);
    assert.equal(computeAccessibleName(tick), sample.sources[0].streams[0].label);
    assert.equal(computeAccessibleDescription(tick), description.textContent);
    assert.equal(document.getElementById(tick.getAttribute("aria-describedby")), description);
    assert.ok(row.contains(document.getElementById(tick.getAttribute("aria-labelledby"))));
    assert.equal(row.querySelector('button[aria-controls]').getAttribute("aria-controls"), description.id);
  }
  const elementsWithIds = [...document.querySelectorAll("[id]")];
  for (const element of view.container.querySelectorAll("[aria-labelledby], [aria-describedby], [aria-controls]")) {
    for (const attribute of ["aria-labelledby", "aria-describedby", "aria-controls"]) {
      for (const id of (element.getAttribute(attribute) ?? "").split(/\s+/).filter(Boolean)) {
        assert.equal(elementsWithIds.filter(target => target.id === id).length, 1, `${attribute} resolves uniquely: ${id}`);
      }
    }
  }
});

test("More is a keyboard button that expands only its sentence without selecting or submitting", async () => {
  const { view, sentence, description, tick } = await kindAccessibilityFixture();
  await sizeKindDescription(description, 100, 500);
  const more = view.getByRole("button", { name: "More" });
  assert.equal(more.type, "button");
  assert.equal(more.getAttribute("aria-expanded"), "false");
  assert.equal(more.getAttribute("aria-controls"), description.id);
  assert.equal(more.closest("label"), null);
  const form = more.closest("form");
  const before = [...new dom.window.FormData(form)];
  let submits = 0;
  form.addEventListener("submit", event => { event.preventDefault(); submits++; });
  const { default: userEvent } = await import("@testing-library/user-event");
  const user = userEvent.setup({ document: dom.window.document });
  more.focus();
  await act(async () => user.keyboard("{Enter}"));
  const less = view.getByRole("button", { name: "Less" });
  assert.equal(less.getAttribute("aria-expanded"), "true");
  assert.equal(computeAccessibleDescription(tick), sentence);
  assert.equal(tick.checked, false);
  await act(async () => user.keyboard(" "));
  assert.equal(view.getByRole("button", { name: "More" }).getAttribute("aria-expanded"), "false");
  assert.equal(tick.checked, false);
  assert.equal(submits, 0);
  assert.deepEqual([...new dom.window.FormData(form)], before);
});

test("a sentence that fits has no More button, including after its row grows", async () => {
  const { view, description } = await kindAccessibilityFixture();
  await sizeKindDescription(description, 500, 100);
  assert.equal(view.queryByRole("button", { name: "More" }), null);
  await sizeKindDescription(description, 100, 500);
  assert.ok(view.getByRole("button", { name: "More" }));
  await sizeKindDescription(description, 600, 500);
  assert.equal(view.queryByRole("button", { name: "More" }), null);
});

test("Less returns focus to the tick when an expanded sentence fits after resizing", async () => {
  const { view, description, tick } = await kindAccessibilityFixture();
  await sizeKindDescription(description, 100, 500);
  const { default: userEvent } = await import("@testing-library/user-event");
  const user = userEvent.setup({ document: dom.window.document });
  view.getByRole("button", { name: "More" }).focus();
  await act(async () => user.keyboard("{Enter}"));
  await sizeKindDescription(description, 600, 500);
  const less = view.getByRole("button", { name: "Less" });
  assert.equal(document.activeElement, less);
  let submits = 0;
  less.closest("form").addEventListener("submit", event => { event.preventDefault(); submits++; });
  await act(async () => user.keyboard("{Enter}"));
  assert.equal(view.queryByRole("button", { name: "More" }), null);
  assert.equal(view.queryByRole("button", { name: "Less" }), null);
  assert.equal(document.activeElement === tick, true);
  assert.equal(tick.checked, false);
  assert.equal(submits, 0);
});

test("font loading remeasures collapsed overflow while expanded and removes its listener on unmount", async () => {
  const fonts = new dom.window.EventTarget();
  fonts.ready = Promise.resolve(fonts);
  const previous = Object.getOwnPropertyDescriptor(document, "fonts");
  let listeners = 0;
  const add = fonts.addEventListener.bind(fonts);
  const remove = fonts.removeEventListener.bind(fonts);
  fonts.addEventListener = (...args) => { if (args[0] === "loadingdone") listeners++; add(...args); };
  fonts.removeEventListener = (...args) => { if (args[0] === "loadingdone") listeners--; remove(...args); };
  Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
  try {
    const { view, description, tick } = await kindAccessibilityFixture();
    await sizeKindDescription(description, 100, 500);
    await act(async () => fireEvent.click(view.getByRole("button", { name: "More" })));
    const group = description.closest("label").parentElement;
    // A wrapping sentence reports its box width, while nowrap exposes its natural width.
    let collapsedMeasurements = 0;
    Object.defineProperty(description, "scrollWidth", { configurable: true, get: () => {
      if (!description.hasAttribute("data-expanded")) collapsedMeasurements++;
      return description.style.whiteSpace === "nowrap" ? 500 : group.clientWidth;
    } });
    await act(async () => fonts.dispatchEvent(new dom.window.Event("loadingdone")));
    await act(async () => fireEvent.click(view.getByRole("button", { name: "Less" })));
    assert.ok(view.getByRole("button", { name: "More" }));
    await act(async () => fireEvent.click(view.getByRole("button", { name: "More" })));
    const less = view.getByRole("button", { name: "Less" });
    less.focus();
    Object.defineProperty(group, "clientWidth", { configurable: true, value: 600 });
    await act(async () => fonts.dispatchEvent(new dom.window.Event("loadingdone")));
    assert.equal(document.activeElement, less);
    assert.equal(description.style.whiteSpace, "");
    assert.equal(tick.checked, false);
    const beforeCollapse = collapsedMeasurements;
    await act(async () => fireEvent.click(less));
    assert.ok(collapsedMeasurements > beforeCollapse, "Collapsing remeasures with the current expanded state");
    assert.equal(document.activeElement, tick, "Collapsing the fitting description returns focus to its tick");
    assert.equal(view.queryByRole("button", { name: "More" }), null);
    view.unmount();
    assert.equal(listeners, 0);
  } finally {
    if (previous) Object.defineProperty(document, "fonts", previous);
    else delete document.fonts;
  }
});

test("a kind’s description shares its tick target while More remains a separate control", async () => {
  const sample = structuredClone(buildConsentDemoModel("normal"));
  const source = sample.sources[0];
  const sentence = "Order numbers, dates, totals and the delivery status for each order.";
  sample.sources = [{ ...source, streams: [{ ...source.streams[0], selected: false, sentence }] }];
  const view = renderModel(sample);
  const description = view.getByText(sentence);
  const label = description.closest("label");
  assert.ok(label);
  const tick = view.container.querySelector(`[id="${label.htmlFor}"]`);
  assert.equal(tick.checked, false);
  assert.equal(view.queryByRole("button", { name: "Limit fields or dates" }), null);
  fireEvent.click(view.getByRole("button", {name:/^Show types of data for/}));
  await act(async () => fireEvent.click(description));
  assert.equal(tick.checked, true);
  assert.ok(view.getByRole("button", { name: "Limit fields or dates" }));
  await sizeKindDescription(description, 100, 500);
  const more = view.getByText("More");
  assert.equal(more.closest("label"), null);
  await act(async () => fireEvent.click(more));
  assert.equal(tick.checked, true);
});

test("a white-glyph connector mark keeps its declared brand background on the consent screen", async () => {
  const whiteGlyphModel = await buildModelFor({
    ...manifest,
    brand: { background_color: "#1DB954" },
    icon: { kind: "inline_svg", svg: whiteGlyph },
  });
  const tile = renderModel(whiteGlyphModel).container.querySelector("section .pdpp-connector-icon");
  assert.ok(tile?.querySelector("svg path"), "the manifest’s glyph renders, not a fallback mark");
  assert.equal(
    dom.window.getComputedStyle(tile).backgroundColor,
    "rgb(29, 185, 84)",
    "a white glyph needs the connector’s declared brand background to be visible"
  );
});

// brand.background_color is not covered by validateManifestIcon, so the consent
// model must reject anything that is not a hex color before it reaches the tile.
for (const [label, value] of [
  ["a CSS keyword that paints nothing", "transparent"],
  ["a color the glyph cannot contrast against", "white"],
  ["a CSS function", "rgb(0 0 0 / 0)"],
  ["a declaration break-out", "#fff; background-image: url(//x/y)"],
  ["a number", 0xff_ff_ff],
  ["an empty string", ""],
]) {
  test(`an invalid brand background (${label}) falls back to the default tile`, async () => {
    const invalidModel = await buildModelFor({
      ...manifest,
      brand: { background_color: value },
      icon: { kind: "inline_svg", svg: whiteGlyph },
    });
    assert.equal(invalidModel.sources[0].icon.backgroundColor, undefined);
    const tile = renderModel(invalidModel).container.querySelector("section .pdpp-connector-icon");
    // Add-page decision 5: a single-colour glyph with no valid brand tile is
    // drawn as a text-colour mask (a white glyph would vanish on the light
    // theme), so the glyph renders as the mask image, not as an inline <svg>.
    const tileStyle = tile?.getAttribute("style") ?? "";
    assert.ok(tile?.classList.contains("bg-foreground"), "the glyph is filled with the text colour");
    assert.ok(
      tileStyle.includes(encodeURIComponent('d="M3 3h18v18H3z"')),
      "the glyph still renders, as the manifest’s own glyph"
    );
    assert.equal(tile.style.backgroundColor, "", "no inline background: the invalid brand colour is not applied");
    assert.doesNotMatch(tileStyle, /\/\/x\/y|background-image/, "nothing from the rejected value reaches the tile");
  });
}

test("a short hex brand background is accepted", async () => {
  const shortHexModel = await buildModelFor({
    ...manifest,
    brand: { background_color: "#1db" },
    icon: { kind: "inline_svg", svg: whiteGlyph },
  });
  assert.equal(shortHexModel.sources[0].icon.backgroundColor, "#1db");
});

test("a brand background without a manifest glyph is not applied to the resolved identity mark", async () => {
  const noGlyphModel = await buildModelFor({ ...manifest, brand: { background_color: "#1DB954" }, icon: undefined });
  assert.notEqual(noGlyphModel.sources[0].icon.backgroundColor, "#1DB954", "the manifest backdrop requires its own glyph");
  const tile = renderModel(noGlyphModel).container.querySelector("section .pdpp-connector-icon");
  assert.ok(tile?.querySelector("svg"), "the resolved identity mark still renders");
  assert.notEqual(
    tile.style.backgroundColor,
    "rgb(29, 185, 84)",
    "the mark keeps its own background, not the manifest’s"
  );
});

test("the screen signs as DataConnect and shows the end date as plain text with Change", () => {
  // Lead review of the consent pictures: DataConnect mark instead of "Secured by
  // PDPP"; the access end date reads as second text, its controls behind "Change".
  const view = render(
    createElement(ConsentScreen, {
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      model,
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    })
  );
  assert.ok(view.getByText("DataConnect"));
  assert.ok(view.container.querySelector("header svg.rr-side__mark"), "the header signs with the shared monochrome mark");
  assert.equal(view.container.querySelector('img[src="/icon"]'), null, "blue is for the installed app icon only");
  assert.equal(view.container.querySelector('a[href="https://pdpp.dev"]'), null);
  assert.ok(view.getByText(approvalLabels.duration));
  assert.ok(view.getByRole("button", { name: "Until I remove it" }));
  assertPlainCopy(view.container);
});

for (const button of ["Allow", "Don’t allow"]) {
  test(`a successful ${button} follows its own returned redirect`, async () => {
    const originalWindow = globalThis.window;
    let destination = null;
    globalThis.window = new Proxy(originalWindow, {
      get(target, property) {
        if (property === "location") {
          return {
            replace: (url) => {
              destination = url;
            },
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    try {
      const view = render(
        createElement(ConsentScreen, {
          acceptAction: async () => ({ ok: true, redirectUrl: "https://app.example/return?code=allowed" }),
          model,
          rejectAction: async () => ({ ok: true, redirectUrl: "https://app.example/return?error=access_denied" }),
        })
      );
      fireEvent.click(view.getByRole("checkbox", { name: "Spotify" }));
      if (button === "Allow") fireEvent.click(view.getByRole("checkbox", { name: /This is what I want to share/ }));
      await act(async () => {
        fireEvent.click(view.getByRole("button", { name: button }));
      });
      assert.equal(
        destination,
        button === "Allow"
          ? "https://app.example/return?code=allowed"
          : "https://app.example/return?error=access_denied"
      );
    } finally {
      cleanup();
      globalThis.window = originalWindow;
    }
  });
}

test("a failed decision gives a plain next step and leaves both decisions usable", async () => {
  let accepted = 0;
  let rejected = 0;
  const failure = { ok: false, message: "Choose an end date in the future." };
  const view = render(
    createElement(ConsentScreen, {
      acceptAction: async () => {
        accepted++;
        return failure;
      },
      model,
      rejectAction: async () => {
        rejected++;
        return failure;
      },
    })
  );
  fireEvent.click(view.getByRole("checkbox", { name: "Spotify" }));
  await act(async () => {
    pressAllow(view);
  });
  assert.equal(view.getByRole("alert").textContent, failure.message);
  assert.equal(view.getByRole("button", { name: "Allow" }).disabled, false);
  assert.equal(view.getByRole("button", { name: "Don’t allow" }).disabled, false);
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Don’t allow" }));
  });
  assert.equal(view.getByRole("alert").textContent, failure.message);
  assert.deepEqual({ accepted, rejected }, { accepted: 1, rejected: 1 });
  assertPlainCopy(view.container);
});

test("no connected data sources says to connect one, then return to the app", () => {
  const empty = structuredClone(model);
  empty.sources = [];
  const view = render(
    createElement(ConsentScreen, {
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      model: empty,
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    })
  );
  assert.ok(view.getByText(/You have no data sources yet/));
  assert.equal(view.queryByRole("button", { name: "Allow" }), null);
  // The way on is to add a source, in a new tab so this page stays to come back to; refusing is the other choice.
  const add = view.getByRole("link", { name: "Add a data source" });
  assert.equal(add.getAttribute("href"), "/data-sources/add");
  assert.equal(add.getAttribute("target"), "_blank");
  assert.match(add.getAttribute("rel") ?? "", /noopener/);
  assert.equal(view.queryByRole("link", { name: "Go to Home" }), null);
  assert.ok(view.getByRole("button", { name: "Don’t allow" }));
  assert.ok(view.getByText("You have no data sources yet, so there is nothing to allow. Add one, then come back to this page."));
});

test("Allow is greyed with its reason in plain words directly above the buttons until a data source is ticked", async () => {
  let accepted = 0;
  const view = render(
    createElement(ConsentScreen, {
      model: buildConsentDemoModel("normal"),
      acceptAction: async () => {
        accepted++;
        return { ok: false, message: "unused" };
      },
      rejectAction: async () => ({ ok: false, message: "unused" }),
    })
  );
  const allow = () => view.getByRole("button", { name: "Allow" });
  assert.equal(allow().disabled, true, "nothing ticked: Allow cannot be pressed");
  const goToSources = view.getByRole("button", { name: "Tick at least one data source." });
  const reason = goToSources.closest("p");
  const spotify = view.getByRole("checkbox", { name: "Spotify" });
  let cameIntoView = 0;
  spotify.scrollIntoView = () => { cameIntoView += 1; };
  fireEvent.click(goToSources);
  assert.equal(cameIntoView, 1, "pressing the reason brings the list into view");
  assert.equal(spotify.ownerDocument.activeElement, spotify);
  assert.equal(spotify.checked, false, "it ticks nothing for the person");
  assert.ok(reason.nextElementSibling?.contains(allow()), "the reason sits directly above the buttons");
  await act(async () => fireEvent.click(allow()));
  assert.equal(accepted, 0, "a greyed Allow posts nothing");
  fireEvent.click(view.getByRole("checkbox", { name: "Spotify" }));
  assert.equal(allow().disabled, true, "one source ticked but not confirmed: Allow stays greyed");
  assert.equal(view.queryByText("Tick at least one data source."), null);
  const confirmReason = view.getByText("Tick the box above first.");
  assert.ok(confirmReason.nextElementSibling?.contains(allow()), "the confirmation reason sits directly above the buttons");
  await act(async () => fireEvent.click(allow()));
  assert.equal(accepted, 0, "Allow alone posts nothing, and posts no confirmation");
  fireEvent.click(view.getByRole("checkbox", { name: "This is what I want to share." }));
  assert.equal(allow().disabled, false, "ticked: Allow can be pressed");
  assert.equal(view.queryByText("Tick the box above first."), null);
});

test("the posted decision carries the confirmation only while the person’s own tick is set", async () => {
  const decisions = [];
  const view = render(
    createElement(ConsentScreen, {
      model: buildConsentDemoModel("normal"),
      acceptAction: async (decision) => {
        decisions.push(decision.confirmed);
        return { ok: false, message: "unused" };
      },
      rejectAction: async () => ({ ok: false, message: "unused" }),
    })
  );
  fireEvent.click(view.getByRole("checkbox", { name: "Spotify" }));
  const tick = view.getByRole("checkbox", { name: "This is what I want to share." });
  assert.equal(tick.checked, false, "the tick starts unticked");
  fireEvent.click(tick);
  fireEvent.click(tick);
  assert.equal(view.getByRole("button", { name: "Allow" }).disabled, true, "unticking greys Allow again");
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Allow" })));
  assert.deepEqual(decisions, [], "nothing is posted with the tick off");
  fireEvent.click(tick);
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Allow" })));
  assert.deepEqual(decisions, [true]);
});

test("Everything below posts the same decision as ticking each data source", async () => {
  async function decide(bulk) {
    let posted;
    const view = render(
      createElement(ConsentScreen, {
        model: buildConsentDemoModel("normal"),
        acceptAction: async (decision) => {
          posted = decision;
          return { ok: false, message: "Saved for comparison" };
        },
        rejectAction: async () => ({ ok: false, message: "unused" }),
      })
    );
    if (bulk) {
      fireEvent.click(view.getByRole("button", { name: "Select all" }));
    } else {
      for (const name of ["Spotify", "Gmail"]) {
        fireEvent.click(view.getByRole("checkbox", { name: name }));
      }
    }
    await act(async () => pressAllow(view));
    cleanup();
    return posted;
  }
  assert.deepEqual(await decide(true), await decide(false));
});

test("operator registration names the server as the verifier", () => {
  const registered = buildConsentDemoModel("normal");
  registered.client.trust = "verified";
  registered.client.domain = "app.example";
  registered.client.returnTo = "return.example";
  const view = render(
    createElement(ConsentScreen, {
      model: registered,
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    })
  );
  assert.equal(view.queryByText("Verified"), null);
  assert.ok(view.getByText(`${registered.client.name} · set up on this server`));
  assert.equal(view.queryByText(/return\.example · Verified by this server/), null);
  assert.doesNotMatch(view.container.textContent ?? "", /Approve only if you started this yourself a moment ago/);
});
test("a missing retention promise is omitted instead of attributed to the app", () => {
  const missing = buildConsentDemoModel("normal");
  missing.retention = `${missing.client.name} did not say how long it keeps the data it receives.`;
  const view = render(
    createElement(ConsentScreen, {
      model: missing,
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    })
  );
  assert.equal(view.queryByText(/It says it keeps what it reads/), null);
});

test("no data sources keeps denial and add-source actions without duration or a tick prompt", async () => {
  const empty = buildConsentDemoModel("empty");
  let denied = 0;
  const view = render(
    createElement(ConsentScreen, {
      model: empty,
      acceptAction: async () => assert.fail("cannot allow empty data"),
      rejectAction: async () => {
        denied++;
        return { ok: true, redirectUrl: "" };
      },
    })
  );
  assert.equal(view.queryByRole("button", { name: "Allow" }), null);
  assert.equal(view.queryByText("How long"), null);
  assert.equal(view.queryByText("Tick at least one data source."), null);
  assert.ok(view.getByRole("link", { name: "Add a data source" }).className.includes("pdpp-btn"));
  await act(async () => fireEvent.click(view.getByRole("button", { name: "Don’t allow" })));
  assert.equal(denied, 1);
  assert.ok(view.getByText("DataConnect"));
});
test("Limit fields or dates hides narrowing until pressed and preserves the decision for unchanged ticks", async () => {
  const sample = structuredClone(model);
  sample.sources = sample.sources.slice(0, 1);
  sample.sources[0].streams = sample.sources[0].streams.slice(0, 1);
  sample.sources[0].streams[0].selected = true;
  sample.sources[0].streams[0].fields = [
    { name: "id", required: true, label: "Record identifier" },
    { name: "title", required: false, label: "Title" },
  ];
  const decisions = [];
  const view = render(
    createElement(ConsentScreen, {
      model: sample,
      openKinds: true,
      acceptAction: async (value) => {
        decisions.push(value);
        return { ok: false, message: "Try again." };
      },
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    })
  );
  const controls = view.getAllByRole("button", { name: "Limit fields or dates" });
  assert.equal(view.queryByText("Choose fields to share"), null);
  await act(async () => pressAllow(view));
  await act(async () => fireEvent.click(controls[0]));
  assert.equal(view.queryByText("Choose fields to share"), null);
  assert.equal(view.queryByText("Each record’s id is always included."), null);
  assert.equal(view.getByRole("checkbox", {name:/Record identifier/}).disabled, true);
  await act(async () => pressAllow(view));
  assert.equal(JSON.stringify(decisions[0]), JSON.stringify(decisions[1]));
});

test("bulk search unticks only Alice and reports hidden Bob", async () => {
 const sample=structuredClone(buildConsentDemoModel("normal"));
 sample.sources=Array.from({length:9},(_,i)=>({...sample.sources[0],id:`account-${i}`,account:i===0?"Alice":i===1?"Bob":`Person ${i}`,streams:sample.sources[0].streams.map(s=>({...s,id:`account-${i}:${s.name}`}))}));
 let posted;
 const view=render(createElement(ConsentScreen,{model:sample,acceptAction:async d=>{posted=d;return {ok:false,message:"captured"}},rejectAction:async()=>({ok:true,redirectUrl:""})}));
 fireEvent.click(view.getByRole("checkbox",{name:"Alice"}));
 fireEvent.click(view.getByRole("checkbox",{name:"Bob"}));
 fireEvent.change(view.getByRole("searchbox"),{target:{value:"Alice"}});
 fireEvent.click(view.getByRole("button",{name:"Clear shown"}));
 assert.ok(view.getByText("1 ticked, not shown."));
 await act(async()=>pressAllow(view));
 assert.deepEqual(posted.sources.map(s=>s.sourceId),["account-1"]);
 fireEvent.click(view.getByRole("button",{name:"Show all"}));
 assert.equal(view.getByRole("searchbox").value,"");
 assert.equal(view.queryByText(/ticked, not shown/),null);
});

test("search announces its active account, restores focus and disables empty bulk", () => {
 const sample=structuredClone(buildConsentDemoModel("normal"));
 sample.sources=Array.from({length:9},(_,i)=>({...sample.sources[0],id:`account-${i}`,account:`Person ${i}`}));
 const view=render(createElement(ConsentScreen,{model:sample,acceptAction:async()=>({ok:false,message:"captured"}),rejectAction:async()=>({ok:true,redirectUrl:""})}));
 const search=view.getByRole("searchbox");search.focus();
 fireEvent.keyDown(search,{key:"ArrowDown"});
 assert.match(view.getByRole("status").textContent,/Spotify, Person 0.*Enter ticks it/);
 fireEvent.keyDown(search,{key:"Enter"});
 assert.match(view.getByRole("status").textContent,/Enter unticks it/);
 assert.equal(document.activeElement,search);
 fireEvent.change(search,{target:{value:"no-such-account"}});
 assert.equal(view.getByRole("button",{name:"Select shown"}).disabled,true);
 const clear=view.getByRole("button",{name:"Clear search"});clear.focus();fireEvent.click(clear);
 assert.equal(document.activeElement,search);
 assert.equal(search.value,"");
});

test("grouped accounts retain separate choices and account accessible names", async () => {
 const sample = structuredClone(buildConsentDemoModel("normal"));
 const first = sample.sources[0];
 sample.sources = [first, {...first,id:"second",account:"Second account",connectionId:"connection-second",streams:first.streams.map(s=>({...s,id:`second:${s.name}`}))}];
 let posted;
 const view = render(createElement(ConsentScreen,{model:sample,acceptAction: async d=>{posted=d;return {ok:false,message:"captured"}},rejectAction:async()=>({ok:true,redirectUrl:""})}));
 assert.ok(view.getAllByText("2 data sources").length);
 assert.ok(view.getByRole("checkbox", { name: "Second account" }));
 assert.ok(view.getByRole("checkbox", { name: first.account?.split(" - ").at(-1) }));
 fireEvent.click(view.getByRole("button",{name:"Select all"}));
 await act(async()=>pressAllow(view));
 assert.deepEqual(posted.sources.map(s=>s.sourceId),[first.id,"second"]);
 assert.equal(posted.reviewDigest,sample.reviewDigest);
});
test("the app’s own purpose is quoted word for word, as the server-drawn page quotes it", () => {
  // reference-implementation/test/hosted-mcp-picker-render.test.ts asserts this same sentence for the same words.
  const view = pickerRegressionView({ ...buildConsentDemoModel("one"), purpose: { code: "assist.search", declared: true, description: "Rank my client streams, then tokens!" } });
  assert.ok(view.getByText("ChatGPT says: “Rank my client streams, then tokens!”"));
});

test("only a declared purpose is attributed to the app", () => {
 const sample=structuredClone(buildConsentDemoModel("normal"));
 const props={acceptAction:async()=>({ok:true,redirectUrl:""}),rejectAction:async()=>({ok:true,redirectUrl:""})};
 const view=render(createElement(ConsentScreen,{...props,model:sample}));
 assert.equal(view.queryByText(/It says it will:/),null);
 view.rerender(createElement(ConsentScreen,{...props,model:{...sample,purpose:{...sample.purpose,declared:true,description:"Help me plan meals."}}}));
 assert.ok(view.getByText("ChatGPT says: “Help me plan meals.”"));
});

test("unlabelled accounts keep IDs inside their disclosure, without a redundant browse count", () => {
 const sample=structuredClone(buildConsentDemoModel("normal"));
 sample.sources=Array.from({length:9},(_,i)=>({...sample.sources[0],id:`row-${i}`,connectorId:`service-${i}`,name:`Service ${i}`,account:"",connectionId:`cin-private-${i}`}));
 const view=render(createElement(ConsentScreen,{model:sample,acceptAction:async()=>({ok:true,redirectUrl:""}),rejectAction:async()=>({ok:true,redirectUrl:""})}));
 assert.equal(view.queryAllByText("9 data sources").length, 0, "no count above the rows; the foot counts what is ticked");
 assert.ok(!view.queryByText("cin-private-0"));
 assert.equal(view.queryByText("Account id cin-private-0"), null);
});
 test("bulk tick with search selects only shown accounts", async () => {
  const sample = structuredClone(buildConsentDemoModel("normal"));
  sample.sources = Array.from({length: 9}, (_, i) => ({...sample.sources[0], id: `account-${i}`, account: `person-${i}`, streams: sample.sources[0].streams.map(s => ({...s, id: `account-${i}:${s.name}`}))}));
  let posted;
  const view = render(createElement(ConsentScreen, {model: sample, acceptAction: async d => {posted=d; return {ok:false,message:"captured"}}, rejectAction: async () => ({ok:true,redirectUrl:""})}));
  fireEvent.change(view.getByRole("searchbox"), {target:{value:"person-0"}});
  const bulk = view.getByRole("button", {name:"Select shown"});
  fireEvent.click(bulk);
  await act(async () => pressAllow(view));
  assert.deepEqual(posted.sources.map(s=>s.sourceId), ["account-0"]);
 });


test("search distinguishes accounts with the same label in its live message", () => {
  const sample = structuredClone(buildConsentDemoModel("normal"));
  sample.sources = Array.from({ length: 9 }, (_, index) => ({
    ...sample.sources[0], id: `account-${index}`, connectionId: index < 2 ? `connection-${index}-abcd1234` : `connection-${index}`,
    account: index < 2 ? "Personal" : `Person ${index}`,
  }));
  const view = render(createElement(ConsentScreen, {
    model: sample, acceptAction: async () => ({ ok: true, redirectUrl: "" }),
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  }));
  assert.ok(view.getByText("Person 2"));
  assert.equal(view.queryByText(`Person 2 · ${sample.sources[2].connectionId.slice(-8)}`), null);
  const search = view.getByRole("searchbox");
  for (let index = 0; index < 2; index++) {
    const label = `Personal · Account ${index + 1}`;
    assert.ok(view.getByRole("checkbox", { name: label }));
    fireEvent.keyDown(search, { key: "ArrowDown" });
    assert.ok(view.getByRole("status").textContent.includes(`Spotify, ${label}.`));
  }
});


test("typing a numbered account label finds the same account as the server", () => {
  const sample = structuredClone(buildConsentDemoModel("normal"));
  const first = sample.sources[0];
  const accounts = Array.from({ length: 9 }, (_, index) => ({
    id: `account-${index}`,
    service: first.connectorId || first.name,
    serviceName: first.name,
    addedAt: `2026-03-${String(index + 3).padStart(2, "0")}T12:00:00Z`,
  }));
  const projected = connectionAccountLabels(accounts);
  assert.equal(projected.get("account-0"), "Account 1");
  sample.sources = accounts.map((account, index) => ({
    ...first,
    id: account.id,
    connectionId: account.id,
    account: undefined,
    accountLabel: projected.get(account.id),
    streams: first.streams.map(stream => ({ ...stream, id: `${account.id}:${stream.name}` })),
  }));
  const view = render(createElement(ConsentScreen, {
    model: sample, acceptAction: async () => ({ ok: true, redirectUrl: "" }),
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  }));
  const search = view.getByRole("searchbox");
  for (const typed of ["Account 1", "account 1", "account  1"]) {
    fireEvent.change(search, { target: { value: typed } });
    assert.equal(view.queryAllByRole("checkbox", { name: /^Account 1$/u }).length > 0, true, `typing "${typed}" finds the first account`);
    assert.equal(view.queryAllByRole("checkbox", { name: /^Account 2$/u }).length, 0, `typing "${typed}" hides the second account`);
  }
});

test("colliding account labels stay attached through filtering, reordering and selection", () => {
  const sample = structuredClone(buildConsentDemoModel("normal"));
  const first = sample.sources[0];
  sample.sources = Array.from({ length: 9 }, (_, index) => ({
    ...first,
    id: `account-${index}`,
    connectionId: index < 2 ? `connection-${index === 0 ? "A" : "B"}-abcd1234` : `connection-${index}`,
    account: index < 2 ? "Personal" : `Person ${index}`,
    streams: first.streams.map(stream => ({ ...stream, id: `account-${index}:${stream.name}`, label: `Searchable ${index === 0 ? "Alpha" : index === 1 ? "Bravo" : index}` })),
  }));
  const props = {
    acceptAction: async () => ({ ok: true, redirectUrl: "" }),
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  };
  const view = render(createElement(ConsentScreen, { ...props, model: sample }));
  const search = view.getByRole("searchbox");
  search.focus();
  fireEvent.keyDown(search, { key: "ArrowDown" });
  fireEvent.keyDown(search, { key: "ArrowDown" });
  const label = "Personal · Account 2";
  const status = view.getByRole("status").textContent;
  assert.ok(status.includes(`Spotify, ${label}.`));
  assert.ok(view.getByRole("checkbox", { name: label }));
  fireEvent.change(search, { target: { value: "Bravo" } });
  fireEvent.keyDown(search, { key: "ArrowDown" });
  assert.ok(view.getByRole("checkbox", { name: label }));
  assert.equal(view.getByRole("status").textContent, status);
  const reversed = { ...sample, sources: [...sample.sources].reverse() };
  view.rerender(createElement(ConsentScreen, { ...props, model: reversed }));
  fireEvent.change(search, { target: { value: "Bravo " } });
  fireEvent.keyDown(search, { key: "ArrowDown" });
  assert.ok(view.getByRole("checkbox", { name: label }));
  assert.equal(view.getByRole("status").textContent, status);
  fireEvent.keyDown(search, { key: "Enter" });
  fireEvent.change(search, { target: { value: "Alpha" } });
  fireEvent.click(view.getByRole("button", { name: "Show all" }));
  assert.ok(view.getByRole("checkbox", { name: label }).checked);
   assert.deepEqual(sample.sources.map(source => source.id), Array.from({ length: 9 }, (_, index) => `account-${index}`));
  assert.deepEqual(reversed.sources.map(source => source.id), [...sample.sources].reverse().map(source => source.id));
});


test("an unverified requesting app cannot borrow a brand mark by naming itself ChatGPT", () => {
  const sample = structuredClone(model);
  sample.client = { ...sample.client, name: "ChatGPT", trust: "unverified", logo: null };
  const view = render(createElement(ConsentScreen, {
    model: sample,
    acceptAction: async () => ({ ok: true, redirectUrl: "" }),
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  }));
  const mark = view.container.querySelector(".rr-g-page__mark");
  assert.ok(mark, "the requesting app has an identity mark");
  assert.ok(mark.querySelector(".pdpp-monogram"), "the app gets a monogram");
  assert.equal(mark.querySelector("svg, img"), null, "the app gets no brand asset");
});


test("the requesting app keeps the logo already approved by the server trust path", () => {
  const sample = structuredClone(model);
  sample.client = { ...sample.client, trust: "domain", logo: "/oauth/consent-client-logos/approved" };
  const view = render(createElement(ConsentScreen, {
    model: sample,
    acceptAction: async () => ({ ok: true, redirectUrl: "" }),
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  }));
  const mark = view.container.querySelector(".rr-g-page__mark");
  assert.equal(mark.querySelector("img")?.getAttribute("src"), sample.client.logo);
  assert.equal(mark.querySelector(".pdpp-monogram"), null);
});


test("an unknown client trust value stays unverified", () => {
  const unknown = buildConsentDemoModel("normal");
  unknown.client.trust = "unexpected-trust";
  const view = render(createElement(ConsentScreen, {
    model: unknown,
    acceptAction: async () => ({ ok: true, redirectUrl: "" }),
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  }));
  assert.ok(view.getByText(unverifiedAppWarning));
  assert.doesNotMatch(view.container.textContent ?? "", /not verified/i);
  assert.match(view.container.textContent ?? "", /Approve only if you started this yourself a moment ago/);
  assert.doesNotMatch(view.container.textContent ?? "", /Verified by this server|Verified domain/);
});

function pickerRegressionModel() {
 const m=buildConsentDemoModel("one");
 m.retention="This app did not say how long it keeps your data.";
 m.sources[0].streams[0].fields.push({name:"id",label:"Optional id",required:false});
 m.sources[0].streams.push({...m.sources[0].streams[0],name:"archive_metadata",id:"hidden",selected:false,inventoryOnly:true,label:"Archive metadata"});
 return m;
}
function pickerRegressionView(m=pickerRegressionModel(), acceptAction=async()=>({ok:true,redirectUrl:""})) {
 return render(createElement(ConsentScreen,{model:m,openKinds:true,acceptAction,rejectAction:async()=>({ok:false,message:"This request has expired."})}));
}
test("B2 a folded technical kind stays out of source ticks, Select all and Enter, and goes in only when ticked itself",async()=>{
 let sent;const v=pickerRegressionView(undefined,async d=>{sent=d;return {ok:false,message:"captured"}});
 assert.equal(v.getByRole("button",{name:"Allow"}).disabled,true);
 assert.equal(v.getAllByRole("checkbox",{name:/Your saved tracks/}).length,1);
 const fold=v.getByText("1 technical list",{selector:"summary"}).closest("details");
 assert.equal(fold.open,false);
 const tech=within(fold).getByRole("checkbox",{name:/Archive metadata/});
 fireEvent.click(v.getByRole("checkbox",{name:"Spotify"}));
 assert.equal(tech.checked,false);
 fireEvent.click(v.getByRole("button",{name:"Select all"}));
 assert.equal(tech.checked,false);
 assert.equal(v.getByRole("checkbox",{name:"Spotify"}).checked,true);
 await act(async()=>pressAllow(v));
 assert.ok(sent.sources[0].streamNames.length>0);assert.ok(!sent.sources[0].streamNames.includes("archive_metadata"));
 fireEvent.click(tech);
 await act(async()=>pressAllow(v));
 assert.ok(sent.sources[0].streamNames.includes("archive_metadata"));
});
test("Enter on a found source ticks its ordinary lists only, and the search still finds and clears them",async()=>{
 const sample=structuredClone(buildConsentDemoModel("normal"));
 sample.sources=Array.from({length:9},(_,i)=>({...sample.sources[0],id:`account-${i}`,account:`Person ${i}`,streams:[...sample.sources[0].streams.map(s=>({...s,id:`account-${i}:${s.name}`,selected:false})),{...sample.sources[0].streams[0],name:"archive_metadata",label:"Archive metadata",id:`account-${i}:archive_metadata`,selected:false,inventoryOnly:true}]}));
 let posted;
 const view=render(createElement(ConsentScreen,{model:sample,acceptAction:async d=>{posted=d;return {ok:false,message:"captured"}},rejectAction:async()=>({ok:true,redirectUrl:""})}));
 const box=view.getByRole("searchbox");
 fireEvent.change(box,{target:{value:"Person 3"}});
 fireEvent.keyDown(box,{key:"ArrowDown"});fireEvent.keyDown(box,{key:"Enter"});
 assert.equal(view.getByRole("checkbox",{name:"Person 3"}).checked,true);
 await act(async()=>pressAllow(view));
 assert.deepEqual(posted.sources.map(s=>s.sourceId),["account-3"]);
 assert.ok(!posted.sources[0].streamNames.includes("archive_metadata"));
 fireEvent.keyDown(box,{key:"Enter"});
 assert.equal(view.getByRole("checkbox",{name:"Person 3"}).checked,false);
});
test("Clear and unticking a source also take back a technical kind chosen on purpose; ticking adds ordinary kinds only",()=>{
 const m=pickerRegressionModel();m.sources[0].streams.find(x=>x.name==="archive_metadata").selected=true;
 const v=pickerRegressionView(m);
 const tech=within(v.getByText("1 technical list",{selector:"summary"}).closest("details")).getByRole("checkbox",{name:/Archive metadata/});
 assert.equal(tech.checked,true);
 fireEvent.click(v.getByRole("button",{name:"Clear"}));
 assert.equal(tech.checked,false,"Clear leaves nothing ticked, folded or not");
 assert.equal(v.getByRole("checkbox",{name:"Spotify"}).checked,false);
 fireEvent.click(v.getByRole("button",{name:"Select all"}));
 assert.equal(tech.checked,false,"Select all never adds a technical kind");
 fireEvent.click(tech);
 fireEvent.click(v.getByRole("checkbox",{name:"Spotify"}));
 assert.equal(tech.checked,false,"unticking the source takes back the technical kind chosen on its own");
});
test("the picker still offers only what it offered before declarations: it leaves out bookkeeping and the named record lists, and review shows every kind",()=>{
 const base=buildConsentDemoModel("one");
 const stream=base.sources[0].streams[0];
 const sourceWith=(connectorId,names)=>({...base.sources[0],id:`s-${connectorId}`,connectorId,streams:names.map(name=>({...stream,name,id:`s-${connectorId}:${name}`,label:name.replaceAll("_"," "),selected:false,inventoryOnly:undefined}))});
 const model={...base,sources:[sourceWith("claude-code",["messages","usage","attachments","cache_inventory"]),sourceWith("codex",["sessions","history"]),sourceWith("other-source",["usage","history","coverage_diagnostics"])]};
 const picker=render(createElement(ConsentScreen,{model,openKinds:true,acceptAction:async()=>({ok:true,redirectUrl:""}),rejectAction:async()=>({ok:true,redirectUrl:""})}));
 // "usage" and "history" stay on the source that is not named; every other bookkeeping or named list is gone.
 for(const [kind,left] of [["usage",1],["history",1],["attachments",0],["cache inventory",0],["coverage diagnostics",0]]) assert.equal(picker.queryAllByText(kind).length,left,`${kind} in the picker`);
 picker.unmount();
 const review=render(createElement(ConsentScreen,{model,review:{facts:{approvalId:"fixture",requestUri:"fixture",accessMode:"continuous",expiresAt:null,limits:{}},approveAction:async()=>{},denyAction:async()=>{}}}));
 const text=review.container.textContent??"";
 for(const kind of ["usage","attachments","cache inventory","history","coverage diagnostics"]) assert.ok(text.includes(kind),`${kind} in review`);
});
test("B3 missing retention statement stays visible",()=>{
 const v=pickerRegressionView();assert.ok(v.getByText("This app did not say how long it keeps your data."));
});
test("B4 owner-safe server rejection stays visible",async()=>{
 const v=pickerRegressionView();await act(async()=>fireEvent.click(v.getByRole("button",{name:"Don’t allow"})));
 assert.equal(v.getByRole("alert").textContent,"This request has expired.");
});
test("a failed approval is said in the page, above the bar, never inside it",async()=>{
 const v=pickerRegressionView();await act(async()=>fireEvent.click(v.getByRole("button",{name:"Don’t allow"})));
 const alert=v.getByRole("alert");
 const bar=v.container.querySelector(".rr-g-page__submit");
 assert.ok(bar&&!bar.contains(alert),"the error is outside the pinned bar");
 assert.ok(alert.compareDocumentPosition(bar)&Node.DOCUMENT_POSITION_FOLLOWING,"the error comes before the bar");
 assert.ok(alert.closest(".rr-g-page__scroll"),"the error is in the page’s own content");
});
test("the bar is pinned only while it takes at most a third of the window, and the same summary stays in it",()=>{
 const v=pickerRegressionView();fireEvent.click(v.getByRole("checkbox",{name:"Spotify"}));
 const bar=()=>v.container.querySelector(".rr-g-page__submit");
 assert.equal(bar().dataset.bar,"pinned");assert.equal(bar().hasAttribute("data-sticky"),true);
 const summary=bar().querySelector("p").textContent;
 const was=window.innerHeight;
 // A window so short that the bar would be more than a third of it.
 const box=bar().getBoundingClientRect.bind(bar());
 bar().getBoundingClientRect=()=>({...box(),height:was/3+1});
 act(()=>{window.dispatchEvent(new window.Event("resize"))});
 assert.equal(bar().dataset.bar,"flow");assert.equal(bar().hasAttribute("data-sticky"),false);
 // Same bar: the same summary and both buttons, now in the page's flow.
 assert.equal(bar().querySelector("p").textContent,summary);
 assert.ok(bar().contains(v.getByRole("button",{name:"Allow"}))&&bar().contains(v.getByRole("button",{name:"Don’t allow"})));
 bar().getBoundingClientRect=()=>({...box(),height:was/3});
 act(()=>{window.dispatchEvent(new window.Event("resize"))});
 assert.equal(bar().dataset.bar,"pinned");
});
test("no word on the picker says the grant is one use, single use or one time",()=>{
 const v=pickerRegressionView();fireEvent.click(v.getByRole("checkbox",{name:"Spotify"}));
 fireEvent.click(v.getByRole("button",{name:"24 hours"}));
 const text=[...v.container.querySelectorAll("*")].filter(e=>!e.closest("details:not([open]), script, style")).map(e=>[...e.childNodes].filter(n=>n.nodeType===3).map(n=>n.textContent).join(" ")).join(" ");
 assert.match("For one use only. Single use. One-time.",/one use.*single use.*one-time/i);
 assert.doesNotMatch(text,/one[- ]use|single[- ]use|one[- ]time/i);
});
test("B5 required fields are locked and optional identifiers are selectable",()=>{
 const v=pickerRegressionView();fireEvent.click(v.getByRole("checkbox",{name:/Your saved tracks/}));
 fireEvent.click(v.getByRole("button",{name:/Limit fields or dates|Limit fields or dates/}));
 assert.equal(v.getByRole("checkbox",{name:/Record identifier/}).disabled,true);
 assert.equal(v.getByRole("checkbox",{name:/Optional id/}).disabled,false);
 assert.equal(v.queryByText("Each record’s id is always included."),null);
});
test("B6 reversed dates show a local error and prevent approval",()=>{
 const v=pickerRegressionView();fireEvent.click(v.getByRole("checkbox",{name:/Your saved tracks/}));
 fireEvent.click(v.getByRole("button",{name:/Limit fields or dates|Limit fields or dates/}));
 fireEvent.change(v.getByLabelText("Last updated since"),{target:{value:"2026-11-20"}});
 fireEvent.change(v.getByLabelText("Last updated until"),{target:{value:"2026-11-19"}});
 assert.ok(v.getByText("To must be on or after From."));
 assert.equal(v.getByLabelText("Last updated until").min,"2026-11-20");
 assert.equal(v.getByRole("button",{name:"Allow"}).disabled,true);
});

test("separate expand button has aria wiring and never ticks the account",()=>{
 const v=pickerRegressionView(buildConsentDemoModel("one"));
 const tick=v.getByRole("checkbox",{name:"Spotify"});
 const expand=v.getByRole("button",{name:/Hide types of data for/});
 const panel=document.getElementById(expand.getAttribute("aria-controls"));
 fireEvent.click(expand);assert.equal(tick.checked,false);assert.equal(panel.hidden,true);
 fireEvent.click(tick);assert.equal(expand.getAttribute("aria-expanded"),"false");
 fireEvent.click(expand);assert.equal(tick.checked,true);assert.equal(panel.hidden,false);
});
test("all parent selection actions preserve visible limits and explicit resets remove them",()=>{
 const v=pickerRegressionView(buildConsentDemoModel("one"));
 const account=v.getByRole("checkbox",{name:"Spotify"});
 fireEvent.click(account);
 fireEvent.click(v.getAllByRole("button",{name:"Limit fields or dates"})[0]);
 fireEvent.click(v.getByRole("checkbox",{name:"Name"}));
 fireEvent.change(v.getByLabelText("Last updated since"),{target:{value:"2026-11-19"}});
 assert.ok(v.getAllByText("2 of 3 fields · from Nov 19, 2026").length);
 assert.ok(v.getByText("2 of 2 types of data · some limited"));
 for (const action of [()=>fireEvent.click(account),()=>fireEvent.click(account),()=>fireEvent.click(v.getByRole("button",{name:"Clear"})),()=>fireEvent.click(v.getAllByRole("button",{name:"Select all"})[0])]) {
  action();assert.ok(v.getAllByText("2 of 3 fields · from Nov 19, 2026").length);
 }
 assert.ok(v.getByRole("button",{name:"Change limits"}));
 const removals=v.getAllByRole("button",{name:"Remove limits"});assert.equal(removals.length,1);
 fireEvent.click(removals[0]);assert.equal(v.queryByText("2 of 3 fields · from Nov 19, 2026"),null);
 assert.equal(v.getByLabelText("Last updated since").value,"");assert.equal(v.getByRole("checkbox",{name:"Name"}).checked,true);
 fireEvent.click(v.getByRole("checkbox",{name:"Name"}));
 fireEvent.click(v.getByRole("button",{name:"Remove all limits"}));
 assert.equal(v.queryByText(/some limited/),null);
});
test("every duration posts the displayed terms and custom dates enforce server bounds",async()=>{
 for(const [label,mode,expiry] of [["24 hours","single_use","never"],["90 days","continuous","90d"],["1 year","continuous","1y"],["Until I remove it","continuous","never"],["Pick a date","continuous","custom"]]) {
  let sent;const v=pickerRegressionView(buildConsentDemoModel("one"),async d=>{sent=d;return {ok:false,message:"Captured."}});
  await act(async () => {});
  fireEvent.click(v.getByRole("button",{name:"Select all"}));
  fireEvent.click(v.getByRole("button",{name:label}));
  let date;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if(expiry==="custom") {
   // The page knows the person's zone, so the day ends there and the field does not say UTC.
   const input=v.getByLabelText("End date");
   assert.ok(v.getByText("End date"));
   const bounds=approvalEndDayBounds(Date.now(),zone,5*365);
   assert.deepEqual([input.min,input.max],[bounds.min,bounds.max],"the field’s bounds are the server’s for the person’s zone");
   assert.equal(input.min,zoneDayOfMs(Date.now(),zone),"today is the first day");
   const yesterday=new Date(Date.parse(bounds.min+"T00:00:00Z")-86_400_000).toISOString().slice(0,10);
   // Each edit needs a fresh tick, so tick after it: a refused day is greyed for the day, not for the missing tick.
   for(const refused of ["2000-01-01",yesterday]){fireEvent.change(input,{target:{value:refused}});confirmShare(v);assert.equal(v.getByRole("button",{name:"Allow"}).disabled,true,refused);}
   date=bounds.min;fireEvent.change(input,{target:{value:date}});confirmShare(v);
   assert.equal(v.getByRole("button",{name:"Allow"}).disabled,false,"today is accepted");
  }
  if (mode === "single_use") {
   assert.ok(v.getByText(/^If you allow now, access ends [A-Z][a-z]{2}\s\d/u), "the preview names a prospective deadline");
   assert.equal(v.queryByText(/has to ask again|can read for up to|renew/iu),null);
  }
  else if (expiry === "never") assert.ok(v.getByText("Until you remove it."));
  else if (expiry === "custom") { assert.ok(v.getByText("Access ends at the end of that day.")); assert.ok(v.getByRole("button",{name:"Pick a date"}), "the chip stays Pick a date"); }
  else assert.ok(v.getByText(/^If you allow now, access ends [A-Z][a-z]{2}\s\d/u));
  await act(async()=>pressAllow(v));
  assert.equal(sent.accessMode,mode);assert.equal(sent.grantExpiry,expiry==="custom"?date:expiry);
  assert.equal(sent.grantExpiryZone,expiry==="custom"?zone:undefined,"the zone goes with a picked day, and only with one");cleanup();
 }
});

test("N1 verified domain never describes a different return host",()=>{
 const m=buildConsentDemoModel("one");m.client.domain="verified.example";m.client.returnTo="return.example";
 const v=pickerRegressionView(m);
 assert.ok(v.getByText(`${m.client.name} · verified at verified.example`));
 assert.ok(v.getByText("After you approve, you go back to return.example."));
 assert.equal(v.queryByText(/return.example · Verified domain/),null);
});
test("N2 a purpose shows only when the requester declared it",()=>{
 const m=buildConsentDemoModel("one");m.purpose={code:"personal-assistant",declared:true,description:"Read your data to answer your questions."};
 const v=pickerRegressionView(m);assert.ok(v.getByText("ChatGPT says: “Read your data to answer your questions.”"));
 cleanup();
 m.purpose={code:"personal-assistant",description:"Read your data to answer your questions."};
 assert.equal(pickerRegressionView(m).queryByText(/says: “|says it wants your data/),null);
});
test("N3 server-built held-data disclosure is complete on the console",()=>{
 assert.ok(model.afterGrant);
 const v=pickerRegressionView(model);
 assert.ok(v.getByText(approvalCopies(model.client.name)));
 assert.ok(v.getByText(model.retention));
 for(const sentence of model.afterGrant.summary.slice(1)) assert.ok(v.getByText(sentence));
 const button=v.getByRole("button",{name:"What happens to data it has read"});
 assert.equal(button.getAttribute("aria-expanded"),"false");fireEvent.click(button);
 for(const sentence of model.afterGrant.details) assert.ok(v.getByText(sentence));
});
test("N7 app, account, data and field text have bidirectional isolation",()=>{
 const m=buildConsentDemoModel("one");const v=pickerRegressionView(m);
 for(const text of [m.client.name,m.sources[0].streams[0].label]) assert.ok([...v.container.querySelectorAll("bdi")].some(e=>e.textContent===text),text);
});


test("record identifiers are stated once, before and after the person opens the field choices", () => {
  const v = pickerRegressionView(buildConsentDemoModel("one"));
  assert.ok(v.getByText(recordIdentifierDisclosure));
  fireEvent.click(v.getByRole("checkbox", { name: "Spotify" }));
  fireEvent.click(v.getAllByRole("button", { name: "Limit fields or dates" })[0]);
  assert.ok(v.getByText(recordIdentifierDisclosure));
});

test("an unnamed app shows its missing-name notice beside its client ID", () => {
  const m = buildConsentDemoModel("one");
  m.client = { ...m.client, id: "unnamed-client", name: "unnamed-client", nameNotice: "This app did not provide a name." };
  const v = pickerRegressionView(m);
  // The client ID is not a name the app gave, so the headline says "An app" and does not repeat it.
  assert.ok(v.getByRole("heading", { name: "An app wants to read Spotify" }));
  assert.equal(v.queryByRole("heading", { name: /unnamed-client/ }), null);
  assert.equal(v.getByText(/^An app that gave no name/).closest("details"), null);
});

test("a named app has no missing-name notice", () => {
  const m = buildConsentDemoModel("one");
  m.client = { ...m.client, nameNotice: null };
  const v = pickerRegressionView(m);
  assert.equal(v.queryByText(/did not provide a name/), null);
});

test("server approval uses the picker’s deterministic monogram tint", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { Monogram } = await import("../../../../../reference-implementation/vendor/brand-react/src/data-row.tsx");
  const ui = await import("../../../../../reference-implementation/server/hosted-ui.ts");
  const { renderPendingGrantConsentHtml } = await import("../../../../../reference-implementation/server/routes/as-consent-ui-helpers.ts");
  for (const name of ["ChatGPT", "Budget app", "حساب"] ) {
    const pending = {
      request: { client: { client_id: "app", client_display: { name } }, selection: { streams: [{ name: "tracks" }] } },
      consentDisplay: { sourceName: "Spotify", streamLabels: { tracks: "Tracks" } },
    };
    const html = renderPendingGrantConsentHtml(pending, "request", null, "csrf", "DataConnect", ui, ["Spotify · person@example.com"]);
    const root = document.createElement("div");
    root.innerHTML = html;
    const picker = document.createElement("div");
    picker.innerHTML = renderToStaticMarkup(createElement(Monogram, { name, tinted: true }));
    assert.equal(root.querySelector(".hosted-ui-client-monogram").style.getPropertyValue("--pdpp-monogram-hue"), picker.firstChild.style.getPropertyValue("--pdpp-monogram-hue"));

  }
});

test("server approval shows the complete known account name", async () => {
  const ui = await import("../../../../../reference-implementation/server/hosted-ui.ts");
  const { renderPendingGrantConsentHtml } = await import("../../../../../reference-implementation/server/routes/as-consent-ui-helpers.ts");
  const pending = { request: { client: { client_id: "app" }, selection: { streams: [{ name: "tracks" }] } }, consentDisplay: { sourceName: "Spotify", streamLabels: { tracks: "Tracks" } } };
  const root = document.createElement("div");
  root.innerHTML = renderPendingGrantConsentHtml(pending, "request", null, "csrf", "DataConnect", ui, ["Spotify · person@example.com"]);
  assert.equal(root.querySelector("[data-approval-reviewed-source-name]")?.textContent, "Spotify · person@example.com");
});

function fieldSearchModel(selected) {
  const sample = structuredClone(model);
  const template = sample.sources[0];
  sample.sources = Array.from({ length: 9 }, (_, index) => ({
    ...template,
    id: `search-account-${index}`,
    name: `Shop ${index}`,
    account: `person-${index}`,
    streams: [{
      ...template.streams[0],
      id: `search-account-${index}:purchases`,
      name: "purchases",
      label: "Purchases",
      selected: index === 0 && selected,
      fieldsTotal: 2,
      fields: index === 0 ? [
        { name: "charged_minor_units", label: "Grand total", required: false },
        { name: "receipt_id", required: false },
      ] : [{ name: "count", label: "Item count", required: false }],
    }],
  }));
  return sample;
}

for (const selected of [false, true]) {
  for (const previouslyOpen of [false, true]) {
    test(`field-only search reveals its type and field without changing ticks (${selected ? "selected" : "unticked"}, ${previouslyOpen ? "open" : "closed"})`, async () => {
      const decisions = [];
      const view = render(createElement(ConsentScreen, {
        model: fieldSearchModel(selected),
        acceptAction: async (decision) => { decisions.push(decision); return { ok: false, message: "Try again." }; },
        rejectAction: async () => ({ ok: true, redirectUrl: "" }),
      }));
      const panel = document.getElementById("types-search-account-0");
      const disclosure = view.container.querySelector('[aria-controls="types-search-account-0"]');
      if (panel.hidden === previouslyOpen) fireEvent.click(disclosure);
      if (selected && previouslyOpen) {
        fireEvent.click(within(panel).getByRole("button", { name: "Limit fields or dates" }));
        fireEvent.click(within(panel).getByRole("checkbox", { name: "Grand total" }));
      }
      const ticks = () => Array.from(view.container.querySelectorAll('input[type="checkbox"]'))
        .filter(input => input.id || input.getAttribute("aria-label"))
        .map(input => [input.id || input.getAttribute("aria-label"), input.checked]);
      const before = ticks();
      if (selected) await act(async () => pressAllow(view));
      fireEvent.change(view.getByRole("searchbox"), { target: { value: "total" } });
      assert.ok(view.getByText("1 of 9 data sources match"));
      assert.equal(panel.hidden, false);
      assert.equal(disclosure.getAttribute("aria-expanded"), "true");
      assert.ok(within(panel).getByRole("checkbox", { name: "Purchases" }));
      const field = within(panel).getByRole("checkbox", { name: "Grand total" });
      assert.equal(field.checked, !(selected && previouslyOpen));
      assert.equal(within(panel).getByText("Grand total").closest("mark")?.textContent, "Grand total");
      assert.deepEqual(ticks(), before);
      if (selected) await act(async () => pressAllow(view));
      fireEvent.click(view.getByRole("button", { name: "Clear search" }));
      assert.equal(panel.hidden, !previouslyOpen);
      assert.equal(disclosure.getAttribute("aria-expanded"), String(previouslyOpen));
      assert.equal(within(panel).queryByRole("checkbox", { name: "Grand total" }) !== null, selected && previouslyOpen);
      assert.deepEqual(ticks(), before);
      if (selected) {
        await act(async () => pressAllow(view));
        assert.deepEqual(decisions[1], decisions[0]);
        assert.deepEqual(decisions[2], decisions[0]);
      }
    });
  }
}

test("field search uses the shown label and its humanized fallback rather than a raw field key", () => {
  const view = render(createElement(ConsentScreen, { model: fieldSearchModel(false), acceptAction: async () => ({ ok: true, redirectUrl: "" }), rejectAction: async () => ({ ok: true, redirectUrl: "" }) }));
  const search = view.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "charged_minor_units" } });
  assert.ok(view.getByText(/No data sources match/));
  fireEvent.change(search, { target: { value: "receipt identifier" } });
  assert.ok(view.getByText("1 of 9 data sources match"));
  assert.ok(view.getByRole("checkbox", { name: "Receipt Identifier" }));
});

test("picker shows the facts it states before Allow even when the selected data source is closed", async () => {
  const fixture = structuredClone(model);
  const source = fixture.sources[0];
  assert.ok(source && source.streams[0]);
  source.streams[0].selected = true;
  fixture.afterGrant = null;
  fixture.retention = "";
  const view = render(createElement(ConsentScreen, {
    acceptAction: async () => ({ ok: true, redirectUrl: "" }),
    model: fixture,
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  }));
  await act(async () => {});
  fireEvent.click(view.getByRole("button", { name: /^Hide types of data/ }));
  fireEvent.click(view.getByRole("button", { name: "24 hours" }));
  const allow = view.getByRole("button", { name: "Allow" });
  const walker = document.createTreeWalker(view.container, window.NodeFilter.SHOW_TEXT);
  let visible = "";
  for (let node = walker.nextNode(); node && (node.compareDocumentPosition(allow) & Node.DOCUMENT_POSITION_FOLLOWING); node = walker.nextNode()) {
    if (!node.parentElement.closest("[hidden], details:not([open]), script, style")) visible += node.textContent + " ";
  }
  assert.match(visible.replace(/\s+/g, " "), /1 of 7 types/);
  for (const fact of [fixture.client.name, source.name, "may keep what it has already read"]) {
    assert.ok(visible.includes(fact), `Missing before Allow: ${fact}`);
  }
  assert.match(visible, /If you allow now, access ends [A-Z][a-z]{2}\s\d/);
});

// ─── A review of a request that cannot be changed ──────────────────────────
const { buildConsentDemoReviewFacts } = await import("./consent-screen-demo.ts");

function renderReview(state, edit = (reviewModel) => reviewModel, editFacts = (facts) => facts) {
  const reviewModel = edit(structuredClone(buildConsentDemoModel(state)));
  const form = async () => {};
  return render(
    createElement(ConsentScreen, {
      model: reviewModel,
      review: { approveAction: form, denyAction: form, facts: editFacts(buildConsentDemoReviewFacts(reviewModel), reviewModel), technical: null },
    })
  );
}

test("a saved review resolves the Steam mark from its declared source ID", () => {
  const view = renderReview("review", (reviewModel) => {
    reviewModel.sources = [{
      ...reviewModel.sources[0],
      connectorId: "https://registry.pdpp.dev/sources/steam",
      icon: null,
      name: "Steam",
    }];
    return reviewModel;
  });
  const mark = view.container.querySelector("[data-review-row] .pdpp-connector-icon");
  assert.ok(mark?.querySelector("svg path"), "the saved Steam review draws its logo without a manifest icon in the payload");
});

test("a review pins the same decision bar as the picker, with the duration in its one-line summary", () => {
  const view = renderReview("review");
  const bar = view.container.querySelector(".rr-g-page__submit[data-sticky]");
  assert.ok(bar, "the bar is pinned");
  assert.ok(within(bar).getByRole("button", { name: /^Allow/ }));
  assert.ok(within(bar).getByRole("button", { name: "Don’t allow" }));
  const picker = render(
    createElement(ConsentScreen, {
      acceptAction: async () => ({ ok: true, redirectUrl: "" }),
      model: buildConsentDemoModel("some"),
      rejectAction: async () => ({ ok: true, redirectUrl: "" }),
    })
  );
  const pickerBar = picker.container.querySelector(".rr-g-page__submit[data-sticky]");
  assert.ok(pickerBar);
  confirmShare(view);
  confirmShare(picker);
  // Both bars say how long, in the words of the "For how long" sentence.
  assert.match(bar.textContent ?? "", /1 data source · .+/);
  assert.match(pickerBar.textContent ?? "", /· /);
});

test("a review puts the terms above the sources, so a pinned Allow never comes before them", () => {
  const view = renderReview("review");
  const headings = [...view.container.querySelectorAll("h2")].map((heading) => heading.textContent);
  assert.ok(headings.indexOf(approvalLabels.duration) !== -1);
  assert.ok(headings.indexOf(approvalLabels.duration) < headings.indexOf(approvalLabels.read));
  assert.ok(headings.indexOf(approvalLabels.after) !== -1);
  assert.ok(headings.indexOf(approvalLabels.after) < headings.indexOf(approvalLabels.read));
});

test("an unverified app shows the safety reminder without a registration timestamp", () => {
  const view = renderReview("review-unverified");
  const grey = [...view.container.querySelectorAll("p.rr-g-second")].map((node) => node.textContent);
  assert.ok(!grey.some((line) => /registered/i.test(line ?? "")));
  assert.ok(!grey.some((line) => /not verified/i.test(line ?? "")));
  assert.ok(view.getByText(unverifiedAppWarning));
});

test("a review of one data source with one kind shows no kind count", () => {
  const view = renderReview("review", (reviewModel) => {
    reviewModel.sources[0].streams = reviewModel.sources[0].streams.slice(0, 1);
    return reviewModel;
  });
  assert.doesNotMatch(view.container.textContent ?? "", /\b1 kind\b/);
  const two = renderReview("review");
  assert.match(two.container.textContent ?? "", /2 types of data/);
});

test("one service with two data sources says '2 data sources' once", () => {
  const view = renderReview("review", (reviewModel) => {
    const second = { ...structuredClone(reviewModel.sources[0]), id: "demo:second", selectionValue: "demo:second", account: "Spotify - sam@example.com" };
    reviewModel.sources.push(second);
    return reviewModel;
  });
  assert.match(within(view.container).getByRole("heading", { level: 1 }).textContent ?? "", /wants to read Spotify$/);
  assert.equal((view.container.textContent.match(/2 data sources/g) ?? []).length, 1);
  assert.match(view.container.querySelector("[data-approval-summary]")?.textContent ?? "", /^2 data sources/);
});

test("the editable and the fixed request draw the same who-is-asking block, with no 'not verified' line", () => {
  const picker = render(createElement(ConsentScreen, {
    acceptAction: async () => ({ ok: true, redirectUrl: "" }),
    model: buildConsentDemoModel("not-verified"),
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  }));
  const review = renderReview("review-unverified");
  for (const view of [picker, review]) {
    const block = within(view.container).getByText("Who is asking").closest("section");
    assert.ok(block, "the block");
    assert.doesNotMatch(block.textContent ?? "", /not verified/i);
    assert.match(block.textContent ?? "", /Approve only if you started this yourself a moment ago/);
  }
});

test("a purpose the app declared is worded as the app’s claim", () => {
  const shown = (view) => {
    const root = view.container.cloneNode(true);
    for (const details of root.querySelectorAll("details")) details.remove();
    return root.textContent ?? "";
  };
  const declared = renderReview("review");
  assert.match(shown(declared), /says(?:: “| it wants your data )/);
  assert.doesNotMatch(shown(declared), /says this is for/);
  assert.doesNotMatch(shown(declared), /Used for:/);
});

// ─── Fixed lengths and custom cutoffs stay truthful before Allow ─────────────

test("Pick a date starts on the same calendar day in Console and hosted approval", async () => {
  const hostedUi = await import("../../../../../reference-implementation/server/hosted-ui.ts");
  const html = await renderHostedMcpSourceSelection("owner", null, "fixture", "DataConnect", pickerCapabilities(), hostedUi);
  const savedZone = process.env.TZ;
  const resolvedOptions = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, "resolvedOptions");
  try {
    for (const [zone, now, expected, chooseYearFirst, unknownZone] of [
      ["America/Phoenix", "2026-12-04T06:55:00Z", "2027-03-03", false],
      ["Asia/Tokyo", "2026-12-03T15:05:00Z", "2027-03-04", true],
      // The browser zone is unknown at an instant whose Phoenix day differs from
      // its UTC day, so both pages must prefill the UTC day (2027-03-04), not
      // the Phoenix day (2027-03-03) the first case pins.
      ["America/Phoenix", "2026-12-04T06:55:00Z", "2027-03-04", false, true],
    ]) {
      const label = unknownZone ? "unknown zone" : zone;
      const endDateLabel = unknownZone ? "End date (UTC)" : "End date";
      process.env.TZ = zone;
      if (unknownZone) {
        Object.defineProperty(Intl.DateTimeFormat.prototype, "resolvedOptions", {
          configurable: true,
          value: function () { return { ...resolvedOptions.value.call(this), timeZone: "" }; },
        });
      }
      mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
      const hosted = new JSDOM(html, {
        pretendToBeVisual: true,
        runScripts: "dangerously",
        beforeParse(window) {
          window.Date.now = () => Date.parse(now);
          if (unknownZone && window.Intl) {
            const hostedResolvedOptions = window.Intl.DateTimeFormat.prototype.resolvedOptions;
            Object.defineProperty(window.Intl.DateTimeFormat.prototype, "resolvedOptions", {
              configurable: true,
              value: function () { return { ...hostedResolvedOptions.call(this), timeZone: "" }; },
            });
          }
        },
      });
      try {
        const view = pickerRegressionView(model);
        await act(async () => {});
        const hostedPicker = hosted.window.document;
        const hostedDate = hostedPicker.querySelector('input[name="grant_end_date"]');
        const hostedCustom = hostedPicker.querySelector('input[name="grant_duration"][value="custom"]');
        const hostedYear = hostedPicker.querySelector('input[name="grant_duration"][value="1y"]');
        assert.ok(hostedDate && hostedCustom && hostedYear);
        assert.equal(hostedDate.getAttribute("aria-label"), endDateLabel, `${label}: hosted end date label`);
        if (chooseYearFirst) {
          hostedYear.click();
          fireEvent.click(view.getByRole("button", { name: "1 year" }));
        }
        hostedCustom.click();
        fireEvent.click(view.getByRole("button", { name: "Pick a date" }));
        const consoleDate = view.getByLabelText(endDateLabel);
        assert.equal(hostedDate.value, expected, `${label}: hosted prefill`);
        assert.equal(consoleDate.value, hostedDate.value, `${label}: Console displays the same day`);

        const typed = "2027-04-08";
        hostedDate.value = typed;
        hostedDate.dispatchEvent(new hosted.window.Event("change", { bubbles: true }));
        fireEvent.change(consoleDate, { target: { value: typed } });
        hostedYear.click();
        fireEvent.click(view.getByRole("button", { name: "1 year" }));
        hostedCustom.click();
        fireEvent.click(view.getByRole("button", { name: "Pick a date" }));
        assert.equal(hostedDate.value, typed, `${label}: hosted keeps the edited date`);
        assert.equal(view.getByLabelText(endDateLabel).value, typed, `${label}: Console keeps the edited date`);
      } finally {
        hosted.window.close();
        cleanup();
        mock.timers.reset();
        if (unknownZone && resolvedOptions) {
          Object.defineProperty(Intl.DateTimeFormat.prototype, "resolvedOptions", resolvedOptions);
        }
      }
    }
  } finally {
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  }
});

test("fixed duration previews show prospective local end dates in any time zone", async () => {
  const savedZone = process.env.TZ;
  try {
    for (const [timeZone, nowIso] of [["UTC", "2026-12-03T12:00:00Z"], ["Pacific/Auckland", "2026-12-03T23:30:00Z"], ["America/Chicago", "2026-12-03T01:00:00Z"]]) {
      process.env.TZ = timeZone;
      mock.timers.enable({ apis: ["Date"], now: Date.parse(nowIso) });
      for (const [button, durationMs, fallback] of [["24 hours", 24 * 60 * 60 * 1000, "For 24 hours."], ["90 days", 90 * 24 * 60 * 60 * 1000, "For 90 days."], ["1 year", 365 * 24 * 60 * 60 * 1000, "For 1 year."], ["Until I remove it", 0, "Until you remove it."]]) {
        const view = pickerRegressionView(buildConsentDemoModel("one"));
        await act(async () => {});
        fireEvent.click(view.getByRole("button", { name: "Select all" }));
        fireEvent.click(view.getByRole("button", { name: button }));
        confirmShare(view);
        const sentence = durationMs
          ? "If you allow now, access ends " + new Intl.DateTimeFormat("en-US", {
            day: "numeric", month: "short", ...(durationMs < 2 * 24 * 60 * 60 * 1000 ? { hour: "numeric", minute: "2-digit" } : { year: "numeric" }), timeZone,
          }).format(new Date(Date.now() + durationMs)) + "."
          : fallback;
        assert.ok(view.getByText(sentence), timeZone + " " + button + ": prospective sentence " + sentence);
        const bar = view.container.querySelector(".rr-g-page__submit[data-sticky]");
        const summarySentence = sentence.slice(0, -1).replace(/^./u, letter => letter.toLowerCase());
        assert.ok(bar?.textContent?.replaceAll("\u00a0", " ").includes(summarySentence), timeZone + " " + button + ": bar matches the selected duration");
        cleanup();
      }
      mock.timers.reset();
    }
  } finally {
    mock.timers.reset();
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  }
});

test("British English approvals use a 24-hour clock in the picker and review", async () => {
  const { PersonDateProvider } = await import("../../app/(console)/history/person-date-context.tsx");
  const wrapper = ({ children }) => createElement(PersonDateProvider, { settings: { language: "en-GB", zone: "UTC" } }, children);
  const savedZone = process.env.TZ;
  process.env.TZ = "UTC";
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-03T14:05:00Z") });
  try {
    const model = buildConsentDemoModel("one");
    const picker = render(createElement(ConsentScreen, {
      model, acceptAction: async () => ({ ok: true, redirectUrl: "" }), rejectAction: async () => ({ ok: false }),
    }), { wrapper });
    await act(async () => {});
    fireEvent.click(picker.getByRole("button", { name: "Select all" }));
    fireEvent.click(picker.getByRole("button", { name: "24 hours" }));
    assert.match(picker.container.textContent, /If you allow now, access ends 4\sDec,\s14:05\./u);
    cleanup();
    const review = render(createElement(ConsentScreen, {
      model, review: {
        facts: { ...buildConsentDemoReviewFacts(model), expiresAt: "2026-12-04T14:05:00Z" },
        approveAction: async () => {}, denyAction: async () => {},
      },
    }), { wrapper });
    await act(async () => {});
    assert.match(review.container.textContent, /Until 4\sDec\s2026,\s14:05\./u);
  } finally {
    mock.timers.reset();
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  }
});

test("fixed duration previews keep the stated length when the browser time zone is unavailable", async () => {
  const resolvedOptions = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, "resolvedOptions");
  const originalNow = Date.now;
  let now = Date.parse("2026-12-03T12:00:00Z");
  let view;
  try {
    Object.defineProperty(Intl.DateTimeFormat.prototype, "resolvedOptions", {
      configurable: true,
      value: function () { return { ...resolvedOptions.value.call(this), timeZone: "" }; },
    });
    Date.now = () => now;
    view = pickerRegressionView(buildConsentDemoModel("one"));
    await act(async () => {});
    fireEvent.click(view.getByRole("button", { name: "Select all" }));
    fireEvent.click(view.getByRole("button", { name: "24 hours" }));
    confirmShare(view);
    assert.ok(view.getByText("For 24 hours."));
    assert.ok(view.container.querySelector(".rr-g-page__submit")?.textContent?.includes("for 24 hours"));
    now += 60_000;
    act(() => window.dispatchEvent(new window.Event("focus")));
    assert.ok(view.getByText("For 24 hours."), "without a known zone the page does not invent a date");
  } finally {
    if (view) cleanup();
    if (resolvedOptions) Object.defineProperty(Intl.DateTimeFormat.prototype, "resolvedOptions", resolvedOptions);
    Date.now = originalNow;
  }
});

test("a focused Console approval refreshes its prospective cutoff", async () => {
  const originalNow = Date.now;
  let now = Date.parse("2026-12-03T12:00:00Z");
  let view;
  Date.now = () => now;
  try {
    view = pickerRegressionView(buildConsentDemoModel("one"));
    await act(async () => {});
    fireEvent.click(view.getByRole("button", { name: "Select all" }));
    fireEvent.click(view.getByRole("button", { name: "24 hours" }));
    confirmShare(view);
    const before = view.container.querySelector(".rr-g-page__submit")?.textContent;
    now += 60_000;
    act(() => window.dispatchEvent(new window.Event("focus")));
    assert.notEqual(view.container.querySelector(".rr-g-page__submit")?.textContent, before);
  } finally {
    if (view) cleanup();
    Date.now = originalNow;
  }
});

test("a picked day ends at the end of that day in the owner’s time zone, and the zone is sent with it", async () => {
  const savedZone = process.env.TZ;
  try {
    // 12:00 UTC on 1 Mar is already 01:00 on 2 Mar in Auckland.
    process.env.TZ = "Pacific/Auckland";
    mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-03-01T12:00:00Z") });
    let sent;
    const view = pickerRegressionView(buildConsentDemoModel("one"), async (decision) => { sent = decision; return { ok: false, message: "Captured." }; });
    await act(async () => {});
    fireEvent.click(view.getByRole("button", { name: "Select all" }));
    fireEvent.click(view.getByRole("button", { name: "Pick a date" }));
    const input = view.getByLabelText("End date");
    fireEvent.change(input, { target: { value: "2027-03-01" } });
    confirmShare(view);
    assert.equal(view.getByRole("button", { name: "Allow" }).disabled, true, "yesterday in Auckland, though still today in UTC");
    fireEvent.change(input, { target: { value: "2027-03-02" } });
    confirmShare(view);
    assert.equal(view.getByRole("button", { name: "Allow" }).disabled, false, "today in Auckland");
    fireEvent.change(input, { target: { value: "2027-03-03" } });
    confirmShare(view);
    assert.ok(view.getByText("Access ends at the end of that day."));
    const bar = view.container.querySelector(".rr-g-page__submit[data-sticky]");
    assert.ok(bar?.textContent?.includes("until the end of Mar\u00a03,\u00a02027"), "the summary names the day and it does not break across lines");
    await act(async () => pressAllow(view));
    assert.deepEqual([sent.grantExpiry, sent.grantExpiryZone], ["2027-03-03", "Pacific/Auckland"]);
    // The server resolves what was sent to the end of 3 Mar in Auckland (NZDT, UTC+13).
    assert.deepEqual(resolveGrantExpiry(sent.grantExpiry, "continuous", Date.now(), sent.grantExpiryZone), { expiresAt: "2027-03-03T10:59:59.999Z", zone: "Pacific/Auckland" });
  } finally {
    mock.timers.reset();
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  }
});

test("a time zone that changed after the day was chosen holds Allow, heard or not: the page shows the end in the new zone and asks again", async () => {
  const savedZone = process.env.TZ;
  try {
    // 12:00 UTC on 1 Mar is 04:00 on 1 Mar in Los Angeles and 01:00 on 2 Mar in Auckland: 3 Mar is a day in both.
    mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-03-01T12:00:00Z") });
    // The page may hear the change (coming back to the window) or not at all. Either way the end of 3 Mar moved
    // 21 hours earlier, and the words "Until the end of Mar 3, 2027." do not show it, so the person must be asked.
    for (const heard of [false, true]) {
      process.env.TZ = "America/Los_Angeles";
      const sent = [];
      const view = pickerRegressionView(buildConsentDemoModel("one"), async (decision) => { sent.push(decision); return { ok: false, message: "Captured." }; });
      await act(async () => {});
      fireEvent.click(view.getByRole("button", { name: "Select all" }));
      fireEvent.click(view.getByRole("button", { name: "Pick a date" }));
      fireEvent.change(view.getByLabelText("End date"), { target: { value: "2027-03-03" } });
      process.env.TZ = "Pacific/Auckland";
      if (heard) act(() => window.dispatchEvent(new window.Event("focus")));
      await act(async () => pressAllow(view));
      assert.equal(sent.length, 0, `heard=${heard}: nothing is sent for a zone the day was not chosen in`);
      assert.ok(view.getByRole("alert").textContent?.includes(approvalZoneChanged), `heard=${heard}: the person is asked to check the end and press again`);
      await act(async () => pressAllow(view));
      assert.deepEqual(sent.map((decision) => [decision.grantExpiry, decision.grantExpiryZone]), [["2027-03-03", "Pacific/Auckland"]], `heard=${heard}: the second press sends the zone the page now shows`);
      cleanup();
    }
  } finally {
    mock.timers.reset();
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  }
});

// The tick is the person's word for the choice on screen. Each kind of edit moves the choice, so each needs its own proof
// that the old tick is gone and Allow greys again: one field, a date that limits the data, the day access ends, and the
// zone that day was chosen in.
test("one field edit, one date edit and one zone edit each clear the tick and grey Allow until it is given again", async () => {
  const savedZone = process.env.TZ;
  const tickOf = (view) => within(view.container).getByRole("checkbox", { name: /This is what I want to share/ });
  const limitOneStream = (view) => {
    fireEvent.click(view.getByRole("checkbox", { name: /Your saved tracks/ }));
    fireEvent.click(view.getByRole("button", { name: "Limit fields or dates" }));
  };
  const pickDay = (view, day) => {
    fireEvent.click(view.getByRole("button", { name: "Select all" }));
    fireEvent.click(view.getByRole("button", { name: "Pick a date" }));
    fireEvent.change(view.getByLabelText("End date"), { target: { value: day } });
  };
  // Each case sets up a choice, then returns the one edit to make after the tick.
  const cases = [
    ["a field", (accept) => {
      const view = pickerRegressionView(undefined, accept);
      limitOneStream(view);
      return [view, () => fireEvent.click(view.getByRole("checkbox", { name: /Optional id/ }))];
    }],
    ["a date that limits the data", (accept) => {
      const view = pickerRegressionView(undefined, accept);
      limitOneStream(view);
      return [view, () => fireEvent.change(view.getByLabelText("Last updated since"), { target: { value: "2026-11-20" } })];
    }],
    ["the day access ends", (accept) => {
      const view = pickerRegressionView(buildConsentDemoModel("one"), accept);
      pickDay(view, "2027-03-02");
      return [view, () => fireEvent.change(view.getByLabelText("End date"), { target: { value: "2027-03-03" } })];
    }],
    ["the time zone the end day was chosen in", (accept) => {
      const view = pickerRegressionView(buildConsentDemoModel("one"), accept);
      pickDay(view, "2027-03-03");
      return [view, () => {
        process.env.TZ = "Pacific/Auckland";
        act(() => window.dispatchEvent(new window.Event("focus")));
      }];
    }],
  ];
  try {
    // 12:00 UTC on 1 Mar is 04:00 on 1 Mar in Los Angeles and 01:00 on 2 Mar in Auckland: 2 and 3 Mar are days in both.
    mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-03-01T12:00:00Z") });
    for (const [what, setUp] of cases) {
      process.env.TZ = "America/Los_Angeles";
      const decisions = [];
      const [view, edit] = setUp(async (decision) => { decisions.push(decision); return { ok: false, message: "Captured." }; });
      await act(async () => {});
      const allow = () => view.getByRole("button", { name: "Allow" });
      assert.equal(tickOf(view).checked, false, `${what}: it starts unticked`);
      fireEvent.click(tickOf(view));
      assert.equal(tickOf(view).checked, true, `${what}: ticked for the choice on screen`);
      assert.equal(allow().disabled, false, `${what}: Allow is ready once ticked`);
      edit();
      assert.equal(tickOf(view).checked, false, `after editing ${what} the tick is gone`);
      assert.equal(allow().disabled, true, `after editing ${what} Allow is greyed again`);
      fireEvent.click(allow());
      assert.equal(decisions.length, 0, `after editing ${what} pressing the greyed Allow sends nothing`);
      cleanup();
    }
  } finally {
    mock.timers.reset();
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  }
});

test("an approval review uses the same date style for the data limit and the access end", async () => {
  const savedZone = process.env.TZ;
  try {
    process.env.TZ = "UTC";
    mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-03T12:00:00Z") });
    const view = renderReview("review", (model) => model, (facts, model) => ({
      ...facts,
      expiresAt: "2027-03-04T12:00:00Z",
      limits: {
        [model.sources[0].streams[0].id]: approvalTimeLimits({ since: "2027-03-04" }).join(" "),
      },
    }));
    await act(async () => {});
    const screen = view.container.textContent;
    assert.match(screen, /From Mar\u00a04,\u00a02027 \(included\) onward/);
    assert.match(screen, /Until Mar\s4,\s2027,\s12:00\sPM\./, "the requested end keeps its time");
    assert.doesNotMatch(screen, /4 Mar 2027/);
  } finally {
    mock.timers.reset();
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  }
});

test("a review says its end date in the person’s time zone once the browser knows it", async () => {
  const savedZone = process.env.TZ;
  try {
    process.env.TZ = "Pacific/Auckland";
    mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-03T12:00:00Z") });
    const view = renderReview("review", (reviewModel) => reviewModel);
    await act(async () => {});
    const sentence = [...view.container.querySelectorAll("section p")].map((node) => node.textContent).find((text) => /^Until /.test(text ?? ""));
    assert.ok(sentence, "a review states when access ends");
  } finally {
    mock.timers.reset();
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  }
});

test("the rendered consent picker uses the shared order before its decision controls", () => {
  const view = pickerRegressionView(buildConsentDemoModel("one"));
  const expected = APPROVAL_SECTION_ORDER.map(section => approvalLabels[section]);
  const headings = [...view.container.querySelectorAll("h2")].filter(element => expected.includes(element.textContent?.trim()));
  assert.deepEqual(headings.map(element => element.textContent?.trim()), expected);
  assert.ok(headings.at(-1).compareDocumentPosition(view.getByRole("button", { name: "Allow" })) & Node.DOCUMENT_POSITION_FOLLOWING);
});

/** The parts of the foot's bar the page shows now (the order they sit in is measured in a real browser by the scene checks). */
function footPartsShown(container) {
  return ["summary", "confirmation", "reason"].filter(part => container.querySelector(`[data-approval-foot="${part}"]`));
}

test("the bar says why Allow is off only while it is off, and says its summary once a choice can be stated", async () => {
  const reviewModel = structuredClone(buildConsentDemoModel("review"));
  const form = async () => {};
  const review = render(createElement(ConsentScreen, {
    model: reviewModel,
    review: { approveAction: form, denyAction: form, facts: buildConsentDemoReviewFacts(reviewModel), technical: null, technicalHref: "/apps/approvals/demo?technical=1" },
  }));
  assert.deepEqual(footPartsShown(review.container), ["summary", "confirmation", "reason"], "a review with an unticked box shows every part");
  assert.equal(within(review.container).getByRole("button", { name: "Allow" }).disabled, true, "and Allow is off");
  const picker = render(createElement(ConsentScreen, {
    acceptAction: async () => ({ ok: true, redirectUrl: "" }),
    model: buildConsentDemoModel("some"),
    rejectAction: async () => ({ ok: true, redirectUrl: "" }),
  }));
  const unticked = footPartsShown(picker.container);
  assert.ok(["confirmation", "reason"].every(part => unticked.includes(part)), "a picker with the box unticked shows the tick and the reason");
  assert.equal(within(picker.container).getByRole("button", { name: "Allow" }).disabled, true);
  confirmShare(picker);
  await act(async () => {});
  assert.deepEqual(footPartsShown(picker.container), ["summary", "confirmation"], "ticked: no reason, the summary line is said");
  assert.equal(within(picker.container).getByRole("button", { name: "Allow" }).disabled, false, "and Allow is on");
});

test("approval has one last counted technical fold; Select all leaves it out until its own box is ticked", async () => {
  const source = model.sources[0];
  const stream = source.streams[0];
  const technical = { ...stream, id: "example:technical", name: "archive_metadata", label: "Archive metadata", selectionValue: "fixture-archive", selected: false, inventoryOnly: true };
  const ordinary = { ...stream, id: "example:daily", name: "daily_entries", label: "Daily entries", selectionValue: "fixture-daily", selected: false };
  let posted;
  const view = render(createElement(ConsentScreen, {
    model: { ...model, sources: [{ ...source, streams: [technical, ordinary] }] },
    openKinds: true,
    acceptAction: async value => { posted = value; return { ok: false, message: "Captured for test" }; },
    rejectAction: async () => ({ ok: false, message: "unused" }),
  }));

  const summary = view.getByText("1 technical list", { selector: "summary" });
  const fold = summary.closest("details");
  assert.ok(fold);
  assert.equal(fold.open, false);
  assert.equal(view.queryAllByText(/technical lists?/, { selector: "summary" }).length, 1);
  assert.ok(view.getByText("Daily entries").compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING);
  assert.ok(within(fold).getByText("Archive metadata"));
  fireEvent.click(view.getByRole("button", { name: "Select all" }));
  await act(async () => pressAllow(view));
  assert.ok(posted);
  assert.deepEqual(posted.sources.flatMap(entry => entry.streamNames).sort(), ["daily_entries"]);
  fireEvent.click(within(fold).getByRole("checkbox", { name: /Archive metadata/ }));
  await act(async () => pressAllow(view));
  assert.deepEqual(posted.sources.flatMap(entry => entry.streamNames).sort(), ["archive_metadata", "daily_entries"]);
});

test("two technical kinds across sources share one plural fold in fixed review", () => {
  const source = model.sources[0];
  const stream = source.streams[0];
  const sources = [0, 1].map(index => ({
    ...source, id: `example:${index}`, name: `Example ${index}`,
    streams: [{ ...stream, id: `example:tech:${index}`, name: `technical_${index}`, label: `Archive metadata ${index}`, inventoryOnly: true }],
  }));
  const view = render(createElement(ConsentScreen, {
    model: { ...model, sources },
    review: { facts: { approvalId: "fixture", requestUri: "fixture", accessMode: "continuous", expiresAt: null, limits: {} }, approveAction: async () => {}, denyAction: async () => {} },
  }));
  const summaries = view.getAllByText("2 technical lists", { selector: "summary" });
  assert.equal(summaries.length, 1);
  const fold = summaries[0].closest("details");
  assert.ok(fold);
  assert.equal(fold.open, false);
  for (let index = 0; index < 2; index += 1) {
    assert.ok(within(fold).getByText(`Archive metadata ${index}`));
  }
});

test("folding a technical list leaves the submitted approval unchanged", async () => {
  const source = model.sources[0];
  const stream = source.streams[0];
  const streams = [
    { ...stream, id: "example:technical", name: "archive_metadata", label: "Archive metadata", selectionValue: "fixture-archive", selected: true },
    { ...stream, id: "example:daily", name: "daily_entries", label: "Daily entries", selectionValue: "fixture-daily", selected: true },
  ];
  const submit = async (presented, selectAll) => {
    let posted;
    const view = render(createElement(ConsentScreen, {
      model: { ...model, sources: [{ ...source, streams: presented }] },
      openKinds: true,
      acceptAction: async value => { posted = value; return { ok: false, message: "Captured for test" }; },
      rejectAction: async () => ({ ok: false, message: "unused" }),
    }));
    if (selectAll) fireEvent.click(view.getByRole("button", { name: "Select all" }));
    await act(async () => pressAllow(view));
    cleanup();
    assert.ok(posted);
    return posted;
  };
  const folded = streams.map(entry => entry.name === "archive_metadata" ? { ...entry, inventoryOnly: true } : entry);
  for (const selectAll of [false, true]) {
    assert.deepEqual(await submit(folded, selectAll), await submit(streams, selectAll));
  }
});

/**
 * The real chooser projection for Spotify, with these removed data sources' archived entries: their held kinds, what
 * survives of each (`facts`) and the name each saved (`names`).
 */
async function archivedModel(archives, { live = true, facts = {}, names = {} } = {}) {
  const archived = (id) => ({
    connectorId: manifest.connector_id,
    connectorInstanceId: id,
    ownerSubjectId: "owner",
    sourceBinding: { kind: "historical_archive", recovery_reason: "connection_metadata_missing" },
    status: "paused",
  });
  return await buildHostedMcpConsentChallengeModel(
    "challenge",
    "owner",
    {
      canonicalConnectorKey: () => "spotify",
      encodeHostedMcpSelection: ({ connectionId }) => connectionId ?? "source",
      encodeHostedMcpStreamSelection: ({ streamName }) => streamName,
      getConnectorManifest: async () => manifest,
      hostedMcpSourceKey: ({ connectionId }) => `spotify:${connectionId}`,
      isInternalConnectorId: () => false,
      listActiveBindingsForGrant: async () => (live ? [{ connectorInstanceId: "account" }] : []),
      listBindingsForLabels: async () => [...(live ? [{ connectorInstanceId: "account" }] : []), ...Object.keys(archives).map(archived)],
      listRegisteredConnectorIds: async () => [manifest.connector_id],
      listKnownEmptyStreams: async () => [],
      listStreamsWithRecords: async ({ connectorInstanceId }) => archives[connectorInstanceId] ?? ["top_artists"],
      projectBindingForWire: (binding) => ({
        display_name: binding.connectorInstanceId === "account" ? "Spotify - owner" : names[binding.connectorInstanceId] ?? manifest.connector_id,
        connection_id: binding.connectorInstanceId,
      }),
      readArchivedEntryFacts: async (ids) => new Map(ids.flatMap((id) => (facts[id] ? [[id, facts[id]]] : []))),
    },
    {},
    null
  );
}

const renderChooser = (chooserModel) => render(createElement(ConsentScreen, {
  acceptAction: async () => ({ ok: true, redirectUrl: "" }),
  model: chooserModel,
  rejectAction: async () => ({ ok: true, redirectUrl: "" }),
}));

const SAVED = (count, days) => `Saved from a data source that was removed. ${count}${days ? `, saved ${days}` : ""}.`;
const span = (record_count, saved_from, saved_until) => ({ record_count, saved_from, saved_until });

test("removed data sources of one service are told apart by what they saved, and each is offered with its line", async () => {
  const chooserModel = await archivedModel(
    { "removed-a": ["top_artists"], "removed-b": ["top_artists"] },
    { facts: { "removed-a": span(1204, "2025-03-03T10:00:00Z", "2025-06-09T08:00:00Z"), "removed-b": span(88, "2025-06-09T09:00:00Z", "2025-06-09T10:00:00Z") } },
  );
  assert.deepEqual(chooserModel.sources.map((source) => source.connectionId).sort(), ["account", "removed-a", "removed-b"]);
  const view = renderChooser(chooserModel);
  for (const [name, line] of [
    ["Account", SAVED("1,204 records", "Mar\u00a03,\u00a02025 to Jun\u00a09,\u00a02025")],
    ["Account", SAVED("88 records", "Jun\u00a09,\u00a02025")],
  ]) {
    assert.ok(view.getByRole("checkbox", { name: `${name}, ${line}` }), `the row reads ${name} with ${line}`);
  }
});

test("search finds a removed account by the saved record count shown on its row", async () => {
  const archives = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`removed-${index}`, ["top_artists"]]));
  const chooserModel = await archivedModel(archives, { facts: { "removed-0": span(1204, null, null) } });
  const view = renderChooser(chooserModel);
  fireEvent.change(view.getByRole("searchbox"), { target: { value: "1,204 records" } });
  const rows = [...view.container.querySelectorAll("[data-account-head]")].filter(row => !row.closest("[hidden]"));
  assert.equal(rows.length, 1);
  assert.match(rows[0]?.textContent ?? "", /1,204 records/);
});

test("identical archived captions are two independent choices, and the second selects only its connection", async () => {
  // Held kinds can differ without changing either entry's name, saved count or saved day.
  const same = span(7, "2025-06-09T08:00:00Z", "2025-06-09T09:00:00Z");
  const chooserModel = await archivedModel({ "removed-a": ["top_artists"], "removed-b": ["top_artists", "top_tracks"] }, { facts: { "removed-a": same, "removed-b": same } });
  assert.deepEqual(chooserModel.sources.map((source) => source.connectionId).sort(), ["account", "removed-a", "removed-b"]);
  const [first, second] = ["removed-a", "removed-b"].map((id) => chooserModel.sources.find((source) => source.connectionId === id));
  assert.ok(first && second);
  const line = SAVED("7 records", "Jun\u00a09,\u00a02025");
  assert.deepEqual([first.name, first.accountLabel, first.archiveNote], [second.name, second.accountLabel, line]);
  assert.equal(second.archiveNote, line);
  assert.notEqual(first.id, second.id);
  assert.deepEqual([first.selectionValue, second.selectionValue], ["removed-a", "removed-b"]);
  assert.deepEqual(chooserModel.sources.filter((source) => source.archived).map((source) => source.connectionId), ["removed-a", "removed-b"]);

  let chosen;
  const view = render(createElement(ConsentScreen, {
    model: chooserModel,
    acceptAction: async (decision) => { chosen = decision; return { ok: false, message: "Captured for test" }; },
    rejectAction: async () => assert.fail("fixture never rejects or sends a live decision"),
  }));
  const twins = view.getAllByRole("checkbox", { name: `Account, ${line}` });
  assert.equal(twins.length, 2, "both twins have the same existing accessible name");
  assert.deepEqual(twins.map((box) => box.checked), [false, false]);
  fireEvent.click(twins[1]);
  assert.deepEqual(twins.map((box) => box.checked), [false, true]);
  await act(async () => pressAllow(view));
  assert.ok(chosen);
  assert.deepEqual(chosen.sources.map((source) => source.sourceId), [second.id]);

  // A pure scope object, not an approval, grant or read: every chosen kind is pinned to the second connection.
  const selected = chosen.sources[0];
  const selectedSource = chooserModel.sources.find((source) => source.id === selected.sourceId);
  assert.equal(selectedSource?.selectionValue, "removed-b");
  assert.ok(selectedSource && selected.streamNames.length > 0);
  const detail = buildHostedMcpAuthorizationDetailForConnector(selectedSource.connectorId, selected.streamNames, "continuous", selectedSource.connectionId);
  assert.deepEqual(detail.streams.map((stream) => stream.instance_ids), selected.streamNames.map(() => ["removed-b"]));
});

test("a lone removed data source in the Console carries its line beside its service", async () => {
  const chooserModel = await archivedModel({ "removed-a": ["top_artists"] }, { live: false, facts: { "removed-a": span(1, null, null) } });
  const view = renderChooser(chooserModel);
  assert.deepEqual(chooserModel.sources.map((source) => source.connectionId), ["removed-a"]);
  const row = view.getByRole("checkbox", { name: /Spotify/ }).closest("section");
  assert.match(row?.textContent ?? "", /Spotify.*Saved from a data source that was removed\. 1 record\./s);
  // A screen reader hears the removed state on the checkbox too, not just the service.
  assert.ok(view.getByRole("checkbox", { name: `Spotify, ${SAVED("1 record")}` }));
});

test("a grouped removed data source shows its account name with its archive note", async () => {
  const chooserModel = await archivedModel(
    { "removed-a": ["top_artists"] },
    { facts: { "removed-a": span(3, null, null) }, names: { "removed-a": "Spotify - scene-account" } },
  );
  const view = renderChooser(chooserModel);
  // The service is already named in the group heading.
  const checkbox = view.getByRole("checkbox", { name: `scene-account, ${SAVED("3 records")}` });
  assert.doesNotMatch(checkbox.closest("section")?.textContent ?? "", /\(removed\)/);
});

test("a purpose that the server wrote is shown in the server's words", () => {
  const statement = "This app did not say what it wants your data for. DataConnect recorded this purpose: “Example.”";
  const sample = { ...buildConsentDemoModel("one"), purpose: { authorship: "server", code: "assist.search", declared: false, description: "Example.", statement } };
  const view = pickerRegressionView(sample);
  assert.ok(view.getByText(statement));
  assert.equal(view.queryByText(/says: “|says it wants your data/), null);
});

test("a date limit shows its facts as soon as the person sets it", async () => {
  const { panel } = await journey();
  assert.equal(within(panel).queryByText(/because its own date changed/), null);
  fireEvent.change(within(panel).getByLabelText("added since"), { target: { value: "2026-03-01" } });
  assert.ok(within(panel).getByText("The app can see when a record leaves these dates because its own date changed."));
  assert.ok(within(panel).getByText("Without an end date, new records are included as they arrive."));
  fireEvent.change(within(panel).getByLabelText("added until"), { target: { value: "2026-03-31" } });
  assert.equal(within(panel).queryByText("Without an end date, new records are included as they arrive."), null);
});

test("an app without renewal says that it must ask again when it is allowed without an end", () => {
  const note = "This app cannot renew its access by itself. After a year at the latest, it must ask you again.";
  const sample = structuredClone(buildConsentDemoModel("one"));
  sample.client.cannotRenew = true;
  const view = pickerRegressionView(sample);
  fireEvent.click(view.getByRole("button", { name: "Until I remove it" }));
  assert.ok(view.getByText(note));
});
